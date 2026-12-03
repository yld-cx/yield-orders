import { morphoDeployments } from "./multiply.generated.ts";
import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  parseEventLogs,
  type Address,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { Q128, MAX_AMOUNT } from "../constants.ts";
import {
  DEFAULT_SWAP_SLIPPAGE,
  SwapTradeType,
  type SwapInput,
  type SwapQuoteResult,
} from "../uniswap/types.ts";
import { swapNetwork, permit2Abi } from "../uniswap/config.ts";
import {
  capAgentSwapDeadline,
  exactInputSurplusPath,
  exactOutputRepaymentRoute,
  validateAgentSwap,
} from "../uniswap/swap-calls.ts";
import { safeAbi, type SafeCall } from "../safe/core.ts";
import { protocolAbi } from "./abi.ts";
import { actionData, type EthereumClient } from "./client.ts";
import { pairIdFor } from "./math.ts";
import {
  authorizeMultiply,
  deployPositionAccount,
  findMultiplyFundingSlot,
  MULTIPLY_DAYS,
  MULTIPLY_MAX_RENTALS,
  multiplyAbi,
  multiplyApproval,
  multiplyCall,
  multiplyKind,
  predictPositionAccount,
  readMultiply,
  simulateMultiplyExecution,
  simulateMultiplyFunding,
  validateMultiplyRentals,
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
  spendingLimit: bigint;
  repayment?: ReturnType<typeof exactOutputRepaymentRoute>;
};
type Discovery = { baseTick: number; stepTicks: number };
type SimulationOptions = NonNullable<
  Parameters<typeof simulateMultiplyExecution>[5]
>;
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
  const amount = route.spendingLimit;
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
  alternatives?: MultiplyOpeningRoute[];
};
function multiplyStrategy(
  address: Address,
  state: MultiplyState,
  order: MultiplyExecution,
  calls: readonly SafeCall[],
  preparation: readonly SafeCall[] = [],
) {
  const signedOrder = Object.freeze({ ...order });
  const batch = Object.freeze(calls.map((call) => Object.freeze({ ...call })));
  return {
    address,
    state,
    order: signedOrder,
    calls: batch,
    preparation: Object.freeze(
      preparation.map((call) => Object.freeze({ ...call })),
    ),
    authorization: authorizeMultiply(address, state, signedOrder, batch),
  } as const;
}

type MultiplyStrategy = ReturnType<typeof multiplyStrategy>;
type MultiplySimulation = Awaited<ReturnType<typeof simulateMultiplyExecution>>;
export type MultiplyOpen = MultiplyStrategy & {
  readonly kind: "open";
  readonly opening: MultiplyOpeningRoute;
  readonly simulation: MultiplySimulation;
};
export type MultiplyClose = MultiplyStrategy & {
  readonly kind: "close";
  readonly protectedReturn: boolean;
  readonly simulation: MultiplySimulation;
  readonly pnl: bigint;
};
export type MultiplyPlan = MultiplyOpen | MultiplyClose;

function assertMultiplyDeadline(order: MultiplyExecution) {
  if (BigInt(Math.floor(Date.now() / 1000)) >= order.deadline)
    throw new Error("Quote expired. Review a fresh quote.");
}

export class MultiplyClient {
  private cachedCloseRoute?: Route;
  private fundingSlot?: Promise<bigint>;

  constructor(
    readonly sdk: EthereumClient,
    readonly market: MultiplyMarket,
    private readonly quoteSwap: QuoteSwap,
  ) {}

  async readMultiply(owner: Address) {
    return readMultiply(this.sdk, owner, this.market);
  }

  /** Quote and simulate a fresh opening for this client's market. */
  async prepareOpen(
    input: Omit<MultiplyInput, "market">,
    discovery: Discovery,
    options: { prefunded?: boolean } = {},
  ) {
    const snapshot = await this.discoverRentals(discovery);
    const opening = await this.quoteOpeningRoute(
      { ...input, market: this.market },
      snapshot,
    );
    return this.quoteMultiply(opening, options);
  }

  /** Quote and simulate a fresh Close with a signed minimum payout. */
  async prepareClose(owner: Address) {
    return this.quoteClose(owner);
  }

  /** Simulate the prepared batch again at the latest block before submission. */
  async simulate(plan: MultiplyPlan) {
    assertMultiplyDeadline(plan.order);
    const { state: snapshot } = plan;
    if (
      snapshot.market.key !== this.market.key ||
      snapshot.market.chainId !== this.market.chainId
    )
      throw new Error("Multiply plan belongs to a different market");
    const latest = await this.readMultiply(snapshot.owner);
    if (
      latest.nonce !== snapshot.nonce ||
      latest.usdcBalance !== snapshot.usdcBalance ||
      latest.tokenBalance !== snapshot.tokenBalance ||
      latest.deployed !== snapshot.deployed ||
      latest.position.index !== snapshot.position.index
    )
      throw new Error("Position Account changed. Review a fresh quote.");
    return this.simulateStrategy(plan, latest);
  }

  /** Prepare wallet calls for the same strategy that was simulated. */
  async prepareSubmission(plan: MultiplyPlan) {
    if (plan.kind === "close" && !plan.protectedReturn)
      throw new Error(
        "Prepare a Close with a minimum return before submitting",
      );
    assertMultiplyDeadline(plan.order);
    const { state, preparation, authorization } = plan;
    if (
      state.market.key !== this.market.key ||
      state.market.chainId !== this.market.chainId
    )
      throw new Error("Multiply plan belongs to a different market");
    const { publicClient } = this.sdk;
    const code = await publicClient.getCode({ address: state.owner });
    const contractOwner = !!code && code !== "0x";
    return {
      requiresBatch: preparation.length > 0 || contractOwner,
      revalidate: () => this.simulate(plan).then(() => undefined),
      calls: async (wallet: WalletClient, atomic: boolean) => {
        assertMultiplyDeadline(plan.order);
        if (atomic || contractOwner) {
          const approved =
            state.deployed &&
            (await publicClient.readContract({
              address: state.account,
              abi: safeAbi,
              functionName: "approvedHashes",
              args: [state.owner, authorization.safeTxHash],
            }));
          return [
            ...preparation,
            ...(!approved ? [authorization.approval] : []),
            authorization.approvedExecution,
          ];
        }
        return [
          ...preparation,
          authorization.execute(await authorization.sign(wallet)),
        ];
      },
    };
  }

  private async simulateStrategy(
    strategy: MultiplyStrategy,
    state = strategy.state,
    options?: SimulationOptions,
  ) {
    const simulation = await simulateMultiplyExecution(
      this.sdk,
      strategy.address,
      state,
      strategy.authorization,
      strategy.preparation,
      options,
    );
    if (strategy.order.kind === multiplyKind.close) {
      if (simulation.ownerDelta !== simulation.returnAmount)
        throw new Error("Unexpected Multiply payout");
    } else if (
      simulation.position.amount !== strategy.order.funding ||
      simulation.ownerDelta !==
        (strategy.order.prefunded ? 0n : -strategy.order.funding)
    ) {
      throw new Error("Opening funding did not match Multiply accounting");
    }
    return simulation;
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
    tradeType?: SwapInput["tradeType"],
  ) {
    const input = {
      chainId: this.market.chainId,
      tokenIn,
      tokenOut,
      amount: amount.toString(),
      swapper: account,
      slippage: DEFAULT_SWAP_SLIPPAGE,
      deadline: Number(deadline),
      ...(tradeType ? { tradeType } : {}),
    } as const;
    const quote = capAgentSwapDeadline(
      await this.quoteSwap(input),
      input.deadline,
    );
    const repayment = tradeType
      ? exactOutputRepaymentRoute(quote, input)
      : undefined;
    if (!repayment) validateAgentSwap(quote, input, 1n);
    return {
      input,
      quote,
      minimum: BigInt(quote.minimumAmountOut),
      spendingLimit: repayment?.maximumIn ?? amount,
      repayment,
    };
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
    const ranked: { score: bigint; opening: MultiplyOpeningRoute }[] = [];
    const dumpRoutes = new Map<bigint, Promise<Route>>();
    for (const candidate of candidates) {
      const rented = sum(candidate, (item) => item.principal);
      const locked = sum(candidate, (item) => item.lockedQuote);
      const fullYield = sum(candidate, (item) => item.fullYield);
      const flash = pump ? requested : max(0n, locked - amount);
      if (flash > snapshot.flash) continue;
      try {
        let pending = dumpRoutes.get(rented);
        if (!pump && !pending) {
          requestSwap?.();
          pending = this.route(
            account,
            market.token,
            market.quoteToken,
            rented,
            deadline,
          );
          dumpRoutes.set(rented, pending);
        }
        const route = pumpRoute ?? (await pending);
        if (!route) continue;
        const expected = BigInt(route.quote.estimatedAmountOut);
        if (pump ? route.minimum < locked : route.minimum < flash) continue;
        if (!pump) {
          const tolerance = min(amount / 2n, size / 100n);
          if (route.minimum < size - tolerance || expected > size + tolerance)
            continue;
        }
        const actualSize = pump ? size : expected;
        const actualAmount = amount;
        // Score the estimated equity after full-term Yield at the opening AMM rate.
        const debtValue = pump
          ? rented + fullYield
          : ((rented + fullYield) * expected) / rented;
        const score = pump
          ? size + rented - flash - debtValue
          : locked - debtValue;
        const gasPenalty = (amount / 1_000n) * BigInt(candidate.length);
        ranked.push({
          score: score - gasPenalty,
          opening: {
            input,
            allocations: candidate,
            route,
            flashAmount: flash,
            size: actualSize,
            amount: actualAmount,
            fullYield,
            deadline,
            blockNumber: snapshot.block.number,
          },
        });
      } catch {
        // Another tick allocation can have a different executable AMM route.
      }
    }
    ranked.sort((a, b) =>
      a.score === b.score ? 0 : a.score > b.score ? -1 : 1,
    );
    const [best, ...alternatives] = ranked
      .slice(0, 3)
      .map(({ opening }) => opening);
    if (!best) throw new Error("No matching executable Multiply route");
    return { ...best, alternatives };
  }

  async quoteMaxMultiplier(
    input: Omit<MultiplyInput, "multiplier" | "side">,
    snapshot: Awaited<ReturnType<MultiplyClient["discoverRentals"]>>,
    validate?: (route: MultiplyOpeningRoute) => Promise<unknown>,
  ) {
    const unavailable = { bound: 0, maximum: 0, executable: [] as number[] };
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
      const attempts = new Set([2n, cap, (cap + 2n) / 2n]);
      const executable: number[] = [];
      let maximum = 0;
      let budget = 4;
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
      const lower = BigInt(Math.max(maximum, 1));
      const upper = [...attempts]
        .filter((value) => value > lower)
        .sort((a, b) => (a < b ? -1 : 1))[0];
      if (upper && upper - lower >= 2n) await tryQuote((upper + lower) / 2n);
      return { bound: Number(cap), maximum, executable };
    };
    const [pump, dump] = await Promise.all([compute("pump"), compute("dump")]);
    return { pump, dump };
  }

  async quoteMultiply(
    opening: MultiplyOpeningRoute,
    options: { prefunded?: boolean } = {},
  ): Promise<MultiplyOpen> {
    return (await this.tryOpening(opening, options)).plan;
  }

  async previewOpen(
    input: Omit<MultiplyInput, "market">,
    discovery: Discovery,
  ) {
    const snapshot = await this.discoverRentals(discovery);
    const opening = await this.quoteOpeningRoute(
      { ...input, market: this.market },
      snapshot,
    );
    return this.previewMultiply(opening);
  }

  async previewMultiply(opening: MultiplyOpeningRoute, includeClose = true) {
    const { plan, stateOverrides, previewRentals } = await this.tryOpening(
      opening,
      {
        preview: true,
        includeClose,
      },
    ).catch((error: unknown) => {
      if (!includeClose) throw error;
      return this.tryOpening(opening, { preview: true });
    });
    const { state, simulation, authorization, preparation } = plan;
    let close: MultiplySimulation | undefined;
    if (previewRentals) {
      try {
        const [usdBytes, tokenBytes, idsBytes, ...rentalsBytes] =
          simulation.reads;
        const balance = (data: `0x${string}`) =>
          decodeFunctionResult({
            abi: erc20Abi,
            functionName: "balanceOf",
            data,
          });
        const ids = decodeFunctionResult({
          abi: protocolAbi,
          functionName: "getUsePositions",
          data: idsBytes,
        });
        if (ids.length !== previewRentals.length)
          throw new Error("Unexpected preview rentals");
        const rentals = previewRentals.map((id, i) => {
          if (!ids.includes(id)) throw new Error("Unexpected preview rental");
          const rental = decodeFunctionResult({
            abi: protocolAbi,
            functionName: "getPosition",
            data: rentalsBytes[i],
          });
          const use = plan.opening.allocations.find(
            (allocation) => allocation.tick.id === rental.tickId,
          );
          if (!use) throw new Error("Unexpected preview tick");
          return { ...rental, id, tick: use.tick.state };
        });
        const side = validateMultiplyRentals(
          rentals,
          simulation.position,
          state.account,
          this.market,
        );
        if (!side) throw new Error("Invalid preview position");
        const opened: MultiplyState = {
          ...state,
          deployed: true,
          valid: true,
          nonce: state.nonce + 1n,
          position: simulation.position,
          rentals,
          side,
          maturity: rentals[0].maturity,
          usdcBalance: balance(usdBytes),
          tokenBalance: balance(tokenBytes),
        };
        const preview = await this.planClose(
          state.owner,
          { protectReturn: false, state: opened },
          {
            stateOverrides,
            replay: [
              ...preparation,
              authorization.approval,
              authorization.approvedExecution,
            ],
          },
        );
        close = preview.simulation;
      } catch {
        // Some networks or routes can execute the opening but cannot quote an immediate exit.
      }
    }
    return {
      side: plan.opening.input.side,
      position: simulation.position,
      maturity: simulation.timestamp + BigInt(MULTIPLY_DAYS * 86400),
      openingGas: simulation.gas,
      closeReturn: close?.returnAmount,
      closeGas: close?.gas,
    };
  }

  private async tryOpening(
    opening: MultiplyOpeningRoute,
    options: { prefunded?: boolean; preview?: boolean; includeClose?: boolean },
  ) {
    let failure: unknown;
    for (const candidate of [opening, ...(opening.alternatives ?? [])]) {
      try {
        return await this.simulateOpening(candidate, options);
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  private async simulateOpening(
    opening: MultiplyOpeningRoute,
    options: { prefunded?: boolean; preview?: boolean; includeClose?: boolean },
  ) {
    const { sdk, market } = this;
    const { input, deadline, allocations: uses, route, flashAmount } = opening;
    const [address, state] = await Promise.all([
      verifyMultiplyDeployment(sdk, market),
      readMultiply(
        sdk,
        input.owner,
        market,
        options.preview ? opening.blockNumber : undefined,
      ),
    ]);
    if (
      state.rentals.length ||
      deadline <= state.block.timestamp ||
      state.market.key !== input.market.key ||
      state.market.chainId !== input.market.chainId ||
      state.tokenBalance !== 0n ||
      state.usdcBalance !== (options.prefunded ? input.amount : 0n)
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
    const strategy = multiplyStrategy(
      address,
      state,
      order,
      calls,
      preparation,
    );
    const simulationOptions: SimulationOptions = {};
    let previewRentals: bigint[] | undefined;
    if (options.preview) {
      this.fundingSlot ??= findMultiplyFundingSlot(
        sdk,
        market,
        state.block.number,
      ).catch((error) => {
        this.fundingSlot = undefined;
        throw error;
      });
      simulationOptions.stateOverrides = simulateMultiplyFunding(
        state,
        await this.fundingSlot,
        order.funding,
      );
      if (options.includeClose) {
        // Plan the post-open read calls. The account's independently read rental IDs validate them.
        const nextId = await sdk.publicClient.readContract({
          address: sdk.address,
          abi: protocolAbi,
          functionName: "nextPositionId",
          blockNumber: state.block.number,
        });
        previewRentals = uses.map((_, i) => nextId + BigInt(i));
        simulationOptions.readAfter = [
          ...[market.quoteToken, market.token].map((token) =>
            multiplyCall(
              token,
              encodeFunctionData({
                abi: erc20Abi,
                functionName: "balanceOf",
                args: [state.account],
              }),
            ),
          ),
          multiplyCall(
            sdk.address,
            encodeFunctionData({
              abi: protocolAbi,
              functionName: "getUsePositions",
              args: [state.account, 0n, BigInt(MULTIPLY_MAX_RENTALS + 1)],
            }),
          ),
          ...previewRentals.map((id) =>
            multiplyCall(
              sdk.address,
              encodeFunctionData({
                abi: protocolAbi,
                functionName: "getPosition",
                args: [id],
              }),
            ),
          ),
        ];
      }
    }
    const simulation = await this.simulateStrategy(
      strategy,
      state,
      simulationOptions,
    );
    if (options.preview && simulation.ownerBalanceBefore !== order.funding)
      throw new Error("Simulation funding did not match the opening amount");
    return {
      plan: {
        ...strategy,
        kind: "open",
        simulation,
        opening,
      } satisfies MultiplyOpen,
      stateOverrides: simulationOptions.stateOverrides,
      previewRentals,
    };
  }

  async quoteClose(
    owner: Address,
    options: { protectReturn?: boolean; state?: MultiplyState } = {},
  ): Promise<MultiplyClose> {
    return this.planClose(owner, options);
  }

  private async planClose(
    owner: Address,
    {
      protectReturn = true,
      state: suppliedState,
    }: {
      protectReturn?: boolean;
      state?: MultiplyState;
    },
    simulationOptions?: SimulationOptions,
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
    const settled = state.rentals.length === 0;
    if (state.position.amount === 0n || (!settled && !state.valid))
      throw new Error("No Multiply position");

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
    const debtAt = (timestamp: bigint) =>
      sum(
        active,
        (rental) =>
          rental.assetAmount + accruedMultiplyYield(rental, timestamp),
      );
    const repayment = debtAt(deadline);
    const minimumDebt = debtAt(state.block.timestamp);
    const locked = sum(active, (rental) => rental.quotePrincipal);
    const pump = state.side === "pump";
    const order = openingOrder(state, "close", deadline);
    const allPrincipal = sum(state.rentals, (rental) => rental.assetAmount);
    const allQuote = sum(state.rentals, (rental) => rental.quotePrincipal);
    const reserve = pump
      ? state.position.amount + allPrincipal - state.position.size
      : state.position.amount + state.position.size - allQuote;
    order.recoveryUSDC = settled
      ? state.usdcBalance
      : min(state.usdcBalance, max(0n, reserve));
    order.recoveryToken = state.tokenBalance;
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
    let buyback: Route | undefined;
    let surplus:
      | (ReturnType<typeof exactInputSurplusPath> & {
          router: Address;
          quotedAmount: bigint;
          minimumOut: bigint;
        })
      | undefined;
    const saleToken = order.recoveryToken + (pump ? locked : 0n);
    const sale = (amount: bigint) =>
      this.route(
        state.account,
        market.token,
        market.quoteToken,
        amount,
        deadline,
      );
    if (pump || repayment === 0n) {
      order.flashAmount = max(0n, repayment - order.recoveryUSDC);
      if (saleToken > 0n) {
        const saved = this.cachedCloseRoute;
        const route =
          saved &&
          saved.input.swapper === state.account &&
          BigInt(saved.input.amount) === saleToken &&
          BigInt(saved.input.deadline) <= deadline &&
          saved.quote.quotedAt + 12_000 > Date.now()
            ? saved
            : await sale(saleToken);
        this.cachedCloseRoute = route;
        if (route.minimum < order.flashAmount)
          throw new Error("Close unavailable");
        order.deadline = BigInt(route.input.deadline);
        calls = [...calls, ...swapBatch(route)];
      }
    } else {
      const bound = locked + order.recoveryUSDC;
      const required = max(0n, repayment - order.recoveryToken);
      let buy: Route | undefined;
      if (required > 0n) {
        buy = await this.route(
          state.account,
          market.quoteToken,
          market.token,
          required,
          deadline,
          SwapTradeType.ExactOutput,
        ).catch(() => undefined);
        if (!buy) {
          const principal = sum(active, (rental) => rental.assetAmount);
          const guess = min(
            bound,
            ceil(locked * required * 101n, principal * 100n),
          );
          if (guess === 0n) throw new Error("Close unavailable");
          const draft = await this.route(
            state.account,
            market.quoteToken,
            market.token,
            guess,
            deadline,
          );
          const adjusted = min(bound, ceil(guess * required, draft.minimum));
          buy =
            adjusted === guess
              ? draft
              : await this.route(
                  state.account,
                  market.quoteToken,
                  market.token,
                  adjusted,
                  deadline,
                );
        }
        if (buy.spendingLimit > bound || buy.minimum < required)
          throw new Error("Close unavailable");
        order.flashAmount = max(0n, buy.spendingLimit - order.recoveryUSDC);
        order.deadline = BigInt(buy.input.deadline);
      }
      const exactInputFallback = buy?.repayment ? undefined : buy;
      const bought = exactInputFallback
        ? BigInt(exactInputFallback.quote.estimatedAmountOut)
        : 0n;
      const expectedSurplus = max(
        0n,
        order.recoveryToken + bought - minimumDebt,
      );
      const saleLimit =
        expectedSurplus + (exactInputFallback ? max(1n, bought / 50n) : 0n);
      if (saleLimit > 0n) {
        const sell = await sale(saleLimit);
        surplus = {
          ...exactInputSurplusPath(sell.quote, sell.input),
          router: sell.quote.transaction.to,
          quotedAmount: saleLimit,
          minimumOut: sell.minimum,
        };
        order.deadline = min(order.deadline, BigInt(sell.input.deadline));
      }
      if (buy?.repayment) buyback = buy;
      else if (buy) calls = [...swapBatch(buy), ...calls];
    }
    if (
      order.flashAmount > 0n &&
      order.flashAmount > (await this.flashCapacity(state.block.number))
    )
      throw new Error("Close unavailable");

    const closeStrategy = (execution: MultiplyExecution) => {
      const batch = [...calls];
      if (buyback?.repayment) {
        const network = swapNetwork(market.chainId);
        if (!network) throw new Error("Close unavailable");
        batch.unshift(
          multiplyApproval(market.quoteToken, address, buyback.spendingLimit),
          multiplyCall(
            address,
            encodeFunctionData({
              abi: multiplyAbi,
              functionName: "buyRepayment",
              args: [
                execution,
                network.router,
                network.permit2,
                buyback.repayment.legs,
              ],
            }),
          ),
          multiplyApproval(market.quoteToken, address, 0n),
        );
      }
      if (surplus) {
        batch.push(
          multiplyApproval(market.token, address, surplus.quotedAmount),
          multiplyCall(
            address,
            encodeFunctionData({
              abi: multiplyAbi,
              functionName: "sellSurplus",
              args: [execution, surplus],
            }),
          ),
          multiplyApproval(market.token, address, 0n),
        );
      }
      return multiplyStrategy(address, state, execution, batch);
    };
    let strategy = closeStrategy(order);
    let simulation = await this.simulateStrategy(
      strategy,
      state,
      simulationOptions,
    );
    if (protectReturn) {
      strategy = closeStrategy({
        ...order,
        minimumReturn: (simulation.returnAmount * (bps - closeSlippage)) / bps,
      });
      simulation = await this.simulateStrategy(
        strategy,
        state,
        simulationOptions,
      );
    }
    const pnl = simulation.returnAmount - state.position.amount;
    return {
      ...strategy,
      kind: "close",
      protectedReturn: protectReturn,
      simulation,
      pnl,
    } satisfies MultiplyClose;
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
