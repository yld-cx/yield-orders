import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  multicall3Abi,
  parseEventLogs,
  type Address,
  type Block,
  type Hex,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import {
  MAX_DISCOVERY_LEVELS,
  MIN_TICK,
  MAX_TICK,
  Q128,
  MAX_AMOUNT,
} from "../constants.ts";
import {
  CLASSIC_ROUTING,
  DEFAULT_SWAP_SLIPPAGE,
  maximumSwapInput,
  minimumSwapOutput,
  SwapError,
  SwapTradeType,
  type SwapInput,
  type SwapPriceResult,
  type SwapQuoteResult,
} from "../uniswap/types.ts";
import { swapNetwork, permit2Abi, ROUTE_VERSION } from "../uniswap/config.ts";
import {
  assertSafeExecution,
  assertSafeExecutionResult,
  safeAbi,
  type SafeCall,
} from "../safe/core.ts";
import { verifyPositionSafeDeployment } from "../safe/multiply.ts";
import { protocolAbi } from "./abi.ts";
import { actionData, type EthereumClient } from "./client.ts";
import { accruedRepayYield, candidateLevels, pairIdFor } from "./math.ts";
import {
  authorizeMultiply,
  authorizePositionSafe,
  canRecoverMultiply,
  confirmMultiplyBalance,
  deployPositionAccount,
  emptyMultiplyPosition,
  findMultiplyFundingSlot,
  hasMultiplyMetadata,
  MULTIPLY_DAYS,
  MULTIPLY_MAX_RENTALS,
  multiplyAbi,
  multiplyApproval,
  multiplyCall,
  multiplyKind,
  multiplyNetwork,
  multiplySide,
  MultiplySimulationRevertedError,
  readMultiply,
  readPositionAccount,
  setMultiplyPosition,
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
import type { Tick, UsePosition } from "../types/index.ts";

export * from "./multiply-account.ts";

const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const sum = <T>(items: readonly T[], value: (item: T) => bigint) =>
  items.reduce((total, item) => total + value(item), 0n);
const deadlineSeconds = 120n;
const bps = 10_000n;
const closeSlippage = 100n;
const discoveryPriceOverlap = 0.1;
const logPricePerTick = Math.log1p(0.0001);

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
  rental: Pick<
    UsePosition,
    | "assetAmount"
    | "originalAssetAmount"
    | "openedAt"
    | "maturity"
    | "fullTermYieldAsset"
  >,
  timestamp: bigint,
) {
  return accruedRepayYield(rental, rental.assetAmount, timestamp);
}

function rentalTokens(market: MultiplyMarket, side: MultiplySide) {
  const { quoteToken: usdc, token } = market;
  return side === multiplySide.pump ? [usdc, token] : [token, usdc];
}

function rentalDiscovery(
  market: MultiplyMarket,
  side: MultiplySide,
  { baseTick, stepTicks }: Discovery,
) {
  const [alignedTick] = candidateLevels(baseTick, stepTicks, 0);
  const [asset, quote] = rentalTokens(market, side);
  const direction = BigInt(asset) < BigInt(quote) ? 0 : 1;
  const sign = direction === 0 ? 1 : -1;
  const priceChange =
    side === multiplySide.pump ? discoveryPriceOverlap : -discoveryPriceOverlap;
  const overlap = Math.round(
    Math.abs(Math.log1p(priceChange)) / (stepTicks * logPricePerTick),
  );
  // Both strategies search toward increasing rental price ticks (collateral per rented unit).
  const first = Math.max(
    Math.ceil(MIN_TICK / stepTicks) * stepTicks,
    sign * alignedTick - overlap * stepTicks,
  );
  const count = Math.min(
    MAX_DISCOVERY_LEVELS,
    Math.floor((MAX_TICK - first) / stepTicks) + 1,
  );
  const canonicalTicks = Array.from(
    { length: count },
    (_, index) => sign * (first + index * stepTicks),
  );
  return { direction, canonicalTicks } as const;
}

function activeTicks(
  ticks: readonly Tick[],
  market: MultiplyMarket,
  side: MultiplySide,
) {
  const [asset, quote] = rentalTokens(market, side);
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

export function multiplyCapacity(
  market: MultiplyMarket,
  snapshot: RentalSnapshot,
  side: MultiplySide,
  amount: bigint,
  balances?: Pick<AccountBalances, "usdcBalance" | "tokenBalance">,
  /** Indicative swap output per input in raw units, in Q128, for the selected side. */
  swapPriceX128?: bigint,
) {
  const ticks = activeTicks(snapshot.ticks, market, side);
  const cash = amount + (balances?.usdcBalance ?? 0n);
  const tokenBalance = balances?.tokenBalance ?? 0n;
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
  if (side === multiplySide.pump) {
    const base = cash || ceil(tokenBalance * Q128, bestPrice);
    const principal = min(min(snapshot.flash, liquidity), MAX_AMOUNT - cash);
    bound =
      swapPriceX128 === undefined
        ? 1n + principal / base
        : estimatePumpMultiplier(
            ticks,
            principal,
            base,
            cash,
            tokenBalance,
            minimumSwapOutput(swapPriceX128, DEFAULT_SWAP_SLIPPAGE),
          );
  } else if (cash > 0n) {
    const locked = rentalCapacity(ticks, (tick) =>
      ceil(tick.state.availableSupply * tick.state.priceX128, Q128),
    );
    bound = min(min(MAX_AMOUNT, cash + snapshot.flash), locked) / cash;
  } else {
    const affordable = (min(snapshot.flash, MAX_AMOUNT) * Q128) / bestPrice;
    bound = min(min(affordable, liquidity), MAX_AMOUNT) / tokenBalance;
  }
  if (side === multiplySide.dump && swapPriceX128 !== undefined)
    bound = min(
      bound,
      estimateDumpMultiplier(
        ticks,
        snapshot.flash,
        cash,
        tokenBalance,
        swapPriceX128,
      ),
    );
  return Number(min(bound, BigInt(Number.MAX_SAFE_INTEGER)));
}

function rentalCapacity(ticks: readonly Tick[], units: (tick: Tick) => bigint) {
  return [...ticks]
    .map(units)
    .sort((a, b) => (a === b ? 0 : a > b ? -1 : 1))
    .slice(0, MULTIPLY_MAX_RENTALS)
    .reduce((total, amount) => total + amount, 0n);
}

function priceOrderedTicks(ticks: readonly Tick[]) {
  return [...ticks].sort((a, b) => {
    if (a.state.priceX128 !== b.state.priceX128)
      return a.state.priceX128 < b.state.priceX128 ? -1 : 1;
    return a.state.availableSupply > b.state.availableSupply ? -1 : 1;
  });
}

function estimateDumpMultiplier(
  ticks: readonly Tick[],
  flash: bigint,
  cash: bigint,
  tokenBalance: bigint,
  swapPriceX128: bigint,
) {
  const salePrice = minimumSwapOutput(swapPriceX128, DEFAULT_SWAP_SLIPPAGE);
  const repurchasePrice = maximumSwapInput(
    swapPriceX128,
    DEFAULT_SWAP_SLIPPAGE,
  );
  const collateralLimit = min(cash + flash, MAX_AMOUNT) * Q128;
  const initialProceeds = cash * Q128 + tokenBalance * salePrice;
  const ordered = priceOrderedTicks(ticks);
  const units = ({ state }: Tick) =>
    state.availableSupply * (cash > 0n ? state.priceX128 : Q128);
  const byLiquidity = [...ordered].sort((a, b) =>
    units(a) > units(b) ? -1 : 1,
  );
  const orders = [ordered, byLiquidity, ...ordered.map((tick) => [tick])];
  let maxMultiple = 0n;

  for (const order of orders) {
    let locked = 0n;
    let sold = 0n;
    for (const { state } of order.slice(0, MULTIPLY_MAX_RENTALS)) {
      const { priceX128, availableSupply } = state;
      const supply = min(
        availableSupply,
        (collateralLimit - locked) / priceX128,
      );
      const proceeds = initialProceeds + sold * salePrice;
      const flashShortfall = priceX128 - salePrice;
      const roundTripSpread = repurchasePrice - salePrice;
      const repayable =
        roundTripSpread > 0n
          ? max(0n, initialProceeds / roundTripSpread - sold)
          : supply;
      const affordable =
        flashShortfall > 0n
          ? max(0n, proceeds - locked) / flashShortfall
          : supply;
      const principal = min(supply, min(repayable, affordable));
      const routed = sold + principal;
      const collateral = locked + principal * priceX128;
      // Rental value at the tick can exceed what selling the borrowed token returns.
      if (
        collateral <= initialProceeds + routed * salePrice &&
        routed * roundTripSpread <= initialProceeds
      ) {
        const multiple =
          cash > 0n ? collateral / (cash * Q128) : routed / tokenBalance;
        maxMultiple = max(maxMultiple, multiple);
      }

      sold += supply;
      locked += supply * priceX128;
      if (locked === collateralLimit) break;
    }
  }
  return maxMultiple;
}

function estimatePumpMultiplier(
  ticks: readonly Tick[],
  principalLimit: bigint,
  base: bigint,
  cash: bigint,
  tokenBalance: bigint,
  swapPriceX128: bigint,
) {
  const ordered = priceOrderedTicks(ticks);
  const byLiquidity = [...ordered].sort((a, b) =>
    a.state.availableSupply > b.state.availableSupply ? -1 : 1,
  );
  // Match the opening router's orderings, including a single tick that fills the request.
  const orders = [
    ordered,
    byLiquidity,
    [...ordered].reverse(),
    ...ordered.map((tick) => [tick]),
  ];
  let maxMultiple = 1n;
  for (const order of orders) {
    let borrowed = 0n;
    let headroom = tokenBalance * Q128 + cash * swapPriceX128;
    for (const { state } of order.slice(0, MULTIPLY_MAX_RENTALS)) {
      const supply = min(state.availableSupply, principalLimit - borrowed);
      // Each additional USDC rented also buys WETH, offsetting part of its collateral cost.
      const spread = state.priceX128 - swapPriceX128;
      const affordable =
        spread > 0n ? min(supply, max(0n, headroom) / spread) : supply;
      const candidate = (borrowed + affordable) / base;
      const extra = candidate * base - borrowed;
      if (extra > 0n && extra * spread <= headroom)
        maxMultiple = max(maxMultiple, 1n + candidate);
      borrowed += supply;
      headroom -= supply * spread;
      if (borrowed === principalLimit) break;
    }
  }
  return maxMultiple;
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
  const ordered = priceOrderedTicks(ticks);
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
    side === multiplySide.pump ? [...orders, [...ordered].reverse()] : orders;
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
type PositionSafePlan = {
  state: MultiplyState;
  preparation: readonly SafeCall[];
  deadline: bigint;
  contractOwner: boolean;
} & ReturnType<typeof authorizePositionSafe>;
export type MultiplyRecovery = PositionSafePlan & {
  kind: "recover";
  minimumReturn: bigint;
  directToken: bigint;
  simulation: Awaited<ReturnType<MultiplyClient["simulatePositionSafe"]>>;
};
export type MultiplyPlan = MultiplyOpen | MultiplyClose | MultiplyRecovery;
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

function assertMultiplyDeadline(deadline: bigint) {
  if (BigInt(Math.floor(Date.now() / 1000)) >= deadline)
    throw new Error("Quote expired. Review a fresh quote.");
}

function needsMultiplyManagement(state: MultiplyState) {
  return state.rentals.length > 0 || hasMultiplyMetadata(state.position);
}

function assertSamePositionAccount(
  snapshot: MultiplyState,
  latest: MultiplyState,
) {
  if (
    latest.nonce !== snapshot.nonce ||
    latest.usdcBalance !== snapshot.usdcBalance ||
    latest.tokenBalance !== snapshot.tokenBalance ||
    latest.deployed !== snapshot.deployed ||
    latest.position.amount !== snapshot.position.amount ||
    latest.position.size !== snapshot.position.size ||
    latest.position.nonce !== snapshot.position.nonce
  )
    throw new Error("Position Account changed. Review a fresh quote.");
}

function recoveryTransfer(token: Address, owner: Address, amount: bigint) {
  return multiplyCall(
    token,
    encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [owner, amount],
    }),
  );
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

  private verifiedDeployment(blockNumber: bigint) {
    if (!this.deployment || this.deployment.expires <= Date.now()) {
      const address = verifyMultiplyDeployment(
        this.sdk,
        this.market,
        blockNumber,
      ).catch((error) => {
        if (this.deployment?.address === address) this.deployment = undefined;
        throw error;
      });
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
      options.snapshot ??
        (await this.discoverRentals(discovery, input.side, options.signal)),
      false,
      options.signal,
    );
    return plan;
  }

  /** Quote either financial settlement or owner-authorized recovery. */
  async prepareClose(
    owner: Address,
    options: { directToken?: boolean; recoveryOnly?: boolean } = {},
  ) {
    const state = await this.readMultiply(owner);
    return state.rentals.length && !options.recoveryOnly
      ? this.quoteClose(owner, { state })
      : this.prepareRecovery(state, options.directToken ?? false);
  }

  /** Verify that the signed Safe transaction opened the planned rentals. */
  confirmOpen(plan: MultiplyOpen, receipt: TransactionReceipt) {
    const { state, opening, authorization, simulation } = plan;
    assertSafeExecution(receipt, state.account, authorization.safeTxHash);
    const rentals = parseEventLogs({
      abi: protocolAbi,
      eventName: "UseOpened",
      logs: receipt.logs.filter(({ address }) =>
        isAddressEqual(address, this.sdk.address),
      ),
    })
      .map(({ args }) => args)
      .filter(({ user }) => isAddressEqual(user, state.account));
    if (
      rentals.length !== opening.allocations.length ||
      opening.allocations.some(
        ({ tick, principal }) =>
          !rentals.some(
            ({ tickId, assetAmount }) =>
              tickId === tick.id && assetAmount === principal,
          ),
      )
    )
      throw new Error("Opening rentals were not confirmed");
    return simulation.position;
  }

  private async positionSafePlan(
    state: MultiplyState,
    calls: readonly SafeCall[],
  ): Promise<PositionSafePlan> {
    const code = await this.sdk.publicClient.getCode({
      address: state.owner,
      blockNumber: state.block.number,
    });
    return {
      state,
      contractOwner: !!code && code !== "0x",
      preparation: state.deployed
        ? []
        : [deployPositionAccount(state.owner, this.market)],
      ...authorizePositionSafe(state, calls),
      deadline:
        max(state.block.timestamp, BigInt(Math.floor(Date.now() / 1000))) +
        deadlineSeconds,
    };
  }

  private positionSafeSubmission(
    plan: PositionSafePlan,
    revalidate: () => Promise<unknown>,
  ) {
    const { preparation, approvedCalls, deadline, contractOwner } = plan;
    assertMultiplyDeadline(deadline);
    return {
      requiresBatch: preparation.length > 0 || contractOwner,
      revalidate: async () => {
        assertMultiplyDeadline(deadline);
        await revalidate();
      },
      calls: async (wallet: WalletClient | undefined, atomic = false) => {
        assertMultiplyDeadline(deadline);
        if (!contractOwner && !atomic && !wallet)
          throw new Error("Position Account owner wallet required");
        return [
          ...preparation,
          ...(contractOwner || atomic
            ? approvedCalls
            : [await plan.sign(wallet!)]),
        ];
      },
    };
  }

  private async prepareRecovery(
    state: MultiplyState,
    directToken: boolean,
  ): Promise<MultiplyRecovery> {
    if (!canRecoverMultiply(state))
      throw new Error("No Multiply assets or metadata to recover");
    const { sdk, market } = this;
    const { account, owner, block, tokenBalance, usdcBalance } = state;
    const address = multiplyNetwork(market.chainId).multiply
      ? await this.verifiedDeployment(block.number)
      : undefined;
    if (!address)
      await verifyPositionSafeDeployment(
        sdk.publicClient,
        market.chainId,
        block.number,
      );
    const deadline =
      max(block.timestamp, BigInt(Math.floor(Date.now() / 1000))) +
      deadlineSeconds;
    let route: Route | undefined;
    if (tokenBalance > 0n && !directToken) {
      // Some markets or router routes do not support paying the owner directly.
      route = await this.route(
        account,
        market.token,
        market.quoteToken,
        tokenBalance,
        deadline,
        undefined,
        undefined,
        owner,
      ).catch(() => undefined);
    }
    const build = async (swap?: Route) => {
      const calls: SafeCall[] = [];
      if (address)
        calls.push(
          confirmMultiplyBalance(address, market.quoteToken, usdcBalance),
          confirmMultiplyBalance(address, market.token, tokenBalance),
        );
      if (usdcBalance > 0n)
        calls.push(recoveryTransfer(market.quoteToken, owner, usdcBalance));
      if (swap) calls.push(...swapBatch(swap));
      else if (tokenBalance > 0n)
        calls.push(recoveryTransfer(market.token, owner, tokenBalance));
      if (address)
        calls.push(
          confirmMultiplyBalance(address, market.quoteToken, 0n),
          confirmMultiplyBalance(address, market.token, 0n),
          setMultiplyPosition(address, emptyMultiplyPosition),
        );
      return {
        ...(await this.positionSafePlan(state, calls)),
        kind: "recover",
        deadline,
        minimumReturn: usdcBalance + (swap?.minimum ?? 0n),
        directToken: swap ? 0n : tokenBalance,
      } as const;
    };
    let plan = await build(route);
    try {
      return { ...plan, simulation: await this.simulateRecovery(plan) };
    } catch (error) {
      if (!route || !(error instanceof MultiplySimulationRevertedError))
        throw error;
      plan = await build();
      return { ...plan, simulation: await this.simulateRecovery(plan) };
    }
  }

  private async simulatePositionSafe({
    state,
    preparation,
    execution,
    contractOwner,
    approvedCalls,
  }: PositionSafePlan) {
    const { owner, account, market, block } = state;
    const balance = (token: Address, holder: Address) =>
      multiplyCall(
        token,
        encodeFunctionData({
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [holder],
        }),
      );
    const ownerUSD = balance(market.quoteToken, owner);
    const ownerToken = balance(market.token, owner);
    const calls = [
      ...preparation,
      ...(contractOwner ? approvedCalls : [execution]),
    ];
    const { results } = await this.sdk.publicClient.simulateCalls({
      account: owner,
      blockNumber: block.number,
      validation: false,
      calls: [
        ownerUSD,
        ownerToken,
        ...calls,
        ownerUSD,
        ownerToken,
        balance(market.quoteToken, account),
        balance(market.token, account),
      ],
    });
    const data = results.map((result) => {
      if (result.status === "failure")
        throw new MultiplySimulationRevertedError(result.error);
      return result.data;
    });
    const result = data[calls.length + 1];
    assertSafeExecutionResult(
      contractOwner
        ? decodeFunctionResult({
            abi: multicall3Abi,
            functionName: "aggregate3",
            data: result,
          })[0]?.returnData
        : result,
    );
    const readBalance = (data: Hex) =>
      decodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", data });
    const [beforeUSD, beforeToken] = data.slice(0, 2).map(readBalance);
    const [afterUSD, afterToken, remainingUSD, remainingToken] = data
      .slice(calls.length + 2)
      .map(readBalance);
    return {
      returnAmount: afterUSD - beforeUSD,
      returnedToken: afterToken - beforeToken,
      remainingUSD,
      remainingToken,
      gas: results
        .slice(2, 2 + calls.length)
        .reduce((total, result) => total + result.gasUsed, 0n),
    };
  }

  private async simulateRecovery(plan: Omit<MultiplyRecovery, "simulation">) {
    const result = await this.simulatePositionSafe(plan);
    if (
      result.returnAmount < plan.minimumReturn ||
      result.returnedToken < plan.directToken ||
      result.remainingUSD !== 0n ||
      result.remainingToken !== 0n
    )
      throw new MultiplySimulationRevertedError(
        new Error("Unexpected Multiply recovery proceeds"),
      );
    return result;
  }

  /** Build a wallet batch using the caller's onchain Safe hash approval. */
  async prepareAtomicSubmission(plan: MultiplyPlan) {
    const submission = await this.prepareSubmission(plan);
    await submission.revalidate();
    return submission.calls(undefined, true);
  }

  /** Simulate the prepared batch again at the latest block before submission. */
  async simulate(plan: MultiplyPlan) {
    assertMultiplyDeadline(
      plan.kind === "recover" ? plan.deadline : plan.order.deadline,
    );
    const { state: snapshot } = plan;
    if (
      snapshot.market.key !== this.market.key ||
      snapshot.market.chainId !== this.market.chainId
    )
      throw new Error("Multiply plan belongs to a different market");
    const latest = await this.readMultiply(snapshot.owner);
    assertSamePositionAccount(snapshot, latest);
    if (plan.kind === "recover") {
      if (latest.rentals.length)
        throw new Error("Position Account has outstanding rentals");
      return this.simulateRecovery({ ...plan, state: latest });
    }
    if (plan.kind === "open" && needsMultiplyManagement(latest))
      throw new Error("Close the existing position before opening another");
    return this.simulateStrategy(plan, latest);
  }

  /** Prepare wallet calls for the same strategy that was simulated. */
  async prepareSubmission(plan: MultiplyPlan) {
    const { state, preparation } = plan;
    if (
      state.market.key !== this.market.key ||
      state.market.chainId !== this.market.chainId
    )
      throw new Error("Multiply plan belongs to a different market");
    if (plan.kind === "recover")
      return this.positionSafeSubmission(plan, () => this.simulate(plan));
    if (plan.kind === "close" && !plan.protectedReturn)
      throw new Error(
        "Prepare a Close with a minimum return before submitting",
      );
    assertMultiplyDeadline(plan.order.deadline);
    const { authorization } = plan;
    const { publicClient } = this.sdk;
    const code = await publicClient.getCode({ address: state.owner });
    const contractOwner = !!code && code !== "0x";
    return {
      requiresBatch: preparation.length > 0 || contractOwner,
      revalidate: () => this.simulate(plan).then(() => undefined),
      calls: async (wallet: WalletClient | undefined, atomic: boolean) => {
        assertMultiplyDeadline(plan.order.deadline);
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
        if (!wallet) throw new Error("Position Account owner wallet required");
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
    } else if (simulation.ownerDelta !== -strategy.order.funding) {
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
      args: [multiplyNetwork(this.market.chainId).morpho],
      blockNumber,
    });
  }

  private simulationFundingSlot(
    blockNumber: bigint,
    referenceBalance?: bigint,
  ) {
    this.fundingSlot ??= findMultiplyFundingSlot(
      this.sdk,
      this.market,
      blockNumber,
      referenceBalance,
    ).catch((error) => {
      this.fundingSlot = undefined;
      throw error;
    });
    return this.fundingSlot;
  }

  private async route(
    account: Address,
    tokenIn: Address,
    tokenOut: Address,
    amount: bigint,
    deadline: bigint,
    tradeType?: SwapInput["tradeType"],
    signal?: AbortSignal,
    recipient?: Address,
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
      ...(recipient ? { recipient } : {}),
    } as const;
    const quote = await this.quoteSwap(input, signal);
    const { transaction } = quote;
    const network = swapNetwork(input.chainId);
    if (
      !network ||
      quote.chainId !== input.chainId ||
      quote.routing !== CLASSIC_ROUTING ||
      quote.routeVersion !== ROUTE_VERSION ||
      !(quote.expiresAt > Date.now()) ||
      !isAddressEqual(quote.swapper, account) ||
      !isAddressEqual(quote.tokenIn, tokenIn) ||
      !isAddressEqual(quote.tokenOut, tokenOut) ||
      transaction.chainId !== input.chainId ||
      transaction.value !== "0" ||
      !isAddressEqual(transaction.to, network.router)
    )
      throw new Error("Swap changed or expired. Request a fresh quote.");

    const estimatedInput = BigInt(quote.amountIn);
    const estimatedOutput = BigInt(quote.estimatedAmountOut);
    const minimum = BigInt(quote.minimumAmountOut);
    const spendingLimit = BigInt(quote.maximumAmountIn ?? quote.amountIn);
    if (
      estimatedInput <= 0n ||
      spendingLimit >= 2n ** 160n ||
      minimum <= 0n ||
      minimum > estimatedOutput ||
      (tradeType
        ? quote.maximumAmountIn === undefined ||
          estimatedOutput !== amount ||
          minimum !== amount ||
          spendingLimit < estimatedInput ||
          spendingLimit > maximumSwapInput(estimatedInput, input.slippage)
        : quote.maximumAmountIn !== undefined ||
          estimatedInput !== amount ||
          minimum < minimumSwapOutput(estimatedOutput, input.slippage))
    )
      throw new Error("Swap quote amounts or slippage changed");

    return { input, quote, minimum, spendingLimit };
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

  async discoverRentals(
    discovery: Discovery,
    side: MultiplySide,
    signal?: AbortSignal,
  ): Promise<RentalSnapshot> {
    const { sdk, market } = this;
    signal?.throwIfAborted();
    const window = rentalDiscovery(market, side, discovery);
    const block = await sdk.publicClient.getBlock();
    signal?.throwIfAborted();
    const [result, flash] = await Promise.all([
      sdk.discover(
        pairIdFor(
          market.token,
          market.quoteToken,
          discovery.stepTicks,
          MULTIPLY_DAYS,
        ),
        {
          ...window,
          blockNumber: block.number,
          signal,
        },
      ),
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
      multiplyCapacity(market, snapshot, input.side, input.amount, balances) <
      input.multiplier
    )
      throw new MultiplyLiquidityError();
    let openingState: ReturnType<typeof readMultiply> | undefined;
    let lastRevert: MultiplySimulationRevertedError | undefined;
    for await (const { opening } of this.openingRoutes(
      { ...input, market },
      snapshot,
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
        return await this.simulateOpening(opening, preview, {
          state: openingState,
          flash: snapshot.flash,
        });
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
  ): Promise<MultiplyOpeningRoute> {
    const ranked = [];
    for await (const candidate of this.openingRoutes(input, snapshot))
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
    const pump = side === multiplySide.pump;
    const swaps = new Map<bigint, Promise<Route>>();
    const swap = (amountIn: bigint) => {
      let route = swaps.get(amountIn);
      if (!route) {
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
        await this.discoverRentals(discovery, input.side),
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
    if (active.length && play.side === multiplySide.pump) {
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
          state.nonce + 1n,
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
    snapshot?: { state: ReturnType<typeof readMultiply>; flash: bigint },
  ) {
    const { sdk, market } = this;
    const {
      input,
      deadline,
      allocations: uses,
      route,
      flashAmount,
      amount: funding,
      blockNumber,
    } = opening;
    // Verify Safe bytecode at the block already used for liquidity discovery.
    const deployment = this.verifiedDeployment(blockNumber);
    const [address, state, allowance, nextId, fundingSlot] = await Promise.all([
      deployment,
      snapshot?.state ?? readMultiply(sdk, input.owner, market, blockNumber),
      funding > 0n
        ? deployment.then((spender) =>
            sdk.publicClient.readContract({
              address: market.quoteToken,
              abi: erc20Abi,
              functionName: "allowance",
              args: [input.owner, spender],
              blockNumber,
            }),
          )
        : 0n,
      sdk.publicClient.readContract({
        address: sdk.address,
        abi: protocolAbi,
        functionName: "nextPositionId",
        blockNumber,
      }),
      preview && funding > 0n
        ? this.simulationFundingSlot(blockNumber, snapshot?.flash)
        : undefined,
    ]);
    if (
      needsMultiplyManagement(state) ||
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
      rentalCount: uses.length,
    };
    const pump = input.side === multiplySide.pump;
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
    if (funding > 0n && allowance !== funding) {
      if (allowance > 0n)
        preparation.push(multiplyApproval(market.quoteToken, address, 0n));
      preparation.push(multiplyApproval(market.quoteToken, address, funding));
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
    const stateOverrides =
      fundingSlot === undefined
        ? undefined
        : simulateMultiplyFunding(state, fundingSlot, funding);
    const simulationOptions = { stateOverrides, readAfter };
    const expectedPosition = {
      amount: max(1n, state.usdcBalance + funding),
      size: opening.size,
      nonce: state.nonce + 1n,
    };
    const strategyWithPosition = (position: MultiplyPosition) =>
      multiplyStrategy(
        address,
        state,
        order,
        [...calls, setMultiplyPosition(address, position)],
        preparation,
      );
    let strategy = strategyWithPosition(expectedPosition);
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
        state.nonce + 1n,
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
    const amount = cash + (state.tokenBalance * swapUSD) / traded;
    if (
      size === 0n ||
      size > MAX_AMOUNT ||
      amount === 0n ||
      amount > MAX_AMOUNT
    )
      throw new Error("Cannot value Multiply exposure");
    if (size !== expectedPosition.size || amount !== expectedPosition.amount) {
      const original = simulation;
      strategy = strategyWithPosition({ ...expectedPosition, amount, size });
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
    if (
      simulation.position.amount !== amount ||
      simulation.position.size !== size ||
      simulation.position.nonce !== expectedPosition.nonce
    )
      throw new Error("Unexpected Multiply metadata");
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
    const state = suppliedState ?? (await this.readMultiply(owner));
    if (
      !state.deployed ||
      !isAddressEqual(state.owner, owner) ||
      state.market.key !== market.key ||
      state.market.chainId !== market.chainId
    )
      throw new Error("Close unavailable");
    if (!state.valid || state.position.nonce !== state.nonce)
      throw new Error("No Multiply position");
    const address = protectReturn
      ? await verifyMultiplyDeployment(sdk, market, state.block.number)
      : await this.verifiedDeployment(state.block.number);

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
    const pump = state.side === multiplySide.pump;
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
        ).catch((cause) => {
          throw new Error("Close unavailable", { cause });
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
        amount: rental.assetAmount,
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
        ).catch((cause) => {
          throw new Error("Close unavailable", { cause });
        });
        calls.push(...swapBatch(route));
      }
    }
    if (
      order.flashAmount > 0n &&
      order.flashAmount > (await this.flashCapacity(state.block.number))
    )
      throw new Error("Close unavailable");

    calls.push(setMultiplyPosition(address, emptyMultiplyPosition));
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
    state ??= await this.readMultiply(owner);
    return state.rentals.length
      ? this.quoteClose(owner, { protectReturn: false, state })
      : this.prepareRecovery(state, false);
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

export function multiplyRecoveryProceeds(
  receipt: TransactionReceipt,
  plan: Pick<MultiplyRecovery, "state" | "minimumReturn" | "directToken">,
) {
  const { account, owner, market } = plan.state;
  assertSafeExecution(receipt, account);
  const received = (token: Address) =>
    sum(
      parseEventLogs({
        abi: erc20Abi,
        eventName: "Transfer",
        logs: receipt.logs.filter(({ address }) =>
          isAddressEqual(address, token),
        ),
      }),
      ({ args }) => (isAddressEqual(args.to, owner) ? args.value : 0n),
    );
  const returned = received(market.quoteToken);
  const returnedToken = received(market.token);
  if (returned < plan.minimumReturn || returnedToken < plan.directToken)
    throw new Error("Multiply recovery proceeds were not confirmed");
  return { returned, returnedToken };
}
