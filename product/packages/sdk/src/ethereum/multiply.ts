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
  validateExactOutputSwap,
  validateAgentSwap,
} from "../uniswap/swap-calls.ts";
import { safeAbi, type SafeCall } from "../safe/core.ts";
import { protocolAbi } from "./abi.ts";
import { actionData, type EthereumClient } from "./client.ts";
import { pairIdFor } from "./math.ts";
import {
  authorizeMultiply,
  confirmMultiplyBalance,
  deployPositionAccount,
  findMultiplyFundingSlot,
  MULTIPLY_DAYS,
  MULTIPLY_MAX_RENTALS,
  multiplyAbi,
  multiplyApproval,
  multiplyCall,
  multiplyKind,
  readMultiply,
  readPositionAccount,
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
};
type TokenPrice = Readonly<{ usd: bigint; token: bigint }>;

function quotedTokenPrice(route: Route, usdToken: Address): TokenPrice {
  const input = BigInt(route.quote.amountIn);
  const output = BigInt(route.quote.estimatedAmountOut);
  return isAddressEqual(route.input.tokenIn, usdToken)
    ? { usd: input, token: output }
    : { usd: output, token: input };
}

function tokenValue(balance: bigint, price?: TokenPrice) {
  if (balance === 0n) return 0n;
  return price ? (balance * price.usd) / price.token : undefined;
}

type Discovery = { baseTick: number; stepTicks: number };
type SimulationOptions = NonNullable<
  Parameters<typeof simulateMultiplyExecution>[5]
>;
export type MultiplyInput = {
  owner: Address;
  market: MultiplyMarket;
  /** Additional USD funding from the owner's wallet, in raw token units. */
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
  budget: { quote: bigint; principal: bigint },
) {
  const ordered = [...ticks].sort((a, b) => {
    if (a.state.priceX128 !== b.state.priceX128)
      return a.state.priceX128 < b.state.priceX128 ? -1 : 1;
    return a.state.availableSupply > b.state.availableSupply ? -1 : 1;
  });
  const units = (tick: Tick) => tick.state.availableSupply;
  const preferred = ordered.find((tick) => units(tick) >= requested);
  const byLiquidity = [...ordered].sort((a, b) =>
    units(a) > units(b) ? -1 : 1,
  );
  const orders = [ordered, ...(preferred ? [[preferred]] : []), byLiquidity];
  const variants =
    side === "pump" ? [...orders, [...ordered].reverse()] : orders;
  const seen = new Set<string>();
  const candidates: Allocation[][] = [];
  for (const order of variants) {
    let quoteLeft = budget.quote;
    let principalLeft = budget.principal;
    const items: { tick: Tick; principal: bigint }[] = [];
    for (const tick of order) {
      const byQuote = (quoteLeft * Q128) / tick.state.priceX128;
      const principal = min(min(byQuote, principalLeft), units(tick));
      if (principal === 0n) continue;
      items.push({ tick, principal });
      quoteLeft -= ceil(principal * tick.state.priceX128, Q128);
      principalLeft -= principal;
      if (principalLeft === 0n || items.length === MULTIPLY_MAX_RENTALS) break;
    }
    const key = items
      .map(({ tick, principal }) => `${tick.id}:${principal}`)
      .join(",");
    if (!key || seen.has(key) || budget.principal - principalLeft < requested)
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
    nonce: state.nonce,
    deadline,
    kind: multiplyKind[kind],
    flashAmount: 0n,
    funding: 0n,
    minimumReturn: 0n,
    amount: 0n,
    size: 0n,
    rentalCount: 0,
  };
}

export type MultiplyOpeningRoute = {
  input: MultiplyInput;
  allocations: Allocation[];
  route?: Route;
  funding: bigint;
  usdcBalance: bigint;
  tokenBalance: bigint;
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
  readonly price?: TokenPrice;
  readonly closingEquity?: bigint;
  readonly pnl?: bigint;
};
export type MultiplyPlan = MultiplyOpen | MultiplyClose;

function assertMultiplyDeadline(order: MultiplyExecution) {
  if (BigInt(Math.floor(Date.now() / 1000)) >= order.deadline)
    throw new Error("Quote expired. Review a fresh quote.");
}

export class MultiplyClient {
  private fundingSlot?: Promise<bigint>;

  constructor(
    readonly sdk: EthereumClient,
    readonly market: MultiplyMarket,
    private readonly quoteSwap: QuoteSwap,
  ) {}

  async readMultiply(owner: Address) {
    return readMultiply(this.sdk, owner, this.market);
  }

  async readClosingEquity(
    owner: Address,
    payout: bigint,
    blockNumber: bigint,
    price?: TokenPrice,
  ) {
    const { tokenBalance, usdcBalance } = await readPositionAccount(
      this.sdk,
      owner,
      this.market,
      blockNumber,
    );
    const value = tokenValue(tokenBalance, price);
    return {
      tokenBalance,
      usdcBalance,
      equity: value === undefined ? undefined : payout + usdcBalance + value,
    };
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
      simulation.position.amount !== strategy.order.amount ||
      simulation.position.size !== strategy.order.size ||
      simulation.ownerDelta !== -strategy.order.funding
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
    const spendingLimit = tradeType
      ? validateExactOutputSwap(quote, input)
      : amount;
    if (!tradeType) validateAgentSwap(quote, input, 1n);
    return {
      input,
      quote,
      minimum: BigInt(quote.minimumAmountOut),
      spendingLimit,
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

  private async openingPrice(account: Address, usd: bigint, deadline: bigint) {
    const { quoteToken, token } = this.market;
    const route = await this.route(account, quoteToken, token, usd, deadline);
    return quotedTokenPrice(route, quoteToken);
  }

  private async openingCapital(
    owner: Address,
    funding: bigint,
    snapshot: Awaited<ReturnType<MultiplyClient["discoverRentals"]>>,
    deadline: bigint,
    requestSwap?: () => void,
    side?: MultiplySide,
  ) {
    const balances = await readPositionAccount(
      this.sdk,
      owner,
      this.market,
      snapshot.block.number,
    );
    const cash = balances.usdcBalance + funding;
    if (cash > MAX_AMOUNT) throw new Error("Invalid Multiply amount");
    let price: TokenPrice | undefined;
    if (balances.tokenBalance > 0n) {
      let swapAmount = cash;
      if (swapAmount === 0n) {
        const pump =
          side !== "dump" &&
          activeTicks(snapshot.ticks, this.market, "pump")[0];
        const dump =
          side !== "pump" &&
          activeTicks(snapshot.ticks, this.market, "dump")[0];
        if (!pump && !dump) throw new Error("Rental liquidity unavailable");
        // Use the rental price to seed a USD-to-TOKEN strategy quote for a token-only account.
        swapAmount = pump
          ? ceil(balances.tokenBalance * Q128, pump.state.priceX128)
          : ceil(
              balances.tokenBalance * (dump ? dump.state.priceX128 : 0n),
              Q128,
            );
      }
      requestSwap?.();
      price = await this.openingPrice(balances.account, swapAmount, deadline);
    }
    const value = tokenValue(balances.tokenBalance, price) ?? 0n;
    return { ...balances, price, cash, value, equity: cash + value };
  }

  async quoteOpeningRoute(
    input: MultiplyInput,
    snapshot: Awaited<ReturnType<MultiplyClient["discoverRentals"]>>,
    requestSwap?: () => void,
    capital?: Awaited<ReturnType<MultiplyClient["openingCapital"]>>,
    dumpPrice?: TokenPrice,
  ): Promise<MultiplyOpeningRoute> {
    const { market, sdk } = this;
    const { amount, multiplier, side, owner } = input;
    if (
      input.market.chainId !== market.chainId ||
      input.market.key !== market.key ||
      amount < 0n ||
      amount > MAX_AMOUNT ||
      !Number.isSafeInteger(multiplier) ||
      multiplier < 2
    )
      throw new Error("Invalid Multiply amount or multiplier");
    const ticks = activeTicks(snapshot.ticks, market, side);
    if (!ticks.length) throw new Error("Rental liquidity unavailable");

    const deadline =
      max(snapshot.block.timestamp, BigInt(Math.floor(Date.now() / 1000))) +
      deadlineSeconds;
    const balances =
      capital ??
      (await this.openingCapital(
        owner,
        amount,
        snapshot,
        deadline,
        requestSwap,
        side,
      ));
    const { account, tokenBalance, usdcBalance, cash, equity, value } =
      balances;
    const target = equity * BigInt(multiplier);
    if (target === 0n || target > MAX_AMOUNT)
      throw new Error("Invalid Multiply amount or multiplier");
    const funding = amount;
    const pump = side === "pump";
    const purchase = max(0n, target - value);
    let pumpRoute: Route | undefined;
    let requested: bigint;
    let budget: { quote: bigint; principal: bigint };
    if (pump) {
      const flash = max(0n, purchase - cash);
      if (flash > snapshot.flash)
        throw new Error("Insufficient flash liquidity");
      if (purchase > 0n) {
        requestSwap?.();
        pumpRoute = await this.route(
          account,
          market.quoteToken,
          market.token,
          purchase,
          deadline,
        );
      }
      requested = max(1n, flash);
      budget = {
        quote: tokenBalance + (pumpRoute?.minimum ?? 0n),
        principal: requested,
      };
    } else {
      dumpPrice ??= balances.price;
      if (!dumpPrice) {
        requestSwap?.();
        dumpPrice = await this.openingPrice(account, cash, deadline);
      }
      requested = (target * dumpPrice.token) / dumpPrice.usd;
      if (requested === 0n)
        throw new Error("No matching executable Multiply route");
      budget = { quote: cash + snapshot.flash, principal: requested };
    }

    const candidates = await allocations(
      sdk,
      ticks,
      side,
      requested,
      snapshot.block.number,
      budget,
    );
    const ranked: { score: bigint; opening: MultiplyOpeningRoute }[] = [];
    const dumpRoutes = new Map<bigint, Promise<Route>>();
    const repaymentRoutes = new Map<bigint, Promise<Route>>();
    for (const candidate of candidates) {
      const rented = sum(candidate, (item) => item.principal);
      const locked = sum(candidate, (item) => item.lockedQuote);
      const fullYield = sum(candidate, (item) => item.fullYield);
      const flash = pump ? max(0n, purchase - cash) : max(0n, locked - cash);
      if (flash > snapshot.flash) continue;
      try {
        let route = pumpRoute;
        let score = -fullYield;
        if (pump) {
          if (locked > budget.quote) continue;
        } else {
          const saleAmount = rented + tokenBalance;
          let sale = dumpRoutes.get(saleAmount);
          if (!sale) {
            requestSwap?.();
            sale = this.route(
              account,
              market.token,
              market.quoteToken,
              saleAmount,
              deadline,
            );
            dumpRoutes.set(saleAmount, sale);
          }
          route = await sale;
          if (route.minimum < flash) continue;
          const debt =
            rented +
            sum(candidate, ({ fullYield: fee }) =>
              ceil(fee * deadlineSeconds, BigInt(MULTIPLY_DAYS * 86400)),
            );
          let buy = repaymentRoutes.get(debt);
          if (!buy) {
            requestSwap?.();
            buy = this.route(
              account,
              market.quoteToken,
              market.token,
              debt,
              deadline,
              SwapTradeType.ExactOutput,
            );
            repaymentRoutes.set(debt, buy);
          }
          const repayment = await buy;
          const available = cash + route.minimum;
          if (repayment.spendingLimit > available) continue;
          score =
            BigInt(route.quote.estimatedAmountOut) - repayment.spendingLimit;
        }
        ranked.push({
          score: score - (equity / 1_000n) * BigInt(candidate.length),
          opening: {
            input,
            allocations: candidate,
            route,
            funding,
            usdcBalance,
            tokenBalance,
            flashAmount: flash,
            size: target,
            amount: equity,
            fullYield,
            deadline,
            blockNumber: snapshot.block.number,
          },
        });
      } catch {
        // Other allocations can have different funding or repayment requirements.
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
    const ticksBySide = {
      pump: activeTicks(snapshot.ticks, this.market, "pump"),
      dump: activeTicks(snapshot.ticks, this.market, "dump"),
    };
    if (
      input.amount < 0n ||
      input.amount > MAX_AMOUNT ||
      (!ticksBySide.pump.length && !ticksBySide.dump.length)
    )
      return { pump: unavailable, dump: unavailable };
    const deadline =
      max(snapshot.block.timestamp, BigInt(Math.floor(Date.now() / 1000))) +
      deadlineSeconds;
    const capital = await this.openingCapital(
      input.owner,
      input.amount,
      snapshot,
      deadline,
    ).catch(() => undefined);
    if (!capital || capital.equity === 0n)
      return { pump: unavailable, dump: unavailable };
    const compute = async (side: MultiplySide) => {
      const ticks = ticksBySide[side];
      if (!ticks.length) return unavailable;
      const byLiquidity = [...ticks].sort((a, b) =>
        a.state.availableSupply === b.state.availableSupply
          ? 0
          : a.state.availableSupply > b.state.availableSupply
            ? -1
            : 1,
      );
      const liquidity = sum(
        byLiquidity.slice(0, MULTIPLY_MAX_RENTALS),
        ({ state }) => state.availableSupply,
      );
      const { equity, account, cash } = capital;
      let dumpPrice: TokenPrice | undefined;
      let bound = (min(snapshot.flash, liquidity) + equity) / equity;
      if (side === "dump") {
        dumpPrice =
          capital.price ??
          (await this.openingPrice(account, cash, deadline).catch(
            () => undefined,
          ));
        if (!dumpPrice) return unavailable;
        const bestPrice = ticks.reduce(
          (price, tick) => min(price, tick.state.priceX128),
          ticks[0].state.priceX128,
        );
        const affordable = ((snapshot.flash + cash) * Q128) / bestPrice;
        bound =
          (min(affordable, liquidity) * dumpPrice.usd) /
          (equity * dumpPrice.token);
      }
      const cap = min(
        min(MAX_AMOUNT / equity, BigInt(Number.MAX_SAFE_INTEGER)),
        bound,
      );
      if (cap < 2n) return unavailable;
      const attempts = new Set([2n, cap, (cap + 2n) / 2n]);
      const executable: number[] = [];
      let maximum = 0;
      let budget = side === "pump" ? 6 : 7;
      const requestSwap = () => {
        if (budget <= 0) throw new Error("Multiply quote budget exhausted");
        --budget;
      };
      const tryQuote = async (sample: bigint) => {
        if (budget <= 0) return;
        const multiplier = Number(sample);
        try {
          const quote = await this.quoteOpeningRoute(
            { ...input, side, multiplier },
            snapshot,
            requestSwap,
            capital,
            dumpPrice,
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
    return { pump, dump, equity: capital.equity };
  }

  async quoteMultiply(
    opening: MultiplyOpeningRoute,
    options: { prefunded?: boolean } = {},
  ): Promise<MultiplyOpen> {
    if (options.prefunded && opening.funding > 0n)
      throw new Error("Position Account funding is insufficient");
    return (await this.tryOpening(opening, false)).plan;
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
    const { plan, stateOverrides, rentals } = await this.tryOpening(
      opening,
      true,
    );
    const { state, simulation, authorization, preparation } = plan;
    let close: MultiplyClose | undefined;
    if (includeClose) {
      try {
        const side = validateMultiplyRentals(
          rentals,
          simulation.position,
          state.account,
          this.market,
        );
        if (!side) throw new Error("Invalid preview position");
        close = await this.planClose(
          state.owner,
          {
            protectReturn: false,
            state: {
              ...state,
              deployed: true,
              valid: true,
              nonce: state.nonce + 1n,
              position: simulation.position,
              rentals,
              side,
              maturity: rentals[0].maturity,
              usdcBalance: simulation.remainingUSD,
              tokenBalance: simulation.remainingToken,
            },
          },
          {
            stateOverrides,
            replay: [
              ...preparation,
              authorization.approval,
              authorization.approvedExecution,
            ],
          },
        );
      } catch {
        // An opening may execute even when available liquidity cannot support an immediate exit.
      }
    }
    return {
      side: plan.opening.input.side,
      position: simulation.position,
      maturity: rentals[0].maturity,
      openingGas: simulation.gas,
      closeReturn: close?.simulation.returnAmount,
      closeGas: close?.simulation.gas,
      closingEquity: close?.closingEquity,
      remainingUSD: close?.simulation.remainingUSD,
      remainingToken: close?.simulation.remainingToken,
      pnl: close?.pnl,
    };
  }

  private async tryOpening(opening: MultiplyOpeningRoute, preview: boolean) {
    let failure: unknown;
    for (const candidate of [opening, ...(opening.alternatives ?? [])]) {
      try {
        return await this.simulateOpening(candidate, preview);
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  private async simulateOpening(
    opening: MultiplyOpeningRoute,
    preview: boolean,
  ) {
    const { sdk, market } = this;
    const {
      input,
      deadline,
      allocations: uses,
      route,
      flashAmount,
      funding,
    } = opening;
    const [address, state] = await Promise.all([
      verifyMultiplyDeployment(sdk, market),
      readMultiply(sdk, input.owner, market, opening.blockNumber),
    ]);
    if (
      state.rentals.length ||
      deadline <= state.block.timestamp ||
      state.market.key !== input.market.key ||
      state.market.chainId !== input.market.chainId ||
      state.tokenBalance !== opening.tokenBalance ||
      state.usdcBalance !== opening.usdcBalance ||
      funding !== input.amount
    )
      throw new Error("Position Account changed. Review a fresh quote.");

    const order = {
      ...openingOrder(state, "open", deadline),
      flashAmount,
      funding,
      amount: opening.amount,
      size: opening.size,
      rentalCount: uses.length,
    };
    const pump = input.side === "pump";
    const swap = route ? swapBatch(route) : [];
    const rental = rentalBatch(
      sdk,
      pump ? market.token : market.quoteToken,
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
    const calls = [
      confirmMultiplyBalance(address, market.token, state.tokenBalance),
      ...(pump ? [...swap, ...rental] : [...rental, ...swap]),
    ];
    const preparation: SafeCall[] = [];
    if (!state.deployed)
      preparation.push(deployPositionAccount(input.owner, market));
    if (funding > 0n) {
      const allowance = await sdk.publicClient.readContract({
        address: market.quoteToken,
        abi: erc20Abi,
        functionName: "allowance",
        args: [input.owner, state.account],
        blockNumber: state.block.number,
      });
      if (allowance !== funding) {
        if (allowance > 0n)
          preparation.push(
            multiplyApproval(market.quoteToken, state.account, 0n),
          );
        preparation.push(
          multiplyApproval(market.quoteToken, state.account, funding),
        );
      }
    }
    const nextId = await sdk.publicClient.readContract({
      address: sdk.address,
      abi: protocolAbi,
      functionName: "nextPositionId",
      blockNumber: state.block.number,
    });
    const expectedIds = uses.map((_, i) => nextId + BigInt(i));
    const readAfter = [
      multiplyCall(
        sdk.address,
        encodeFunctionData({
          abi: protocolAbi,
          functionName: "getUsePositions",
          args: [state.account, 0n, BigInt(MULTIPLY_MAX_RENTALS + 1)],
        }),
      ),
      ...expectedIds.map((id) =>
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
    let stateOverrides: SimulationOptions["stateOverrides"];
    if (preview && funding > 0n) {
      this.fundingSlot ??= findMultiplyFundingSlot(
        sdk,
        market,
        state.block.number,
      ).catch((error) => {
        this.fundingSlot = undefined;
        throw error;
      });
      stateOverrides = simulateMultiplyFunding(
        state,
        await this.fundingSlot,
        funding,
      );
    }
    const simulationOptions = { stateOverrides, readAfter };
    let strategy = multiplyStrategy(address, state, order, calls, preparation);
    let simulation = await this.simulateStrategy(
      strategy,
      state,
      simulationOptions,
    );
    const [idsBytes, ...positions] = simulation.reads;
    const ids = decodeFunctionResult({
      abi: protocolAbi,
      functionName: "getUsePositions",
      data: idsBytes,
    });
    if (
      ids.length !== expectedIds.length ||
      !expectedIds.every((id) => ids.includes(id))
    )
      throw new Error("Unexpected Multiply rentals");
    const rentals = expectedIds.map((id, i) => {
      const rental = decodeFunctionResult({
        abi: protocolAbi,
        functionName: "getPosition",
        data: positions[i],
      });
      const use = uses.find((item) => item.tick.id === rental.tickId);
      if (!use) throw new Error("Unexpected Multiply tick");
      return { ...rental, id, tick: use.tick.state };
    });
    if (
      validateMultiplyRentals(
        rentals,
        simulation.position,
        state.account,
        market,
      ) !== input.side
    )
      throw new Error("Invalid simulated Multiply position");

    const principal = sum(rentals, (item) => item.assetAmount);
    const collateral = sum(rentals, (item) => item.quotePrincipal);
    const exposure = pump
      ? simulation.remainingToken + collateral
      : max(0n, principal - simulation.remainingToken);
    // Remove the rental cash flows from the simulated balances to recover the swap fill.
    const traded = pump
      ? exposure - state.tokenBalance
      : exposure + state.tokenBalance;
    const cash = state.usdcBalance + funding;
    const swapUSD = pump
      ? cash + principal - simulation.remainingUSD
      : simulation.remainingUSD + collateral - cash;
    if (traded <= 0n || swapUSD <= 0n)
      throw new Error("Cannot value Multiply exposure");
    const size = (exposure * swapUSD) / traded;
    if (size === 0n || size > MAX_AMOUNT)
      throw new Error("Cannot value Multiply exposure");
    if (size !== order.size) {
      const original = simulation;
      strategy = multiplyStrategy(
        address,
        state,
        { ...order, size },
        calls,
        preparation,
      );
      simulation = await this.simulateStrategy(
        strategy,
        state,
        simulationOptions,
      );
      if (
        simulation.remainingUSD !== original.remainingUSD ||
        simulation.remainingToken !== original.remainingToken ||
        simulation.reads.some(
          (result, index) => result !== original.reads[index],
        )
      )
        throw new Error("Multiply execution changed during simulation");
    }
    if (preview && funding > 0n && simulation.ownerBalanceBefore !== funding)
      throw new Error("Simulation funding did not match the opening amount");
    return {
      plan: {
        ...strategy,
        kind: "open",
        simulation,
        opening: { ...opening, size },
      } satisfies MultiplyOpen,
      stateOverrides,
      rentals,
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
    if (!state.valid) throw new Error("No Multiply position");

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
    const pump = state.side === "pump";
    const order = openingOrder(state, "close", deadline);
    const calls = [
      confirmMultiplyBalance(address, market.token, state.tokenBalance),
    ];
    let price: TokenPrice | undefined;

    if (pump) {
      order.flashAmount = max(0n, repayment - state.usdcBalance);
    } else {
      const purchase = max(0n, repayment - state.tokenBalance);
      if (purchase > 0n) {
        const buy = await this.route(
          state.account,
          market.quoteToken,
          market.token,
          purchase,
          deadline,
          SwapTradeType.ExactOutput,
        ).catch(() => {
          throw new Error("Close unavailable");
        });
        order.flashAmount = max(0n, buy.spendingLimit - state.usdcBalance);
        if (order.flashAmount > sum(active, (rental) => rental.quotePrincipal))
          throw new Error("Close unavailable");
        price = quotedTokenPrice(buy, market.quoteToken);
        calls.push(...swapBatch(buy));
      }
    }

    // A later repayment can automatically settle an earlier expired rental in its tick.
    const settlement = [...matured]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((rental) => actionData({ kind: "close", positionId: rental.id }));
    const repayments = active.map((rental) =>
      actionData({
        kind: "repay",
        positionId: rental.id,
        maxYieldAsset: accruedMultiplyYield(rental, deadline),
      }),
    );
    calls.push(
      ...rentalBatch(sdk, pump ? market.quoteToken : market.token, repayment, [
        ...settlement,
        ...repayments,
      ]),
    );
    if (pump) {
      const sale =
        state.tokenBalance + sum(active, (rental) => rental.quotePrincipal);
      if (sale > 0n) {
        const route = await this.route(
          state.account,
          market.token,
          market.quoteToken,
          sale,
          deadline,
        ).catch(() => {
          throw new Error("Close unavailable");
        });
        price = quotedTokenPrice(route, market.quoteToken);
        calls.push(...swapBatch(route));
      }
    }
    if (
      order.flashAmount > 0n &&
      order.flashAmount > (await this.flashCapacity(state.block.number))
    )
      throw new Error("Close unavailable");

    let strategy = multiplyStrategy(address, state, order, calls);
    let simulation = await this.simulateStrategy(
      strategy,
      state,
      simulationOptions,
    );
    if (protectReturn) {
      strategy = multiplyStrategy(
        address,
        state,
        {
          ...order,
          minimumReturn:
            (simulation.returnAmount * (bps - closeSlippage)) / bps,
        },
        calls,
      );
      simulation = await this.simulateStrategy(
        strategy,
        state,
        simulationOptions,
      );
    }
    const value = tokenValue(simulation.remainingToken, price);
    const closingEquity =
      value === undefined
        ? undefined
        : simulation.returnAmount + simulation.remainingUSD + value;
    const pnl =
      closingEquity === undefined
        ? undefined
        : closingEquity - state.position.amount;
    return {
      ...strategy,
      kind: "close",
      protectedReturn: protectReturn,
      simulation,
      price,
      closingEquity,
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
