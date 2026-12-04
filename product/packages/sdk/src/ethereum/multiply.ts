import { morphoDeployments } from "./multiply.generated.ts";
import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  parseEventLogs,
  type Address,
  type Block,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { MAX_DISCOVERY_RADIUS, Q128, MAX_AMOUNT } from "../constants.ts";
import {
  DEFAULT_SWAP_SLIPPAGE,
  SwapError,
  SwapTradeType,
  type SwapInput,
  type SwapPriceResult,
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
  MultiplySimulationRevertedError,
  readMultiply,
  readPositionAccount,
  simulateMultiplyExecution,
  simulateMultiplyFunding,
  validateMultiplyRentals,
  verifyMultiplyDeployment,
  type MultiplyExecution,
  type MultiplyMarket,
  type MultiplyPosition,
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

type QuoteSwap = (
  input: SwapInput,
  signal?: AbortSignal,
) => Promise<SwapQuoteResult>;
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
type Discovery = { baseTick: number; stepTicks: number };
type RentalSnapshot = {
  block: Block<bigint, false, "latest">;
  ticks: Tick[];
  flash: bigint;
};
type AccountBalances = Pick<
  MultiplyState,
  "account" | "usdcBalance" | "tokenBalance"
>;
type QuotePrice = (
  input: SwapInput,
  signal?: AbortSignal,
) => Promise<SwapPriceResult>;

export class MultiplyLiquidityError extends Error {
  constructor(cause?: unknown) {
    super("No executable rental liquidity for this play", { cause });
  }
}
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

function assertOpeningInput(input: MultiplyInput, market: MultiplyMarket) {
  if (
    input.market.chainId !== market.chainId ||
    input.market.key !== market.key ||
    input.amount < 0n ||
    input.amount > MAX_AMOUNT ||
    !Number.isSafeInteger(input.multiplier) ||
    input.multiplier < 2
  )
    throw new Error("Invalid Multiply amount or multiplier");
}

function openingDeadline(snapshot: RentalSnapshot) {
  return (
    max(snapshot.block.timestamp, BigInt(Math.floor(Date.now() / 1000))) +
    deadlineSeconds
  );
}

function missingSwapRoute(error: unknown) {
  return (
    error instanceof SwapError && (error.status === 404 || error.status === 422)
  );
}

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

function bestRentalPrice(ticks: readonly Tick[]) {
  return ticks.reduce(
    (best, tick) => min(best, tick.state.priceX128),
    ticks[0].state.priceX128,
  );
}

function multiplierBound(
  snapshot: RentalSnapshot,
  ticks: readonly Tick[],
  side: MultiplySide,
  cash: bigint,
  tokenBalance: bigint,
) {
  if (
    !ticks.length ||
    cash < 0n ||
    cash > MAX_AMOUNT ||
    (!cash && !tokenBalance)
  )
    return 0;
  const bestPrice = bestRentalPrice(ticks);
  const liquidity = rentalCapacity(ticks, (tick) => tick.state.availableSupply);
  let bound: bigint;
  if (side === "pump") {
    const base = cash || ceil(tokenBalance * Q128, bestPrice);
    bound = 1n + min(min(snapshot.flash, liquidity), MAX_AMOUNT - cash) / base;
  } else if (cash > 0n) {
    const locked = rentalCapacity(ticks, (tick) =>
      ceil(tick.state.availableSupply * tick.state.priceX128, Q128),
    );
    bound = min(min(MAX_AMOUNT, cash + snapshot.flash), locked) / cash;
  } else {
    const affordable = (min(snapshot.flash, MAX_AMOUNT) * Q128) / bestPrice;
    bound = min(min(affordable, liquidity), MAX_AMOUNT) / tokenBalance;
  }
  return Number(min(bound, BigInt(Number.MAX_SAFE_INTEGER)));
}

export function multiplyCapacity(
  market: MultiplyMarket,
  snapshot: RentalSnapshot,
  amount: bigint,
  balances?: Pick<AccountBalances, "usdcBalance" | "tokenBalance">,
) {
  const cash = amount + (balances?.usdcBalance ?? 0n);
  const tokenBalance = balances?.tokenBalance ?? 0n;
  const bound = (side: MultiplySide) =>
    multiplierBound(
      snapshot,
      activeTicks(snapshot.ticks, market, side),
      side,
      cash,
      tokenBalance,
    );
  return { pump: bound("pump"), dump: bound("dump") };
}

function rentalCapacity(ticks: readonly Tick[], units: (tick: Tick) => bigint) {
  return [...ticks]
    .map(units)
    .sort((a, b) => (a === b ? 0 : a > b ? -1 : 1))
    .slice(0, MULTIPLY_MAX_RENTALS)
    .reduce((total, amount) => total + amount, 0n);
}

// Each allocation uses a tick once, so its execution does not reprice another Use in that tick.
async function allocations(
  sdk: EthereumClient,
  ticks: readonly Tick[],
  side: MultiplySide,
  blockNumber: bigint,
  budget: { quote: bigint; principal: bigint },
  fillQuote: boolean,
) {
  const ordered = [...ticks].sort((a, b) => {
    if (a.state.priceX128 !== b.state.priceX128)
      return a.state.priceX128 < b.state.priceX128 ? -1 : 1;
    return a.state.availableSupply > b.state.availableSupply ? -1 : 1;
  });
  const units = (tick: Tick) =>
    fillQuote
      ? ceil(tick.state.availableSupply * tick.state.priceX128, Q128)
      : tick.state.availableSupply;
  const preferred = ordered.find(
    (tick) => units(tick) >= (fillQuote ? budget.quote : budget.principal),
  );
  const byLiquidity = [...ordered].sort((a, b) =>
    units(a) > units(b) ? -1 : 1,
  );
  const orders = [ordered, ...(preferred ? [[preferred]] : []), byLiquidity];
  const variants =
    side === "pump" ? [...orders, [...ordered].reverse()] : orders;
  const seen = new Set<string>();
  const candidates: { tick: Tick; principal: bigint }[][] = [];
  for (const order of variants) {
    let quoteLeft = budget.quote;
    let principalLeft = budget.principal;
    const items: { tick: Tick; principal: bigint }[] = [];
    for (const tick of order) {
      const byQuote = (quoteLeft * Q128) / tick.state.priceX128;
      const principal = min(
        min(byQuote, principalLeft),
        tick.state.availableSupply,
      );
      if (principal === 0n) continue;
      items.push({ tick, principal });
      quoteLeft -= ceil(principal * tick.state.priceX128, Q128);
      principalLeft -= principal;
      if (principalLeft === 0n || items.length === MULTIPLY_MAX_RENTALS) break;
    }
    const key = items
      .map(({ tick, principal }) => `${tick.id}:${principal}`)
      .join(",");
    const last = items.at(-1);
    if (!last || seen.has(key)) continue;
    if (
      fillQuote
        ? quoteLeft >= ceil(last.tick.state.priceX128, Q128)
        : principalLeft !== 0n
    )
      continue;
    seen.add(key);
    candidates.push(items);
  }
  const quotes = new Map<string, Promise<readonly [bigint, bigint]>>();
  return Promise.all(
    candidates.map((items) =>
      Promise.all(
        items.map(async (item) => {
          const key = `${item.tick.id}:${item.principal}`;
          let quote = quotes.get(key);
          if (!quote) {
            quote = sdk.quoteUse(item.tick.id, item.principal, blockNumber);
            quotes.set(key, quote);
          }
          const [lockedQuote, fullYield] = await quote;
          return { ...item, lockedQuote, fullYield };
        }),
      ),
    ),
  );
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
  readonly pnl: bigint;
};
export type MultiplyPlan = MultiplyOpen | MultiplyClose;
export type MultiplyPlay = {
  market: MultiplyMarket;
  startedAt: number;
  account: Address;
  side: MultiplySide;
  position: MultiplyPosition;
  maturity: bigint;
  rentals: MultiplyState["rentals"];
  remainingUSD: bigint;
  remainingToken: bigint;
};

function assertMultiplyDeadline(order: MultiplyExecution) {
  if (BigInt(Math.floor(Date.now() / 1000)) >= order.deadline)
    throw new Error("Quote expired. Review a fresh quote.");
}

export class MultiplyClient {
  private fundingSlot?: Promise<bigint>;
  private deployment?: { address: Promise<Address>; expires: number };

  constructor(
    readonly sdk: EthereumClient,
    readonly market: MultiplyMarket,
    private readonly quoteSwap: QuoteSwap,
    private readonly quotePrice?: QuotePrice,
  ) {}

  async readMultiply(owner: Address) {
    return readMultiply(this.sdk, owner, this.market);
  }

  private verifiedDeployment() {
    if (!this.deployment || this.deployment.expires <= Date.now()) {
      const address = verifyMultiplyDeployment(this.sdk, this.market).catch(
        (error) => {
          if (this.deployment?.address === address) this.deployment = undefined;
          throw error;
        },
      );
      this.deployment = { address, expires: Date.now() + 60_000 };
    }
    return this.deployment.address;
  }

  async readClosingBalances(owner: Address, blockNumber: bigint) {
    const { tokenBalance, usdcBalance } = await readPositionAccount(
      this.sdk,
      owner,
      this.market,
      blockNumber,
    );
    return { tokenBalance, usdcBalance };
  }

  /** Quote and simulate a fresh opening for this client's market. */
  async prepareOpen(
    input: Omit<MultiplyInput, "market">,
    discovery: Discovery,
    options: {
      prefunded?: boolean;
      snapshot?: RentalSnapshot;
      signal?: AbortSignal;
    } = {},
  ) {
    if (options.prefunded && input.amount > 0n)
      throw new Error("Position Account funding is insufficient");
    const { plan } = await this.findOpening(
      input,
      options.snapshot ?? (await this.discoverRentals(discovery)),
      false,
      options.signal,
    );
    return plan;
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
    signal?: AbortSignal,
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
      await this.quoteSwap(input, signal),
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

  private price(
    account: Address,
    tokenIn: Address,
    tokenOut: Address,
    amount: bigint,
    tradeType?: SwapInput["tradeType"],
    signal?: AbortSignal,
  ) {
    const input = {
      chainId: this.market.chainId,
      tokenIn,
      tokenOut,
      amount: amount.toString(),
      swapper: account,
      slippage: DEFAULT_SWAP_SLIPPAGE,
      ...(tradeType ? { tradeType } : {}),
    };
    return (this.quotePrice ?? this.quoteSwap)(input, signal);
  }

  async discoverRentals(discovery: Discovery): Promise<RentalSnapshot> {
    const { sdk, market } = this;
    const block = await sdk.publicClient.getBlock();
    const [result, flash] = await Promise.all([
      sdk.discover(pairIdFor(market.token, market.quoteToken), {
        ...discovery,
        duration: MULTIPLY_DAYS,
        blockNumber: block.number,
        radius: MAX_DISCOVERY_RADIUS,
      }),
      this.flashCapacity(block.number),
    ]);
    if (!result.complete)
      throw new Error("Liquidity discovery is temporarily unavailable");
    const ticks = result.reads.flatMap((read) =>
      read.status === "exists" ? [read.tick] : [],
    );
    return { block, ticks, flash };
  }

  private async findOpening(
    input: Omit<MultiplyInput, "market">,
    snapshot: RentalSnapshot,
    preview: boolean,
    signal?: AbortSignal,
  ) {
    const { sdk, market } = this;
    assertOpeningInput({ ...input, market }, market);
    signal?.throwIfAborted();
    if (!activeTicks(snapshot.ticks, market, input.side).length)
      throw new MultiplyLiquidityError();
    const [balances, walletFunding] = await Promise.all([
      readPositionAccount(sdk, input.owner, market, snapshot.block.number),
      !preview && input.amount > 0n
        ? sdk.publicClient.readContract({
            address: market.quoteToken,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [input.owner],
            blockNumber: snapshot.block.number,
          })
        : input.amount,
    ]);
    if (walletFunding < input.amount)
      throw new Error("Insufficient wallet funding");
    if (
      multiplyCapacity(market, snapshot, input.amount, balances)[input.side] <
      input.multiplier
    )
      throw new MultiplyLiquidityError();
    let openingState: ReturnType<typeof readMultiply> | undefined;
    let lastRevert: MultiplySimulationRevertedError | undefined;
    for await (const { opening } of this.openingRoutes(
      { ...input, market },
      snapshot,
      undefined,
      balances,
      { signal },
    )) {
      signal?.throwIfAborted();
      try {
        openingState ??= readMultiply(
          sdk,
          input.owner,
          market,
          snapshot.block,
          balances,
        );
        return await this.simulateOpening(opening, preview, openingState);
      } catch (error) {
        if (!(error instanceof MultiplySimulationRevertedError)) throw error;
        lastRevert = error;
      }
    }
    throw new MultiplyLiquidityError(lastRevert);
  }

  async quoteOpeningRoute(
    input: MultiplyInput,
    snapshot: RentalSnapshot,
    requestSwap?: () => void,
    balances?: AccountBalances,
  ): Promise<MultiplyOpeningRoute> {
    const ranked = [];
    for await (const candidate of this.openingRoutes(
      input,
      snapshot,
      requestSwap,
      balances,
    ))
      ranked.push(candidate);
    ranked.sort((a, b) =>
      a.score === b.score ? 0 : a.score > b.score ? -1 : 1,
    );
    const [best, ...alternatives] = ranked
      .slice(0, 3)
      .map(({ opening }) => opening);
    if (!best) throw new MultiplyLiquidityError();
    return { ...best, alternatives };
  }

  private async *openingRoutes(
    input: MultiplyInput,
    snapshot: RentalSnapshot,
    requestSwap?: () => void,
    balances?: AccountBalances,
    execution?: { signal?: AbortSignal },
  ) {
    const { market, sdk } = this;
    const { amount, multiplier, side, owner } = input;
    assertOpeningInput(input, market);
    const ticks = activeTicks(snapshot.ticks, market, side);
    if (!ticks.length) return;

    const signal = execution?.signal;
    signal?.throwIfAborted();
    const deadline = openingDeadline(snapshot);
    const { account, tokenBalance, usdcBalance } =
      balances ??
      (await readPositionAccount(sdk, owner, market, snapshot.block.number));
    const cash = usdcBalance + amount;
    if (cash > MAX_AMOUNT || (cash === 0n && tokenBalance === 0n))
      throw new Error("Invalid Multiply amount");
    const pump = side === "pump";
    const swaps = new Map<bigint, Promise<Route>>();
    const swap = (amountIn: bigint) => {
      let route = swaps.get(amountIn);
      if (!route) {
        requestSwap?.();
        route = this.route(
          account,
          pump ? market.quoteToken : market.token,
          pump ? market.token : market.quoteToken,
          amountIn,
          deadline,
          undefined,
          signal,
        );
        swaps.set(amountIn, route);
      }
      return route;
    };
    const multiple = BigInt(multiplier);
    let purchase = 0n;
    let pumpRoute: Route | undefined;
    let budget: { quote: bigint; principal: bigint };
    const fillQuote = !pump && cash > 0n;
    if (pump) {
      // Existing TOKEN can back rentals even when the Position Account has no USD.
      const borrowingBase =
        cash || ceil(tokenBalance * Q128, bestRentalPrice(ticks));
      const flash = borrowingBase * (multiple - 1n);
      purchase = cash + flash;
      if (flash > snapshot.flash || purchase > MAX_AMOUNT) return;
      try {
        pumpRoute = await swap(purchase);
      } catch (error) {
        if (execution && missingSwapRoute(error)) return;
        throw error;
      }
      budget = { quote: tokenBalance + pumpRoute.minimum, principal: flash };
    } else {
      const quote = fillQuote ? cash * multiple : snapshot.flash;
      const principal = fillQuote ? MAX_AMOUNT : tokenBalance * multiple;
      if (
        quote > cash + snapshot.flash ||
        quote > MAX_AMOUNT ||
        principal > MAX_AMOUNT
      )
        return;
      budget = { quote, principal };
    }

    const candidates = await allocations(
      sdk,
      ticks,
      side,
      snapshot.block.number,
      budget,
      fillQuote,
    );
    const repaymentCosts = new Map<bigint, Promise<bigint>>();
    for (const candidate of candidates) {
      signal?.throwIfAborted();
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
          route = await swap(rented + tokenBalance);
          if (route.minimum < flash) continue;
          const debt =
            rented +
            sum(candidate, ({ fullYield: fee }) =>
              ceil(fee * deadlineSeconds, BigInt(MULTIPLY_DAYS * 86400)),
            );
          let buy = repaymentCosts.get(debt);
          if (!buy) {
            requestSwap?.();
            buy = this.quotePrice
              ? this.price(
                  account,
                  market.quoteToken,
                  market.token,
                  debt,
                  SwapTradeType.ExactOutput,
                  signal,
                ).then((quote) => BigInt(quote.maximumAmountIn!))
              : this.route(
                  account,
                  market.quoteToken,
                  market.token,
                  debt,
                  deadline,
                  SwapTradeType.ExactOutput,
                  signal,
                ).then(({ spendingLimit }) => spendingLimit);
            repaymentCosts.set(debt, buy);
          }
          const repayment = await buy;
          const available = cash + route.minimum;
          if (repayment > available) continue;
          score = BigInt(route.quote.estimatedAmountOut) - repayment;
        }
        if (!route) continue;
        const output = BigInt(route.quote.estimatedAmountOut);
        const size = pump
          ? (purchase * (output + tokenBalance)) / output
          : (output * rented) / (rented + tokenBalance);
        if (size === 0n || size > MAX_AMOUNT) continue;
        yield {
          score: score - max(1n, cash / 1_000n) * BigInt(candidate.length),
          opening: {
            input,
            allocations: candidate,
            route,
            usdcBalance,
            tokenBalance,
            flashAmount: flash,
            size,
            amount,
            fullYield,
            deadline,
            blockNumber: snapshot.block.number,
          },
        };
      } catch (error) {
        if (execution && !missingSwapRoute(error)) throw error;
        // Other allocations can have different funding or repayment requirements.
      }
    }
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
    const balances = await readPositionAccount(
      this.sdk,
      input.owner,
      this.market,
      snapshot.block.number,
    ).catch(() => undefined);
    if (!balances) return { pump: unavailable, dump: unavailable };
    const { usdcBalance, tokenBalance } = balances;
    const cash = usdcBalance + input.amount;
    if (cash > MAX_AMOUNT || (cash === 0n && tokenBalance === 0n))
      return { pump: unavailable, dump: unavailable };

    const compute = async (side: MultiplySide) => {
      const cap = BigInt(
        multiplierBound(snapshot, ticksBySide[side], side, cash, tokenBalance),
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
            balances,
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
    if (options.prefunded && opening.amount > 0n)
      throw new Error("Position Account funding is insufficient");
    return (await this.tryOpening(opening, false)).plan;
  }

  async previewOpen(
    input: Omit<MultiplyInput, "market">,
    discovery: Discovery,
  ) {
    return this.openingPreview(
      await this.findOpening(
        input,
        await this.discoverRentals(discovery),
        true,
      ),
      true,
    );
  }

  async openPlay(
    input: Omit<MultiplyInput, "market">,
    snapshot: RentalSnapshot,
    signal?: AbortSignal,
  ): Promise<MultiplyPlay> {
    const { plan, rentals } = await this.findOpening(
      input,
      snapshot,
      true,
      signal,
    );
    const { position, remainingUSD, remainingToken } = plan.simulation;
    return {
      market: this.market,
      startedAt: Date.now(),
      account: plan.state.account,
      side: input.side,
      position,
      maturity: rentals[0].maturity,
      rentals,
      remainingUSD,
      remainingToken,
    };
  }

  /** Value the simulated opening's actual fills using a fresh AMM quote and accrued Yield. */
  async markPlay(play: MultiplyPlay, signal?: AbortSignal) {
    const { market } = this;
    if (
      play.market.chainId !== market.chainId ||
      play.market.key !== market.key
    )
      throw new Error("Play belongs to a different market");
    const now = BigInt(Math.floor(Date.now() / 1000));
    const active = play.rentals.filter((rental) => rental.maturity > now);
    const debt = sum(
      active,
      (rental) => rental.assetAmount + accruedMultiplyYield(rental, now),
    );
    let returned = play.remainingUSD;
    let remainingToken = play.remainingToken;
    if (active.length && play.side === "pump") {
      const sale =
        remainingToken + sum(active, (rental) => rental.quotePrincipal);
      const quote = await this.price(
        play.account,
        market.token,
        market.quoteToken,
        sale,
        undefined,
        signal,
      );
      returned += BigInt(quote.estimatedAmountOut) - debt;
      remainingToken = 0n;
    } else if (active.length) {
      const purchase = max(0n, debt - remainingToken);
      returned += sum(active, (rental) => rental.quotePrincipal);
      if (purchase > 0n) {
        const quote = await this.price(
          play.account,
          market.quoteToken,
          market.token,
          purchase,
          SwapTradeType.ExactOutput,
          signal,
        );
        returned -= BigInt(quote.amountIn);
      }
      remainingToken = max(0n, remainingToken - debt);
    }
    returned = max(0n, returned);
    return {
      returned,
      remainingToken,
      pnl: returned - play.position.amount,
      settled: active.length === 0,
    };
  }

  async previewMultiply(opening: MultiplyOpeningRoute, includeClose = true) {
    return this.openingPreview(
      await this.tryOpening(opening, true),
      includeClose,
    );
  }

  private async openingPreview(
    {
      plan,
      stateOverrides,
      rentals,
    }: Awaited<ReturnType<MultiplyClient["simulateOpening"]>>,
    includeClose: boolean,
  ) {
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
    openingState?: ReturnType<typeof readMultiply>,
  ) {
    const { sdk, market } = this;
    const {
      input,
      deadline,
      allocations: uses,
      route,
      flashAmount,
      amount: funding,
    } = opening;
    const [address, state] = await Promise.all([
      this.verifiedDeployment(),
      openingState ??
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
      // The deployed executor requires a positive amount covering all USD available before the swap.
      amount: max(1n, state.usdcBalance + funding),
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
    const [allowance, nextId] = await Promise.all([
      funding > 0n
        ? sdk.publicClient.readContract({
            address: market.quoteToken,
            abi: erc20Abi,
            functionName: "allowance",
            args: [input.owner, state.account],
            blockNumber: state.block.number,
          })
        : 0n,
      sdk.publicClient.readContract({
        address: sdk.address,
        abi: protocolAbi,
        functionName: "nextPositionId",
        blockNumber: state.block.number,
      }),
    ]);
    if (funding > 0n) {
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
    const lockedQuote = sum(rentals, (item) => item.quotePrincipal);
    const exposure = pump
      ? simulation.remainingToken + lockedQuote
      : max(0n, principal - simulation.remainingToken);
    // Remove the rental cash flows from the simulated balances to recover the swap fill.
    const traded = pump
      ? exposure - state.tokenBalance
      : exposure + state.tokenBalance;
    const cash = state.usdcBalance + funding;
    const swapUSD = pump
      ? cash + principal - simulation.remainingUSD
      : simulation.remainingUSD + lockedQuote - cash;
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
      protectReturn
        ? verifyMultiplyDeployment(sdk, market)
        : this.verifiedDeployment(),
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
    return {
      ...strategy,
      kind: "close",
      protectedReturn: protectReturn,
      simulation,
      pnl: simulation.returnAmount - state.position.amount,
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
