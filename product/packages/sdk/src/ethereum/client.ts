import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  type TransactionReceipt,
  type ContractFunctionReturnType,
  maxUint256,
} from "viem";
import { waitForCallsStatus, waitForTransactionReceipt } from "viem/actions";
import type {
  EconomicAction,
  EvmNetwork,
  ProviderPosition,
  Tick,
  TickIdentity,
  TickState,
  TransactionResult,
  UsePosition,
} from "../types/index.ts";
import {
  DISCOVERY_DEFAULTS,
  MAX_LENS_LEVELS,
  MIN_TICK,
  MAX_TICK,
  DEFAULT_DURATION,
  FLASH_FEE_DIVISOR,
  MAX_AMOUNT,
  TICK_SPACING,
  MAX_DISCOVERY_LEVELS,
  PORTFOLIO_DEFAULTS,
  MAX_PORTFOLIO_PAGE_SIZE,
  TOKEN_METADATA_LIMITS,
  SHORT_ADDRESS,
  RECEIPT_TIMEOUT_MS,
  TRANSACTION_CONFIRMATIONS,
} from "../constants.ts";
import { canonicalPair } from "../registry/addresses.ts";
import { lensAbi, protocolAbi } from "./abi.ts";
import { DATA_SUFFIX, deploymentFor, getNetwork } from "./networks.ts";
import {
  accruedRepayYield,
  candidateLevels,
  linkedCounterpart,
  pairIdFor,
  tickIdFor,
} from "./math.ts";
import { contractRevert, protocolErrorName } from "./errors.ts";
import { type WalletCall, type BatchSender } from "./operations.ts";
type Return<N extends "withdraw" | "collect" | "repay" | "swap"> =
  ContractFunctionReturnType<typeof protocolAbi, "nonpayable", N>;
export interface InputRequirement {
  token: Address;
  amount: bigint;
  allowanceAmount: bigint;
}
/** Economic calls only. Preview getters are appended separately. */
export interface TransactionPlan {
  readonly calls: readonly Hex[];
}
export class PreviewChangedError extends Error {
  constructor(readonly preview: Preview) {
    super(
      "Execution plan changed. The preview has been refreshed. Confirm to submit the updated operation.",
    );
  }
}
export class TransactionTerminalError extends Error {}
export class AtomicUnavailableError extends Error {}
export interface Preview {
  action: EconomicAction;
  plan: TransactionPlan;
  account: Address;
  chainId: number;
  blockNumber: bigint;
  timestamp: bigint;
  tick?: TickState;
  provider?: ProviderPosition;
  position?: UsePosition;
  withdraw?: Return<"withdraw">;
  collect?: Return<"collect">;
  repay?: Return<"repay">;
  swap?: Return<"swap">;

  input?: InputRequirement;
  gas: bigint;
  walletCalls?: readonly WalletCall[];
}
export function flashFee(amount: bigint) {
  return amount / FLASH_FEE_DIVISOR;
}

export function flashData(token: Address, amount: bigint, data: Hex) {
  if (amount <= 0n) throw new Error("Flash amount must be positive");
  return encodeFunctionData({
    abi: protocolAbi,
    functionName: "flash",
    args: [token, amount, data],
  });
}

export type DiscoveryRead =
  | { identity: TickIdentity; status: "exists"; tick: Tick }
  | { identity: TickIdentity; status: "missing" }
  | { identity: TickIdentity; status: "failed"; error: string };
export interface DiscoveryResult {
  reads: DiscoveryRead[];
  blockNumber: bigint;
  radius: number;
  complete: boolean;
}
export interface PortfolioPage {
  providers: {
    tickId: bigint;
    linked: boolean;
    position: ProviderPosition;
    tick: TickState;
  }[];
  uses: { positionId: bigint; position: UsePosition; tick: TickState }[];
  blockNumber: bigint;
  timestamp: bigint;
  offset: number;
  hasMore: boolean;
}
export function groupPortfolio(
  page: Pick<PortfolioPage, "providers" | "uses">,
) {
  const groups = new Map<
    bigint,
    {
      pairId: bigint;
      regular: bigint[];
      linked: bigint[];
      rentals: bigint[];
    }
  >();
  const group = (pairId: bigint) => {
    let entry = groups.get(pairId);
    if (!entry) {
      entry = { pairId, regular: [], linked: [], rentals: [] };
      groups.set(pairId, entry);
    }
    return entry;
  };
  for (const { tick, linked, tickId } of page.providers)
    group(tick.pairId)[linked ? "linked" : "regular"].push(tickId);
  for (const { tick, positionId } of page.uses)
    group(tick.pairId).rentals.push(positionId);
  return [...groups.values()];
}

export const enum TransactionStatus {
  Verifying = "verifying",
  ApprovingReset = "approving-reset",
  Approving = "approving",
  Simulating = "simulating",
  Signing = "signing",
  Submitted = "submitted",
  Pending = "pending",
  Confirmed = "confirmed",
}
export type TransactionStage = `${TransactionStatus}`;
export type StatusCallback = (stage: TransactionStage, hash?: Hex) => void;
export function actionData(action: EconomicAction): Hex {
  switch (action.kind) {
    case "createPair":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "createPair",
        args: [
          action.tokenA,
          action.tokenB,
          action.stepTicks,
          BigInt(action.durationDays),
        ],
      });
    case "createTick":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "createTick",
        args: [action.pairId, action.direction, action.priceTick],
      });
    case "supply":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "supply",
        args: [
          action.tickId,
          action.amount,
          action.linked ?? false,
          action.minOwnershipOut ?? 0n,
          action.deadline ?? maxUint256,
          action.referrer ?? zeroAddress,
        ],
      });
    case "withdraw":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "withdraw",
        args: [
          action.tickId,
          action.amount,
          action.linked ?? false,
          action.minAssetOut,
          action.minQuoteOut ?? 0n,
          action.deadline,
        ],
      });
    case "collect":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "collect",
        args: [action.tickId, action.linked ?? false],
      });
    case "settle":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "settle",
        args: [action.tickId],
      });
    case "use":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "use",
        args: [
          action.tickId,
          action.amount,
          action.maxFullTermYieldAsset,
          action.deadline,
          action.referrer ?? zeroAddress,
        ],
      });
    case "swap":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "swap",
        args: [
          action.tickId,
          action.amount,
          action.maxQuoteIn,
          action.minAssetOut,
          action.deadline,
          action.referrer ?? zeroAddress,
        ],
      });
    case "repay":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "repay",
        args: [action.positionId, action.amount, action.maxYieldAsset],
      });
    case "close":
      return encodeFunctionData({
        abi: protocolAbi,
        functionName: "close",
        args: [action.positionId],
      });
  }
}
function supplyIdentity(
  action: Extract<EconomicAction, { kind: "supply" }>,
  network: EvmNetwork,
) {
  if (!action.initialize) return undefined;
  const identity = action.initialize;
  const tokens = canonicalPair(network, identity.tokenA, identity.tokenB);
  const pairId = pairIdFor(
    identity.tokenA,
    identity.tokenB,
    TICK_SPACING,
    identity.durationDays,
  );
  if (
    tickIdFor(pairId, identity.direction, identity.priceTick) !== action.tickId
  )
    throw new Error("Supply identity does not match the selected price level");
  return { pairId, asset: tokens[identity.direction] as Address };
}
export class EthereumClient {
  readonly address: Address;
  readonly chainId: number;
  readonly lens: Address;
  readonly runtimeCodeHash: Hex;
  private readonly activeWallets = new Set<string>();
  constructor(
    readonly publicClient: PublicClient,
    readonly network: EvmNetwork,
    verification?: { address: Address; runtimeCodeHash: Hex },
  ) {
    const deployment = deploymentFor(network);
    const config = verification ?? deployment;
    this.lens = deployment.lens;
    this.address = config.address;
    this.runtimeCodeHash = config.runtimeCodeHash;
    this.chainId = getNetwork(network).chain.id;
  }
  async verifyDeployment(): Promise<void> {
    const [chainId, code] = await Promise.all([
      this.publicClient.getChainId(),
      this.publicClient.getCode({ address: this.address }),
    ]);
    if (chainId !== this.chainId)
      throw new Error("RPC is connected to the wrong network");
    if (!code || code === "0x")
      throw new Error(
        "Protocol deployment is unavailable on this network. Writes are disabled.",
      );
    if (keccak256(code) !== this.runtimeCodeHash)
      throw new Error(
        "Protocol runtime does not match the deployment manifest. Writes are disabled.",
      );
  }
  getPair(
    a: Address,
    b: Address,
    durationDays: number | bigint = DEFAULT_DURATION,
    blockNumber?: bigint,
  ) {
    return this.publicClient.readContract({
      address: this.address,
      abi: protocolAbi,
      functionName: "getPair",
      args: [a, b, TICK_SPACING, BigInt(durationDays)],
      blockNumber,
    });
  }
  tokenLiability(asset: Address) {
    return this.publicClient.readContract({
      address: this.address,
      abi: protocolAbi,
      functionName: "tokenLiability",
      args: [asset],
    });
  }
  getTick(id: bigint, blockNumber?: bigint) {
    return this.publicClient.readContract({
      address: this.address,
      abi: protocolAbi,
      functionName: "getTick",
      args: [id],
      blockNumber,
    });
  }
  getEarnPosition(
    owner: Address,
    id: bigint,
    linked: boolean,
    blockNumber?: bigint,
  ) {
    return this.publicClient.readContract({
      address: this.address,
      abi: protocolAbi,
      functionName: "getEarnPosition",
      args: [owner, id, linked],
      blockNumber,
    });
  }
  getUsePosition(id: bigint, blockNumber?: bigint) {
    return this.publicClient.readContract({
      address: this.address,
      abi: protocolAbi,
      functionName: "getPosition",
      args: [id],
      blockNumber,
    });
  }
  quoteUse(id: bigint, amount: bigint, blockNumber?: bigint) {
    return this.publicClient.readContract({
      address: this.address,
      abi: protocolAbi,
      functionName: "quoteUse",
      args: [id, amount],
      blockNumber,
    });
  }
  balance(token: Address, owner: Address) {
    return this.publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
    });
  }
  allowance(token: Address, owner: Address, blockNumber?: bigint) {
    return this.publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [owner, this.address],
      blockNumber,
    });
  }
  async tokenMetadata(token: Address) {
    const [symbol, name, decimals] = await Promise.all([
      this.publicClient
        .readContract({ address: token, abi: erc20Abi, functionName: "symbol" })
        .catch(
          () =>
            `${token.slice(0, SHORT_ADDRESS.prefix)}…${token.slice(-SHORT_ADDRESS.suffix)}`,
        ),
      this.publicClient
        .readContract({ address: token, abi: erc20Abi, functionName: "name" })
        .catch(() => "Unlisted token"),
      this.publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "decimals",
      }),
    ]);
    return {
      address: token.toLowerCase(),
      network: this.network,
      symbol: symbol.slice(0, TOKEN_METADATA_LIMITS.symbol),
      name: name.slice(0, TOKEN_METADATA_LIMITS.name),
      decimals,
      listed: false,
    };
  }
  quoteSwap(id: bigint, amount: bigint, blockNumber?: bigint) {
    return this.publicClient.readContract({
      address: this.lens,
      abi: lensAbi,
      functionName: "previewSwap",
      args: [id, amount],
      blockNumber,
    });
  }

  quoteSupply(
    id: bigint,
    amount: bigint,
    linked: boolean,
    blockNumber?: bigint,
  ) {
    return this.publicClient.readContract({
      address: this.lens,
      abi: lensAbi,
      functionName: "previewSupply",
      args: [id, amount, linked],
      blockNumber,
    });
  }

  quoteWithdraw(
    owner: Address,
    id: bigint,
    amount: bigint,
    linked: boolean,
    blockNumber?: bigint,
  ) {
    return this.publicClient.readContract({
      address: this.lens,
      abi: lensAbi,
      functionName: "previewWithdraw",
      args: [owner, id, amount, linked],
      blockNumber,
    });
  }

  quoteCollect(
    owner: Address,
    id: bigint,
    linked: boolean,
    blockNumber?: bigint,
  ) {
    return this.publicClient.readContract({
      address: this.lens,
      abi: lensAbi,
      functionName: "previewCollect",
      args: [owner, id, linked],
      blockNumber,
    });
  }

  getMarket(
    pairId: bigint,
    radius: number,
    limit: number,
    blockNumber?: bigint,
  ) {
    return this.publicClient.readContract({
      address: this.lens,
      abi: lensAbi,
      functionName: "getMarket",
      args: [pairId, radius, limit],
      blockNumber,
    });
  }

  async discover(
    pairId: bigint,
    config: {
      canonicalTicks?: readonly number[];
      includeEmpty?: boolean;
      baseTick?: number;
      radius?: number;
      direction?: TickIdentity["direction"];
      blockNumber?: bigint;
      signal?: AbortSignal;
    } = {},
  ): Promise<DiscoveryResult> {
    config.signal?.throwIfAborted();
    const radius = config.radius ?? DISCOVERY_DEFAULTS.radius;
    const window =
      config.canonicalTicks ??
      (config.baseTick === undefined
        ? undefined
        : candidateLevels(config.baseTick, TICK_SPACING, radius));
    if (
      window &&
      (window.length === 0 ||
        window.length > MAX_DISCOVERY_LEVELS ||
        new Set(window).size !== window.length ||
        window.some(
          (tick) =>
            tick < MIN_TICK || tick > MAX_TICK || tick % TICK_SPACING !== 0,
        ))
    )
      throw new Error("Invalid discovery window");
    const blockNumber =
      config.blockNumber ?? (await this.publicClient.getBlockNumber());
    const pair = await this.publicClient.readContract({
      address: this.address,
      abi: protocolAbi,
      functionName: "pairs",
      args: [pairId],
      blockNumber,
    });
    const directions =
      config.direction === undefined ? ([0, 1] as const) : [config.direction];
    const sides = await Promise.all(
      directions.map(async (direction) => {
        const wanted = window?.map((t) => (direction === 0 ? t : -t));
        const lower = wanted ? Math.min(...wanted) : MIN_TICK;
        const upper = wanted ? Math.max(...wanted) : MAX_TICK;
        const discovered: number[] = [];
        if (!config.includeEmpty || !wanted) {
          let cursor = lower;
          while (cursor <= upper) {
            config.signal?.throwIfAborted();
            const [levels, next, hasMore] =
              await this.publicClient.readContract({
                address: this.lens,
                abi: lensAbi,
                functionName: "getTicks",
                args: [pairId, direction, cursor, upper, MAX_LENS_LEVELS],
                blockNumber,
              });
            discovered.push(...levels.map((level) => level.priceTick));
            if (!hasMore) break;
            cursor = next;
          }
        }
        // Explicit grid levels include empty ticks so providers can still select them.
        const prices =
          config.includeEmpty && wanted
            ? wanted
            : discovered.filter((price) => !wanted || wanted.includes(price));
        const reads: DiscoveryRead[] = [];
        for (let i = 0; i < prices.length; i += MAX_LENS_LEVELS) {
          config.signal?.throwIfAborted();
          const batch = prices
            .slice(i, i + MAX_LENS_LEVELS)
            .map((priceTick) => ({
              id: tickIdFor(pairId, direction, priceTick),
              pairId,
              direction,
              priceTick,
              durationDays: Number(pair[3]),
            }));
          const results = await this.publicClient.multicall({
            contracts: batch.map(({ id }) => ({
              address: this.address,
              abi: protocolAbi,
              functionName: "getTick" as const,
              args: [id] as const,
            })),
            allowFailure: true,
            blockNumber,
          });
          for (const [j, identity] of batch.entries()) {
            const result = results[j];
            if (result.status === "success")
              reads.push({
                identity,
                status: "exists",
                tick: { ...identity, state: result.result },
              });
            else if (protocolErrorName(result.error) === "NotFound")
              reads.push({ identity, status: "missing" });
            else
              reads.push({
                identity,
                status: "failed",
                error: result.error.message,
              });
          }
        }
        return reads;
      }),
    );
    config.signal?.throwIfAborted();
    const reads = sides.flat();
    return {
      reads,
      blockNumber,
      radius,
      complete: reads.every((read) => read.status !== "failed"),
    };
  }

  async portfolio(
    owner: Address,
    offset: number = PORTFOLIO_DEFAULTS.offset,
    limit: number = PORTFOLIO_DEFAULTS.limit,
    atBlock?: bigint,
  ): Promise<PortfolioPage> {
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_PORTFOLIO_PAGE_SIZE
    )
      throw new Error("Invalid portfolio page");
    const block = await this.publicClient.getBlock(
      atBlock ? { blockNumber: atBlock } : {},
    );
    const blockNumber = block.number;
    const page = await this.publicClient.readContract({
      address: this.lens,
      abi: lensAbi,
      functionName: "getPortfolio",
      args: [owner, BigInt(offset), limit],
      blockNumber,
    });
    // Share tick reads within this block-pinned page; viem batches the RPC calls.
    const ticks = new Map<bigint, ReturnType<EthereumClient["getTick"]>>();
    const readTick = (id: bigint) => {
      let tick = ticks.get(id);
      if (!tick) {
        tick = this.getTick(id, blockNumber);
        ticks.set(id, tick);
      }
      return tick;
    };
    const [providers, uses] = await Promise.all([
      Promise.all(
        page.earn.map(async ({ provider, position }) => ({
          ...provider,
          position,
          tick: await readTick(provider.tickId),
        })),
      ),
      Promise.all(
        page.terms.map(async ({ positionId, position }) => ({
          positionId,
          position,
          tick: await readTick(position.tickId),
        })),
      ),
    ]);
    // Enumeration is authoritative, including positions with only hidden fractional claims.
    return {
      providers,
      uses,
      blockNumber,
      timestamp: block.timestamp,
      offset,
      hasMore: page.hasMore,
    };
  }
  /** Only an explicit protocol NotFound proves absence; transport errors propagate. */
  async transactionPlan(
    action: EconomicAction,
    blockNumber?: bigint,
  ): Promise<TransactionPlan> {
    const calls: Hex[] = [];
    if (action.kind === "supply" && action.initialize) {
      const identity = action.initialize;
      const { pairId } = supplyIdentity(action, this.network)!;
      const pair = await this.getPair(
        identity.tokenA,
        identity.tokenB,
        identity.durationDays,
        blockNumber,
      );
      if (!pair[3]) {
        calls.push(
          actionData({
            kind: "createPair",
            tokenA: identity.tokenA,
            tokenB: identity.tokenB,
            stepTicks: TICK_SPACING,
            durationDays: identity.durationDays,
          }),
        );
      }
      const levels = [{ id: action.tickId, ...identity }];
      if (action.linked) {
        const opposite = linkedCounterpart(
          pairId,
          identity.direction,
          identity.priceTick,
        );
        levels.push({ ...identity, ...opposite });
      }
      for (const { id, direction, priceTick } of levels) {
        if (pair[3]) {
          try {
            await this.getTick(id, blockNumber);
            continue;
          } catch (error) {
            if (protocolErrorName(error) !== "NotFound") throw error;
          }
        }
        calls.push(
          actionData({ kind: "createTick", pairId, direction, priceTick }),
        );
      }
    }
    calls.push(actionData(action));
    return { calls };
  }
  private async exclusive<T>(
    account: Address,
    run: () => Promise<T>,
  ): Promise<T> {
    const key = account.toLowerCase();
    if (this.activeWallets.has(key))
      throw new Error("A transaction is already in progress");
    this.activeWallets.add(key);
    try {
      if (typeof navigator !== "undefined" && navigator.locks)
        return await navigator.locks.request(
          `yld/write/${this.chainId}/${this.address.toLowerCase()}/${key}`,
          { ifAvailable: true },
          (lock) => {
            if (!lock)
              throw new Error(
                "A transaction is already in progress in another tab",
              );
            return run();
          },
        );
      return await run();
    } finally {
      this.activeWallets.delete(key);
    }
  }
  async requiredInput(
    action: EconomicAction,
    atBlock?: { number: bigint; timestamp: bigint },
  ): Promise<InputRequirement | undefined> {
    if (action.kind === "supply")
      return {
        token:
          supplyIdentity(action, this.network)?.asset ??
          (await this.getTick(action.tickId, atBlock?.number)).asset,
        amount: action.amount,
        allowanceAmount: action.amount,
      };
    if (action.kind === "use" || action.kind === "swap") {
      const tick = await this.getTick(action.tickId, atBlock?.number);
      const quote =
        action.kind === "use"
          ? (
              await this.quoteUse(action.tickId, action.amount, atBlock?.number)
            )[0]
          : (
              await this.quoteSwap(
                action.tickId,
                action.amount,
                atBlock?.number,
              )
            )[0].quoteIn;
      return {
        token: tick.quote,
        amount: quote,
        allowanceAmount: action.kind === "swap" ? action.maxQuoteIn : quote,
      };
    }
    if (action.kind === "repay") {
      const block = atBlock ?? (await this.publicClient.getBlock());
      const p = await this.getUsePosition(action.positionId, block.number);
      if (block.timestamp >= p.maturity)
        throw new Error("Position has matured. Refresh and review Close.");
      const amount =
        action.amount < p.assetAmount ? action.amount : p.assetAmount;
      const accruedYield =
        amount === p.assetAmount
          ? p.remainingYieldAsset
          : accruedRepayYield(p, amount, block.timestamp);
      return {
        token: (await this.getTick(p.tickId, block.number)).asset,
        amount: amount + accruedYield,
        allowanceAmount: amount + action.maxYieldAsset,
      };
    }
    return undefined;
  }
  async preview(
    action: EconomicAction,
    account: Address,
    options: { atomic?: boolean; minBlock?: bigint } = {},
  ): Promise<Preview> {
    try {
      return await this.simulatePreview(action, account, options);
    } catch (error) {
      // Gas estimation can observe a creator after the pinned simulation block.
      if (
        action.kind === "supply" &&
        action.initialize &&
        protocolErrorName(error) === "AlreadyExists"
      )
        return this.simulatePreview(action, account, options);
      throw error;
    }
  }

  async prepareGrid(
    levels: readonly (Extract<EconomicAction, { kind: "supply" }> & {
      initialize: NonNullable<
        Extract<EconomicAction, { kind: "supply" }>["initialize"]
      >;
    })[],
    account: Address,
  ) {
    if (levels.length < 2 || levels.length > 16)
      throw new Error("A grid must contain 2–16 levels");
    const [, block] = await Promise.all([
      this.verifyDeployment(),
      this.publicClient.getBlock(),
    ]);
    const first = supplyIdentity(levels[0], this.network)!;
    const mode = levels[0].linked ?? false;
    const seen = new Set<bigint>();
    const setup = new Set<Hex>();
    const supplies: Hex[] = [];
    let amount = 0n;
    for (const level of levels) {
      const current = supplyIdentity(level, this.network)!;
      if (
        current.pairId !== first.pairId ||
        current.asset !== first.asset ||
        (level.linked ?? false) !== mode ||
        seen.has(level.tickId) ||
        level.amount <= 0n ||
        level.amount > MAX_AMOUNT
      )
        throw new Error(
          "Grid levels must be unique and share a pair, asset and liquidity mode",
        );
      seen.add(level.tickId);
      amount += level.amount;
      const { calls } = await this.transactionPlan(level, block.number);
      calls.slice(0, -1).forEach((call) => setup.add(call));
      supplies.push(calls.at(-1)!);
    }
    const plan = { calls: [...setup, ...supplies] };
    const input = { token: first.asset, amount, allowanceAmount: amount };
    return {
      plan,
      input,
      walletCalls: await this.walletCalls(plan, account, block, input, false),
      blockNumber: block.number,
      timestamp: block.timestamp,
    };
  }

  async prepareWalletCalls(action: EconomicAction, account: Address) {
    const [, block] = await Promise.all([
      this.verifyDeployment(),
      this.publicClient.getBlock(),
    ]);
    const [plan, input] = await Promise.all([
      this.transactionPlan(action, block.number),
      this.requiredInput(action, block),
    ]);
    const walletCalls = await this.walletCalls(
      plan,
      account,
      block,
      input,
      false,
    );
    return {
      plan,
      walletCalls,
      input,
      blockNumber: block.number,
      timestamp: block.timestamp,
    };
  }
  private async simulatePreview(
    action: EconomicAction,
    account: Address,
    options: { atomic?: boolean; minBlock?: bigint },
  ): Promise<Preview> {
    await this.verifyDeployment();
    let block = await this.publicClient.getBlock();
    if (options.minBlock !== undefined && block.number < options.minBlock)
      block = await this.publicClient.getBlock({
        blockNumber: options.minBlock,
      });
    const blockNumber = block.number;
    const plan = await this.transactionPlan(action, blockNumber);
    const calls: Hex[] = [...plan.calls];
    let tickId: bigint | undefined;
    let includeProvider = false,
      includePosition = false;
    if ("tickId" in action) tickId = action.tickId;
    if (action.kind === "repay" || action.kind === "close")
      tickId = (await this.getUsePosition(action.positionId, blockNumber))
        .tickId;
    if (action.kind === "createTick")
      tickId = tickIdFor(action.pairId, action.direction, action.priceTick);
    if (
      action.kind === "supply" ||
      action.kind === "withdraw" ||
      action.kind === "collect"
    ) {
      includeProvider = true;
      calls.push(
        encodeFunctionData({
          abi: protocolAbi,
          functionName: "getEarnPosition",
          args: [account, action.tickId, action.linked ?? false],
        }),
      );
    }
    let readPositionId: bigint | undefined;
    if (action.kind === "use") {
      readPositionId = await this.publicClient.readContract({
        address: this.address,
        abi: protocolAbi,
        functionName: "nextPositionId",
        blockNumber,
      });
    } else if (action.kind === "repay") {
      const position = await this.getUsePosition(
        action.positionId,
        blockNumber,
      );
      if (action.amount < position.assetAmount)
        readPositionId = action.positionId;
    }
    if (readPositionId !== undefined) {
      includePosition = true;
      calls.push(
        encodeFunctionData({
          abi: protocolAbi,
          functionName: "getPosition",
          args: [readPositionId],
        }),
      );
    }
    if (tickId !== undefined)
      calls.push(
        encodeFunctionData({
          abi: protocolAbi,
          functionName: "getTick",
          args: [tickId],
        }),
      );
    let result: readonly Hex[], gas: bigint;
    let walletCalls: readonly WalletCall[] | undefined;
    if (options.atomic) {
      walletCalls = await this.walletCalls(
        plan,
        account,
        block,
        await this.requiredInput(action, block),
      );
      const simulation = await this.publicClient.simulateCalls({
        account,
        blockNumber,
        calls: [
          ...walletCalls.slice(0, -1),
          {
            to: this.address,
            abi: protocolAbi,
            functionName: "multicall",
            args: [calls],
            data: encodeFunctionData({
              abi: protocolAbi,
              functionName: "multicall",
              args: [calls],
            }),
          },
        ],
      });
      for (const call of simulation.results) {
        if (call.status === "failure") throw call.error;
      }
      result = decodeFunctionResult({
        abi: protocolAbi,
        functionName: "multicall",
        data: simulation.results.at(-1)!.data,
      });
      gas = simulation.results.reduce((sum, call) => sum + call.gasUsed, 0n);
    } else {
      ({ result } = await this.publicClient.simulateContract({
        address: this.address,
        abi: protocolAbi,
        functionName: "multicall",
        args: [calls],
        account,
        blockNumber,
      }));
      gas = await this.publicClient.estimateContractGas({
        address: this.address,
        abi: protocolAbi,
        functionName: "multicall",
        args: [plan.calls],
        account,
        blockNumber,
      });
    }
    const preview: Preview = {
      action,
      plan,
      account,
      chainId: this.chainId,
      blockNumber,
      timestamp: block.timestamp,
      gas,
      walletCalls,
      input: await this.requiredInput(action, block),
    };
    let cursor = plan.calls.length;
    if (includeProvider)
      preview.provider = decodeFunctionResult({
        abi: protocolAbi,
        functionName: "getEarnPosition",
        data: result[cursor++],
      });
    if (includePosition)
      preview.position = decodeFunctionResult({
        abi: protocolAbi,
        functionName: "getPosition",
        data: result[cursor++],
      });
    if (tickId !== undefined)
      preview.tick = decodeFunctionResult({
        abi: protocolAbi,
        functionName: "getTick",
        data: result[cursor],
      });
    switch (action.kind) {
      case "withdraw":
        preview.withdraw = decodeFunctionResult({
          abi: protocolAbi,
          functionName: "withdraw",
          data: result[plan.calls.length - 1],
        });
        break;
      case "collect":
        preview.collect = decodeFunctionResult({
          abi: protocolAbi,
          functionName: "collect",
          data: result[plan.calls.length - 1],
        });
        break;
      case "repay":
        preview.repay = decodeFunctionResult({
          abi: protocolAbi,
          functionName: "repay",
          data: result[plan.calls.length - 1],
        });
        break;
      case "swap":
        preview.swap = decodeFunctionResult({
          abi: protocolAbi,
          functionName: "swap",
          data: result[plan.calls.length - 1],
        });
        break;
    }
    if (preview.repay && preview.input) preview.input.amount = preview.repay[0];
    return preview;
  }
  async assertWallet(wallet: WalletClient, account: Address) {
    const [chain, addresses] = await Promise.all([
      wallet.getChainId(),
      wallet.getAddresses(),
    ]);
    if (chain !== this.chainId)
      throw new Error("Switch the wallet to the selected network");
    if (addresses[0]?.toLowerCase() !== account.toLowerCase())
      throw new Error("Wallet account changed. Review a new preview.");
  }
  private async needsReset(
    token: Address,
    account: Address,
    allowance: bigint,
    amount: bigint,
  ) {
    if (allowance === 0n) return false;
    try {
      const { result } = await this.publicClient.simulateContract({
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [this.address, amount],
        account,
      });
      return result === false;
    } catch (error) {
      if (contractRevert(error)) return true;
      throw error;
    }
  }
  private async walletCalls(
    plan: TransactionPlan,
    account: Address,
    block: { number: bigint; timestamp: bigint },
    input: InputRequirement | undefined,
    requireBalance = true,
  ): Promise<WalletCall[]> {
    const calls: WalletCall[] = [];
    if (input) {
      const allowance = await this.allowance(
        input.token,
        account,
        block.number,
      );
      if (allowance < input.allowanceAmount) {
        const approve = (amount: bigint) => ({
          to: input.token,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: "approve",
            args: [this.address, amount],
          }),
        });
        if (
          await this.needsReset(
            input.token,
            account,
            allowance,
            input.allowanceAmount,
          )
        )
          calls.push(approve(0n));
        calls.push(approve(input.allowanceAmount));
      }
      if (
        requireBalance &&
        (await this.balance(input.token, account)) < input.amount
      )
        throw new Error("Insufficient token balance for this action");
    }
    calls.push({
      to: this.address,
      data: encodeFunctionData({
        abi: protocolAbi,
        functionName: "multicall",
        args: [plan.calls],
      }),
    });
    return calls;
  }
  private async waitForReceipt(
    hash: Hex,
    wallet: WalletClient,
    onStatus?: StatusCallback,
  ): Promise<TransactionReceipt> {
    onStatus?.(TransactionStatus.Pending, hash);
    const receipt = await waitForTransactionReceipt(wallet, {
      hash,
      timeout: RECEIPT_TIMEOUT_MS,
      confirmations: TRANSACTION_CONFIRMATIONS,
      onReplaced: (replacement) => {
        if (replacement.reason !== "repriced")
          throw new TransactionTerminalError(
            "Transaction cancelled or replaced with different data. Review current state.",
          );
        onStatus?.(TransactionStatus.Pending, replacement.transaction.hash);
      },
    });
    if (receipt.status !== "success")
      throw new TransactionTerminalError(
        "Transaction reverted. Review current state.",
      );
    return receipt;
  }
  async approve(
    action: EconomicAction,
    wallet: WalletClient,
    account: Address,
    onStatus?: StatusCallback,
  ): Promise<bigint | undefined> {
    return this.exclusive(account, async () => {
      onStatus?.(TransactionStatus.Verifying);
      await this.verifyDeployment();
      await this.assertWallet(wallet, account);
      let minBlock: bigint | undefined;
      const input = await this.requiredInput(action);
      if (!input) return minBlock;
      const [balance, allowance] = await Promise.all([
        this.balance(input.token, account),
        this.allowance(input.token, account, minBlock),
      ]);
      if (balance < input.amount)
        throw new Error("Insufficient token balance for this action");
      if (allowance >= input.allowanceAmount) return minBlock;
      const approve = async (amount: bigint, reset: boolean) => {
        await this.assertWallet(wallet, account);
        onStatus?.(
          reset
            ? TransactionStatus.ApprovingReset
            : TransactionStatus.Approving,
        );
        const { request } = await this.publicClient.simulateContract({
          address: input.token,
          abi: erc20Abi,
          functionName: "approve",
          args: [this.address, amount],
          account,
        });
        await this.assertWallet(wallet, account);
        const hash = await wallet.writeContract({
          ...request,
          dataSuffix: DATA_SUFFIX[this.chainId],
        });
        onStatus?.(TransactionStatus.Submitted, hash);
        const receipt = await this.waitForReceipt(hash, wallet, onStatus);
        minBlock = receipt.blockNumber;
      };
      if (
        await this.needsReset(
          input.token,
          account,
          allowance,
          input.allowanceAmount,
        )
      )
        await approve(0n, true);
      await approve(input.allowanceAmount, false);
      return minBlock;
    });
  }
  async execute(
    preview: Preview,
    wallet: WalletClient,
    onStatus?: StatusCallback,
    sendBatch?: BatchSender,
  ): Promise<TransactionResult> {
    return this.exclusive(preview.account, async () => {
      if (preview.chainId !== this.chainId)
        throw new Error("Preview belongs to another network");
      onStatus?.(TransactionStatus.Verifying);
      await this.verifyDeployment();
      await this.assertWallet(wallet, preview.account);
      onStatus?.(TransactionStatus.Simulating);
      let block = await this.publicClient.getBlock();
      if (block.number < preview.blockNumber)
        block = await this.publicClient.getBlock({
          blockNumber: preview.blockNumber,
        });
      const plan = await this.transactionPlan(preview.action, block.number);
      const changed = (next: TransactionPlan) =>
        next.calls.length !== preview.plan.calls.length ||
        next.calls.some((call, i) => call !== preview.plan.calls[i]);
      if (changed(plan))
        throw new PreviewChangedError(
          await this.preview(preview.action, preview.account, {
            atomic: !!preview.walletCalls,
          }),
        );
      let request;
      if (preview.walletCalls) {
        if (!sendBatch)
          throw new Error(
            "Atomic wallet execution is unavailable. Refresh the preview.",
          );
        const fresh = await this.preview(preview.action, preview.account, {
          atomic: true,
        });
        if (
          JSON.stringify(fresh.walletCalls) !==
          JSON.stringify(preview.walletCalls)
        )
          throw new PreviewChangedError(fresh);
      } else {
        const input = await this.requiredInput(preview.action, block);
        if (input) {
          const [balance, allowance] = await Promise.all([
            this.balance(input.token, preview.account),
            this.allowance(input.token, preview.account, block.number),
          ]);
          if (balance < input.amount)
            throw new Error("Insufficient token balance for this action");
          if (allowance < input.allowanceAmount)
            throw new Error("Token approval required");
        }
        try {
          ({ request } = await this.publicClient.simulateContract({
            address: this.address,
            abi: protocolAbi,
            functionName: "multicall",
            args: [plan.calls],
            account: preview.account,
            blockTag: "pending",
          }));
        } catch (error) {
          if (
            preview.action.kind === "supply" &&
            preview.action.initialize &&
            changed(await this.transactionPlan(preview.action))
          )
            throw new PreviewChangedError(
              await this.preview(preview.action, preview.account),
            );
          throw error;
        }
      }
      await this.assertWallet(wallet, preview.account);
      onStatus?.(TransactionStatus.Signing);
      let hash: Hex;
      if (preview.walletCalls) {
        let id: string;
        try {
          id = await sendBatch!(preview.walletCalls);
        } catch (error) {
          const unsupported = (e: unknown): boolean =>
            !!e &&
            typeof e === "object" &&
            (("code" in e &&
              [-32601, 4200, 5700, 5760].includes(Number(e.code))) ||
              ("cause" in e && unsupported(e.cause)));
          if (error instanceof AtomicUnavailableError || unsupported(error))
            throw new AtomicUnavailableError(
              "Wallet atomic execution is unavailable. Approve separately and review the action.",
              { cause: error },
            );
          throw error;
        }
        onStatus?.(TransactionStatus.Submitted);
        const batch = await waitForCallsStatus(wallet, {
          id,
          timeout: RECEIPT_TIMEOUT_MS,
        });
        if (batch.status !== "success" || !batch.receipts?.length)
          throw new TransactionTerminalError(
            "Wallet batch failed or reverted.",
          );
        hash = batch.receipts[0].transactionHash;
      } else {
        hash = await wallet.writeContract({
          ...request!,
          dataSuffix: DATA_SUFFIX[this.chainId],
        });
        onStatus?.(TransactionStatus.Submitted, hash);
      }
      const receipt = await this.waitForReceipt(hash, wallet, onStatus);
      onStatus?.(TransactionStatus.Confirmed, receipt.transactionHash);
      return this.result(receipt);
    });
  }
  private result(receipt: TransactionReceipt): TransactionResult {
    const result: TransactionResult = {
      hash: receipt.transactionHash,
      blockNumber: receipt.blockNumber,
    };
    const logs = receipt.logs.filter(
      (l) => l.address.toLowerCase() === this.address.toLowerCase(),
    );
    const opened = parseEventLogs({
      abi: protocolAbi,
      logs,
      eventName: "UseOpened",
    })[0];
    if (opened) result.positionId = opened.args.positionId;
    const created = parseEventLogs({
      abi: protocolAbi,
      logs,
      eventName: "TickCreated",
    })[0];
    if (created) result.tickId = created.args.tickId;
    const pair = parseEventLogs({
      abi: protocolAbi,
      logs,
      eventName: "PairCreated",
    })[0];
    if (pair) result.pairId = pair.args.pairId;
    return result;
  }
}
