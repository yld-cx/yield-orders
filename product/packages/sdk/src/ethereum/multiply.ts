import { morphoDeployments } from "./multiply.generated.ts";
import {
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  parseEventLogs,
  type Address,
  type TransactionReceipt,
} from "viem";
import { Q128, MAX_AMOUNT } from "../constants.ts";
import {
  DEFAULT_SWAP_SLIPPAGE,
  type SwapInput,
  type SwapQuoteResult,
} from "../uniswap/types.ts";
import { swapNetwork, permit2Abi } from "../uniswap/config.ts";
import {
  capAgentSwapDeadline,
  validateAgentSwap,
} from "../uniswap/swap-calls.ts";
import type { SafeCall } from "../safe.ts";
import { protocolAbi } from "./abi.ts";
import { actionData, type EthereumClient } from "./client.ts";
import { pairIdFor } from "./math.ts";
import {
  authorizeMultiply,
  deployPositionAccount,
  MULTIPLY_DAYS,
  MULTIPLY_MAX_RENTALS,
  multiplyAbi,
  multiplyApproval,
  multiplyCall,
  multiplyKind,
  predictPositionAccount,
  readMultiply,
  simulateMultiplyExecution,
  verifyMultiplyDeployment,
  type MultiplyExecution,
  type MultiplyMarket,
  type MultiplySide,
  type MultiplyState,
} from "./multiply-account.ts";
import type { Tick } from "../types/index.ts";

export * from "./multiply-account.ts";

const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const sum = <T>(items: readonly T[], value: (item: T) => bigint) =>
  items.reduce((total, item) => total + value(item), 0n);
const deadlineSeconds = 120n;
const bps = 10_000n;
const closeSlippage = 100n;

type QuoteSwap = (input: SwapInput) => Promise<SwapQuoteResult>;
type Allocation = {
  tick: Tick;
  principal: bigint;
  lockedQuote: bigint;
  fullYield: bigint;
};
type Route = {
  input: SwapInput & { deadline: number };
  quote: SwapQuoteResult;
  minimum: bigint;
};
type Discovery = { baseTick: number; stepTicks: number };
export type MultiplyInput = {
  owner: Address;
  market: MultiplyMarket;
  amount: bigint;
  multiplier: number;
  side: MultiplySide;
};

export function accruedMultiplyYield(
  rental: { openedAt: bigint; maturity: bigint; fullTermYieldAsset: bigint },
  timestamp: bigint,
) {
  return ceil(
    rental.fullTermYieldAsset * max(1n, timestamp - rental.openedAt),
    rental.maturity - rental.openedAt,
  );
}

function activeTicks(
  ticks: readonly Tick[],
  market: MultiplyMarket,
  side: MultiplySide,
) {
  const { quoteToken: usdc, token } = market;
  const [asset, quote] = side === "pump" ? [usdc, token] : [token, usdc];
  return ticks.filter(
    ({ state }) =>
      isAddressEqual(state.asset, asset) &&
      isAddressEqual(state.quote, quote) &&
      state.durationDays === BigInt(MULTIPLY_DAYS) &&
      state.availableSupply > 0n,
  );
}

// Each allocation uses a tick once, so its execution does not reprice another Use in that tick.
async function allocations(
  sdk: EthereumClient,
  ticks: readonly Tick[],
  side: MultiplySide,
  requested: bigint,
  blockNumber: bigint,
  pumpBudget?: { token: bigint; usdc: bigint },
) {
  const ordered = [...ticks].sort((a, b) => {
    if (a.state.priceX128 !== b.state.priceX128)
      return a.state.priceX128 < b.state.priceX128 ? -1 : 1;
    return a.state.availableSupply > b.state.availableSupply ? -1 : 1;
  });
  const units = (tick: Tick) =>
    side === "pump"
      ? tick.state.availableSupply
      : ceil(tick.state.availableSupply * tick.state.priceX128, Q128);
  const preferred = ordered.find((tick) => units(tick) >= requested);
  const byLiquidity = [...ordered].sort((a, b) =>
    units(a) > units(b) ? -1 : 1,
  );
  const orders = [ordered, ...(preferred ? [[preferred]] : []), byLiquidity];
  const variants = [
    ...orders.map((order) => ({ order, fill: undefined })),
    ...(pumpBudget
      ? [...orders, [...ordered].reverse()].map((order) => ({
          order,
          fill: pumpBudget,
        }))
      : []),
  ];
  const seen = new Set<string>();
  const candidates: Allocation[][] = [];
  for (const { order, fill } of variants) {
    let quoteLeft = fill?.token ?? requested;
    let principalLeft = fill?.usdc ?? requested;
    let rented = 0n;
    const items: { tick: Tick; principal: bigint }[] = [];
    for (const tick of order) {
      const byQuote = (quoteLeft * Q128) / tick.state.priceX128;
      const capacity = fill
        ? min(byQuote, principalLeft)
        : side === "pump"
          ? principalLeft
          : byQuote;
      const principal = min(capacity, tick.state.availableSupply);
      if (principal === 0n) continue;
      items.push({ tick, principal });
      rented += principal;
      if (fill || side === "dump")
        quoteLeft -= ceil(principal * tick.state.priceX128, Q128);
      if (side === "pump") principalLeft -= principal;
      if (
        quoteLeft === 0n ||
        (side === "pump" && principalLeft === 0n) ||
        items.length === MULTIPLY_MAX_RENTALS
      )
        break;
    }
    const key = items
      .map(({ tick, principal }) => `${tick.id}:${principal}`)
      .join(",");
    if (
      !key ||
      seen.has(key) ||
      (side === "pump"
        ? rented < requested
        : quoteLeft > max(1n, requested / 1_000n))
    )
      continue;
    seen.add(key);
    const quoted = await Promise.all(
      items.map(async (item) => {
        const [lockedQuote, fullYield] = await sdk.quoteUse(
          item.tick.id,
          item.principal,
          blockNumber,
        );
        return { ...item, lockedQuote, fullYield };
      }),
    );
    candidates.push(quoted);
  }
  return candidates;
}

function swapBatch(route: Route): SafeCall[] {
  const { input, quote } = route;
  const network = swapNetwork(input.chainId);
  if (!network) throw new Error("Uniswap is unavailable on this network");
  const amount = BigInt(input.amount);
  const permit = (limit: bigint, deadline: number) =>
    multiplyCall(
      network.permit2,
      encodeFunctionData({
        abi: permit2Abi,
        functionName: "approve",
        args: [input.tokenIn, network.router, limit, deadline],
      }),
    );
  return [
    multiplyApproval(input.tokenIn, network.permit2, 0n),
    multiplyApproval(input.tokenIn, network.permit2, amount),
    permit(amount, input.deadline),
    multiplyCall(quote.transaction.to, quote.transaction.data),
    permit(0n, 0),
    multiplyApproval(input.tokenIn, network.permit2, 0n),
  ];
}

function rentalBatch(
  sdk: EthereumClient,
  spending: Address | undefined,
  amount: bigint,
  data: readonly `0x${string}`[],
) {
  const call = multiplyCall(
    sdk.address,
    encodeFunctionData({
      abi: protocolAbi,
      functionName: "multicall",
      args: [data],
    }),
  );
  return spending && amount > 0n
    ? [
        multiplyApproval(spending, sdk.address, 0n),
        multiplyApproval(spending, sdk.address, amount),
        call,
        multiplyApproval(spending, sdk.address, 0n),
      ]
    : [call];
}

function openingOrder(
  state: MultiplyState,
  kind: keyof typeof multiplyKind,
  deadline: bigint,
): MultiplyExecution {
  return {
    account: state.account,
    owner: state.owner,
    token: state.market.token,
    nonce: state.nonce,
    deadline,
    kind: multiplyKind[kind],
    flashAmount: 0n,
    funding: 0n,
    minimumReturn: 0n,
    recoveryUSDC: 0n,
    recoveryToken: 0n,
    prefunded: false,
  };
}

export type MultiplyOpeningRoute = {
  input: MultiplyInput;
  allocations: Allocation[];
  route: Route;
  flashAmount: bigint;
  size: bigint;
  amount: bigint;
  fullYield: bigint;
  deadline: bigint;
  blockNumber: bigint;
};
export type MultiplyPlan = Awaited<ReturnType<MultiplyClient["quoteMultiply"]>>;
export type MultiplyClose = Awaited<ReturnType<MultiplyClient["quoteClose"]>>;

export class MultiplyClient {
  private cachedCloseRoute?: Route;

  constructor(
    readonly sdk: EthereumClient,
    readonly market: MultiplyMarket,
    private readonly quoteSwap: QuoteSwap,
  ) {}

  async readMultiply(owner: Address) {
    return readMultiply(this.sdk, owner, this.market);
  }

  private async flashCapacity(blockNumber: bigint) {
    const network = swapNetwork(this.market.chainId);
    if (!network) return 0n;
    return this.sdk.publicClient.readContract({
      address: this.market.quoteToken,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [morphoDeployments[this.market.chainId]],
      blockNumber,
    });
  }

  private async route(
    account: Address,
    tokenIn: Address,
    tokenOut: Address,
    amount: bigint,
    deadline: bigint,
  ) {
    const input = {
      chainId: this.market.chainId,
      mode: "wallet-router",
      tokenIn,
      tokenOut,
      amount: amount.toString(),
      swapper: account,
      slippage: DEFAULT_SWAP_SLIPPAGE,
      deadline: Number(deadline),
    } as const;
    const quote = capAgentSwapDeadline(
      await this.quoteSwap(input),
      input.deadline,
    );
    validateAgentSwap(quote, input, 1n);
    return { input, quote, minimum: BigInt(quote.minimumAmountOut) };
  }

  async discoverRentals(discovery: Discovery) {
    const { market, sdk } = this;
    const block = await sdk.publicClient.getBlock();
    const [discovered, flash] = await Promise.all([
      sdk.discover(pairIdFor(market.token, market.quoteToken), {
        ...discovery,
        duration: MULTIPLY_DAYS,
        blockNumber: block.number,
      }),
      this.flashCapacity(block.number),
    ]);
    const ticks = discovered.reads.flatMap((read) =>
      read.status === "exists" ? [read.tick] : [],
    );
    return { block, ticks, flash };
  }

  async quoteOpeningRoute(
    input: MultiplyInput,
    snapshot: Awaited<ReturnType<MultiplyClient["discoverRentals"]>>,
    requestSwap?: () => void,
  ): Promise<MultiplyOpeningRoute> {
    const { market, sdk } = this;
    const { amount, multiplier, side, owner } = input;
    if (
      input.market.chainId !== market.chainId ||
      input.market.key !== market.key ||
      amount <= 0n ||
      !Number.isSafeInteger(multiplier) ||
      multiplier < 2 ||
      amount * BigInt(multiplier) > MAX_AMOUNT
    )
      throw new Error("Invalid Multiply amount or multiplier");
    const size = amount * BigInt(multiplier);
    const pump = side === "pump";
    const requested = pump ? size - amount : size;
    const account = predictPositionAccount(owner, market);
    const deadline =
      max(snapshot.block.timestamp, BigInt(Math.floor(Date.now() / 1000))) +
      deadlineSeconds;
    if (pump && requested > snapshot.flash)
      throw new Error("Insufficient flash liquidity");
    const ticks = activeTicks(snapshot.ticks, market, side);
    if (!ticks.length) throw new Error("Rental liquidity unavailable");
    let pumpRoute: Route | undefined;
    if (pump) {
      requestSwap?.();
      pumpRoute = await this.route(
        account,
        market.quoteToken,
        market.token,
        size,
        deadline,
      );
    }
    const candidates = await allocations(
      sdk,
      ticks,
      side,
      requested,
      snapshot.block.number,
      pumpRoute && { token: pumpRoute.minimum, usdc: size },
    );
    let best: MultiplyOpeningRoute | undefined;
    let bestScore = 0n;
    const dumpRoutes = new Map<bigint, Route>();
    for (const candidate of candidates) {
      const rented = sum(candidate, (item) => item.principal);
      const locked = sum(candidate, (item) => item.lockedQuote);
      const fullYield = sum(candidate, (item) => item.fullYield);
      const flash = pump ? requested : max(0n, locked - amount);
      if (flash > snapshot.flash) continue;
      try {
        let route = pump ? pumpRoute : dumpRoutes.get(rented);
        if (!route) {
          requestSwap?.();
          route = await this.route(
            account,
            market.token,
            market.quoteToken,
            rented,
            deadline,
          );
          dumpRoutes.set(rented, route);
        }
        const expected = BigInt(route.quote.estimatedAmountOut);
        if (
          pump
            ? route.minimum < locked || expected - locked > expected / 100n + 1n
            : route.minimum < flash
        )
          continue;
        const actualSize = pump ? size : expected;
        const actualAmount = amount;
        // Score the estimated equity after full-term Yield at the opening AMM rate.
        const grossValue = pump ? (locked * size) / expected : expected;
        const debtValue = pump
          ? rented + fullYield
          : ((rented + fullYield) * expected) / rented;
        const score = pump
          ? grossValue + rented - flash - debtValue
          : locked - debtValue;
        const gasPenalty = (amount / 1_000n) * BigInt(candidate.length);
        if (!best || score - gasPenalty > bestScore) {
          bestScore = score - gasPenalty;
          best = {
            input,
            allocations: candidate,
            route,
            flashAmount: flash,
            size: actualSize,
            amount: actualAmount,
            fullYield,
            deadline,
            blockNumber: snapshot.block.number,
          };
        }
      } catch {
        // Another tick allocation can have a different executable AMM route.
      }
    }
    if (!best) throw new Error("No matching executable Multiply route");
    return best;
  }

  async quoteMaxMultiplier(
    input: Omit<MultiplyInput, "multiplier" | "side">,
    snapshot: Awaited<ReturnType<MultiplyClient["discoverRentals"]>>,
    validate?: (route: MultiplyOpeningRoute) => Promise<unknown>,
  ) {
    const unavailable = { maximum: 0, executable: [] as number[] };
    if (input.amount <= 0n) return { pump: unavailable, dump: unavailable };
    const compute = async (side: MultiplySide) => {
      const ticks = activeTicks(snapshot.ticks, this.market, side);
      const liquidity = sum(ticks, ({ state }) =>
        side === "pump"
          ? state.availableSupply
          : ceil(state.availableSupply * state.priceX128, Q128),
      );
      const cap = min(
        min(MAX_AMOUNT / input.amount, BigInt(Number.MAX_SAFE_INTEGER)),
        side === "pump"
          ? (min(snapshot.flash, liquidity) + input.amount) / input.amount
          : min(liquidity, snapshot.flash + input.amount) / input.amount,
      );
      if (cap < 2n) return unavailable;
      const attempts = new Set([
        2n,
        cap,
        min(5n, cap),
        min(10n, cap),
        min(20n, cap),
        (cap + 2n) / 2n,
      ]);
      const executable: number[] = [];
      let maximum = 0;
      let budget = 8;
      const tryQuote = async (sample: bigint) => {
        if (budget <= 0) return;
        const multiplier = Number(sample);
        try {
          const quote = await this.quoteOpeningRoute(
            { ...input, side, multiplier },
            snapshot,
            () => {
              if (budget <= 0)
                throw new Error("Multiply quote budget exhausted");
              --budget;
            },
          );
          if (validate) await validate(quote);
          executable.push(multiplier);
          maximum = Math.max(maximum, multiplier);
        } catch {
          // A failed sample does not rule out other tick allocations.
        }
      };
      for (const sample of attempts) await tryQuote(sample);
      for (let steps = 0; steps < 2; ++steps) {
        const lower = BigInt(Math.max(maximum, 1));
        const upper = [...attempts]
          .filter((value) => value > lower)
          .sort((a, b) => (a < b ? -1 : 1))[0];
        if (!upper || upper - lower < 2n) break;
        const midpoint = (upper + lower) / 2n;
        attempts.add(midpoint);
        await tryQuote(midpoint);
      }
      return { maximum, executable };
    };
    const [pump, dump] = await Promise.all([compute("pump"), compute("dump")]);
    return { pump, dump };
  }

  async quoteMultiply(
    opening: MultiplyOpeningRoute,
    options: { prefunded?: boolean } = {},
  ) {
    const { sdk, market } = this;
    const { input, deadline, allocations: uses, route, flashAmount } = opening;
    const [address, state] = await Promise.all([
      verifyMultiplyDeployment(sdk, market),
      readMultiply(sdk, input.owner, market),
    ]);
    if (
      state.rentals.length ||
      deadline <= state.block.timestamp ||
      state.market.key !== input.market.key ||
      state.market.chainId !== input.market.chainId ||
      (state.position.amount > 0n &&
        (state.usdcBalance > 0n || state.tokenBalance > 0n))
    )
      throw new Error("Position Account changed. Review a fresh quote.");
    const order = {
      ...openingOrder(state, input.side, deadline),
      flashAmount,
      funding: input.amount,
      prefunded: options.prefunded ?? false,
    };
    const measure = (after: boolean) =>
      multiplyCall(
        address,
        encodeFunctionData({
          abi: multiplyAbi,
          functionName: "measureSwap",
          args: [order, after],
        }),
      );
    const swap = [measure(false), ...swapBatch(route), measure(true)];
    const rental = rentalBatch(
      sdk,
      route.input.tokenOut === market.quoteToken
        ? market.quoteToken
        : market.token,
      sum(uses, (use) => use.lockedQuote),
      uses.map((use) =>
        actionData({
          kind: "use",
          tickId: use.tick.id,
          amount: use.principal,
          deadline,
          maxFullTermYieldAsset: ceil(
            use.fullYield * (bps + closeSlippage),
            bps,
          ),
        }),
      ),
    );
    const calls =
      input.side === "pump" ? [...swap, ...rental] : [...rental, ...swap];
    const preparation: SafeCall[] = [];
    if (!state.deployed)
      preparation.push(deployPositionAccount(input.owner, market));
    if (!order.prefunded) {
      const allowance = await sdk.publicClient.readContract({
        address: market.quoteToken,
        abi: erc20Abi,
        functionName: "allowance",
        args: [input.owner, state.account],
        blockNumber: state.block.number,
      });
      if (allowance !== order.funding) {
        if (allowance > 0n)
          preparation.push(
            multiplyApproval(market.quoteToken, state.account, 0n),
          );
        preparation.push(
          multiplyApproval(market.quoteToken, state.account, order.funding),
        );
      }
    }
    const authorization = authorizeMultiply(address, state, order, calls);
    const simulation = await simulateMultiplyExecution(
      sdk,
      address,
      state,
      authorization,
      preparation,
    );
    if (
      simulation.position.amount <= 0n ||
      simulation.ownerDelta !== (order.prefunded ? 0n : -order.funding)
    )
      throw new Error("Opening funding did not match Multiply accounting");
    return {
      address,
      state,
      order,
      preparation,
      authorization,
      simulation,
      opening,
    };
  }

  private async dumpRepaymentRoute(
    state: MultiplyState,
    repayment: bigint,
    locked: bigint,
    spending: bigint,
    deadline: bigint,
  ) {
    const { market } = state;
    const saved = this.cachedCloseRoute;
    if (
      saved &&
      saved.input.swapper === state.account &&
      isAddressEqual(saved.input.tokenIn, market.quoteToken) &&
      saved.minimum >= repayment &&
      BigInt(saved.input.amount) <= locked + spending &&
      BigInt(saved.input.deadline) <= deadline &&
      saved.quote.expiresAt > Date.now() + 15_000 &&
      saved.input.deadline > Date.now() / 1000 + 15
    )
      return saved;

    const principal = sum(state.rentals, (rental) => rental.assetAmount);
    const bound = locked + spending;
    if (bound < 1n) throw new Error("Close unavailable");
    const guess = min(bound, ceil(locked * repayment * 101n, principal * 100n));
    let route = await this.route(
      state.account,
      market.quoteToken,
      market.token,
      guess,
      deadline,
    ).catch(() => undefined);
    if (route) {
      // Size an exact-input quote against its enforced output floor, within the unlocked USDC.
      const adjusted = min(
        bound,
        ceil(guess * repayment * 10_030n, route.minimum * bps),
      );
      if (adjusted !== guess) {
        const alternative = await this.route(
          state.account,
          market.quoteToken,
          market.token,
          adjusted,
          deadline,
        ).catch(() => undefined);
        if (
          alternative &&
          (alternative.minimum >= repayment || route.minimum < repayment)
        )
          route = alternative;
      }
    }
    if (
      !route ||
      (route.minimum < repayment && BigInt(route.input.amount) < bound)
    )
      route = await this.route(
        state.account,
        market.quoteToken,
        market.token,
        bound,
        deadline,
      );
    if (route.minimum < repayment) throw new Error("Close unavailable");
    this.cachedCloseRoute = route;
    return route;
  }

  async quoteClose(
    owner: Address,
    {
      protectReturn = true,
      state: suppliedState,
    }: {
      protectReturn?: boolean;
      state?: MultiplyState;
    } = {},
  ) {
    const { sdk, market } = this;
    const [address, state] = await Promise.all([
      verifyMultiplyDeployment(sdk, market),
      suppliedState ?? this.readMultiply(owner),
    ]);
    if (
      !state.deployed ||
      !isAddressEqual(state.owner, owner) ||
      state.market.key !== market.key ||
      state.market.chainId !== market.chainId
    )
      throw new Error("Close unavailable");
    const recover = state.rentals.length === 0;
    if (recover && state.usdcBalance === 0n && state.tokenBalance === 0n)
      throw new Error("Close unavailable");
    if (!recover && !state.valid) throw new Error("No Multiply position");

    const now = max(
      state.block.timestamp,
      BigInt(Math.floor(Date.now() / 1000)),
    );
    let deadline = now + deadlineSeconds;
    const active = state.rentals.filter(
      (rental) => rental.maturity > state.block.timestamp,
    );
    for (const rental of active) deadline = min(deadline, rental.maturity - 1n);
    if (deadline <= now) throw new Error("Close unavailable");
    const matured = state.rentals.filter(
      (rental) => rental.maturity <= state.block.timestamp,
    );
    const repayment = sum(
      active,
      (rental) => rental.assetAmount + accruedMultiplyYield(rental, deadline),
    );
    const locked = sum(active, (rental) => rental.quotePrincipal);
    const pump = state.side === "pump";
    const order = openingOrder(state, recover ? "recover" : "close", deadline);
    if (!recover && (pump || matured.length === 0)) {
      const principal = sum(state.rentals, (rental) => rental.assetAmount);
      const reserve = pump
        ? state.position.amount + principal - state.position.size
        : state.position.amount + state.position.size - locked;
      order.recoveryUSDC = min(state.usdcBalance, max(0n, reserve));
    }
    if (recover) {
      order.recoveryUSDC = state.usdcBalance;
      order.recoveryToken = state.tokenBalance;
    }

    // Sort by ID so an earlier settlement in the same tick cannot clear a later target first.
    const closeCalls = [...matured]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((rental) => actionData({ kind: "close", positionId: rental.id }));
    const repay = active.map((rental) =>
      actionData({
        kind: "repay",
        positionId: rental.id,
        maxYieldAsset: accruedMultiplyYield(rental, deadline),
      }),
    );
    const batches = closeCalls.length
      ? [rentalBatch(sdk, undefined, 0n, closeCalls)]
      : [];
    if (repay.length)
      batches.push(
        rentalBatch(
          sdk,
          pump ? market.quoteToken : market.token,
          repayment,
          repay,
        ),
      );
    let calls = batches.flat();
    if (pump && repayment > 0n) {
      order.flashAmount = max(0n, repayment - order.recoveryUSDC);
      const saved = this.cachedCloseRoute;
      const route =
        saved &&
        saved.input.swapper === state.account &&
        isAddressEqual(saved.input.tokenIn, market.token) &&
        BigInt(saved.input.amount) === locked &&
        BigInt(saved.input.deadline) <= deadline &&
        saved.quote.expiresAt > Date.now() + 15_000 &&
        saved.input.deadline > Date.now() / 1000 + 15
          ? saved
          : await this.route(
              state.account,
              market.token,
              market.quoteToken,
              locked,
              deadline,
            );
      this.cachedCloseRoute = route;
      order.deadline = BigInt(route.input.deadline);
      if (route.minimum < order.flashAmount)
        throw new Error("Close unavailable");
      calls = [...calls, ...swapBatch(route)];
    } else if (repayment > 0n) {
      const route = await this.dumpRepaymentRoute(
        state,
        repayment,
        locked,
        order.recoveryUSDC,
        deadline,
      );
      order.flashAmount = max(
        0n,
        BigInt(route.input.amount) - order.recoveryUSDC,
      );
      order.deadline = BigInt(route.input.deadline);
      calls = [...swapBatch(route), ...calls];
    } else if (order.recoveryToken > 0n) {
      const dust = () =>
        multiplyCall(
          market.token,
          encodeFunctionData({
            abi: erc20Abi,
            functionName: "transfer",
            args: [owner, order.recoveryToken],
          }),
        );
      try {
        calls = [
          ...calls,
          ...swapBatch(
            await this.route(
              state.account,
              market.token,
              market.quoteToken,
              order.recoveryToken,
              deadline,
            ),
          ),
        ];
      } catch {
        calls = [...calls, dust()];
      }
    }
    if (
      order.flashAmount > 0n &&
      order.flashAmount > (await this.flashCapacity(state.block.number))
    )
      throw new Error("Close unavailable");

    let authorization = authorizeMultiply(address, state, order, calls);
    const simulation = await simulateMultiplyExecution(
      sdk,
      address,
      state,
      authorization,
      [],
    );
    if (simulation.ownerDelta !== simulation.returnAmount)
      throw new Error("Unexpected USDC payout");
    if (protectReturn) {
      order.minimumReturn =
        (simulation.returnAmount * (bps - closeSlippage)) / bps;
      authorization = authorizeMultiply(address, state, order, calls);
      await simulateMultiplyExecution(sdk, address, state, authorization, []);
    }
    const pnl = simulation.returnAmount - state.position.amount;
    return {
      address,
      state,
      order,
      preparation: [] as SafeCall[],
      authorization,
      simulation,
      pnl,
    };
  }

  async simulateClose(owner: Address, state?: MultiplyState) {
    return this.quoteClose(owner, { protectReturn: false, state });
  }
}

export function multiplyPayout(
  receipt: TransactionReceipt,
  address: Address,
  account: Address,
  owner: Address,
) {
  const paid = parseEventLogs({
    abi: multiplyAbi,
    eventName: "Paid",
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, address)),
  }).find(
    ({ args }) =>
      isAddressEqual(args.account, account) &&
      isAddressEqual(args.owner, owner),
  );
  if (!paid) throw new Error("Multiply payout was not confirmed");
  return paid.args.amount;
}
