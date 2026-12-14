import {
  encodeFunctionData,
  erc20Abi,
  keccak256,
  isAddressEqual,
  formatUnits,
  getAddress,
  http,
  isAddress,
  parseEventLogs,
  zeroAddress,
  maxUint256,
  type Abi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";
import {
  UNIT,
  PROTOCOL_VERSION,
  PRODUCT_MARKET,
  MAX_TICK,
  MIN_TICK,
  Q128,
  MAX_AMOUNT,
  RPC_TIMEOUT_MS,
  TRANSACTION_DEFAULTS,
} from "@yld-cx/sdk";
import {
  DATA_SUFFIX,
  viemNetworkConfig,
  EthereumClient,
  MultiplyClient,
  multiplyMarket,
  wideValue,
  flashData,
  flashFee,
  groupPortfolio,
  fundedSizes,
  quotePrincipal,
  quoteResolverCandidate,
  resolverAbi,
  resolverDeploymentFor as sdkResolverDeploymentFor,
  swapAssetOut,
  RESOLVER_BATCH_SIZE,
  RESOLVER_CALLDATA_LIMIT,
  resolverChainConfig,
  simulateResolver,
  verifyResolverLiquidity,
  type ResolverCandidate,
  type ResolverTick,
  decimalFraction,
  deploymentFor,
  explainError,
  formatRatio,
  getNetwork,
  humanPrice,
  marginalYieldPercent,
  networks,
  pairIdFor,
  priceAtTick,
  protocolAbi,
  protocolErrorName,
  snappedPrice,
  tickIdFor,
  tokenAmount,
} from "@yld-cx/sdk/ethereum";
import {
  createBundlerClient,
  entryPoint07Address,
} from "viem/account-abstraction";
import {
  DEFAULT_SWAP_SLIPPAGE,
  swapCalls,
  swapNetwork,
  UniswapClient,
  uniswapReference,
  enrichReferenceTokens,
  marketReference,
  parseReferenceMetadata,
  validateAgentSwap,
  capAgentSwapDeadline,
  boundedJson,
  SwapError,
} from "@yld-cx/sdk/uniswap";
import { Registry, canonicalPair, displayTokens } from "@yld-cx/sdk/registry";
import type { EconomicAction, ProviderPosition, TickState } from "@yld-cx/sdk";
import yieldList from "../../product/public/yieldlist.json" with { type: "json" };
import {
  commandInputs,
  Operation,
  type Command,
  type CommandInput,
  type ParsedInput,
} from "./inputs.ts";
import { createSkillsClient } from "./rpc.ts";
import { dataOperations, type DataOptions } from "./data.ts";

export type {
  DataOptions,
  EventsResponse,
  IndexedTick,
  TicksResponse,
  TokensResponse,
} from "./data.ts";

export {
  commandInputs,
  commandInputsFor,
  descriptions,
  Operation,
  type Command,
  type CommandInput,
} from "./inputs.ts";
export const yieldOrdersAbi: Abi = protocolAbi;
export type { Address, Hex } from "viem";

export interface TransactionPlan {
  chainId: number;
  account: Address;
  dataSuffix?: Hex;
  calls: { to: Address; value: string; data: Hex }[];
}

export interface TokenInfo {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
  listed: boolean;
}

export interface TokenAmount {
  token: TokenInfo;
  raw: string;
  amount: string;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export interface PreparedTransaction {
  plan: TransactionPlan;
  operation: ParsedInput<"prepare">["operation"];
  expiresAt?: number;
  resolverProfit?: {
    grossUsd: string;
    minimumNetUsd: string;
    gasUnitUsd: string;
    bitmap: string;
    simulationGas: string;
  };
  blockNumber: string;
  timestamp: string;
  execution: {
    atomicBatchRecommended: boolean;
    approvalCalls: number;
    protocolCallsAtomic: boolean;
    steps: string[];
  };
  inputs?: { required: TokenAmount; approvalCap: TokenAmount };
  market: { asset: TokenInfo; quote: TokenInfo };
  details: Json;
}

export const publicBundlerUrl = (chainId: number) =>
  `https://public.pimlico.io/v2/${chainId}/rpc`;
export const MAX_AGENT_DEADLINE_SECONDS = 600;

export interface PriceReference {
  referencePrice: string;
  baseToken: Address;
  quoteToken: Address;
  source: "uniswap" | "explicit_base_tick" | "explicit_reference_price";
  timestamp: number;
  baseTick: number;
}

async function publicReference(
  chainId: number,
  tokenA: Address,
  tokenB: Address,
) {
  const url = new URL("https://mcp.yld.cx/price");
  url.search = new URLSearchParams({
    chainId: String(chainId),
    tokenA,
    tokenB,
  }).toString();
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Uniswap reference price unavailable");
  return (await boundedJson(response, 4096)) as PriceReference;
}

export interface SkillsOptions extends DataOptions {
  /** Supply a read-only client for custom RPCs, forks, or fetch implementations. */
  client?: (chain: Chain) => PublicClient | undefined;
  /** Prefer this endpoint when using the built-in read-only client. */
  rpcUrl?: string;
  account?: Address;
  uniswapApiKey?: string;
  bundlerRpcUrl?: string;
  bundler?: (chain: Chain) => ReturnType<typeof createBundlerClient>;
  tokenMetadata?: (
    chainId: number,
    addresses: readonly Address[],
  ) => Promise<unknown>;
  referencePrice?: (
    chainId: number,
    tokenA: Address,
    tokenB: Address,
  ) => Promise<PriceReference>;
}

export function resolverDeploymentFor(chainId: number): {
  resolver: Address;
  resolverCodeHash: Hex;
  morpho: Address;
} | undefined {
  return sdkResolverDeploymentFor(chainId);
}

function resolverReceipt(
  logs: Parameters<typeof parseEventLogs>[0]["logs"],
  chainId: number,
) {
  const deployment = resolverDeploymentFor(chainId);
  if (!deployment) return {};
  const events = parseEventLogs({
    abi: resolverAbi,
    strict: true,
    logs: logs.filter(
      ({ address }) => isAddressEqual(address, deployment.resolver),
    ),
  }).map(({ eventName, args }) => ({ eventName, args }));
  if (!events.length) return {};
  const succeeded = events.filter(
    ({ eventName }) => eventName === "ExecutionSucceeded",
  ).length;
  const failed = events.filter(
    ({ eventName }) => eventName === "ExecutionFailed",
  ).length;
  return {
    resolverEvents: events,
    resolverOutcome: {
      succeeded,
      failed,
      partial: succeeded > 0 && failed > 0,
    },
  };
}

export const resolverGasUnit = 10n ** 16n;

export function resolverNetProfit(
  profit: NonNullable<PreparedTransaction["resolverProfit"]>,
  gasWei: bigint,
) {
  const cost =
    (gasWei * BigInt(profit.gasUnitUsd) + resolverGasUnit - 1n) /
    resolverGasUnit;
  const net = BigInt(profit.grossUsd) - cost;
  if (net <= 0n || net < BigInt(profit.minimumNetUsd))
    throw new Error("Resolver opportunity is unprofitable after gas");
  return net;
}

const registry = new Registry(yieldList);

export const protocolInfo = {
  name: "Yield Orders",
  version: PROTOCOL_VERSION,
  url: "https://yld.cx",
  sourceUrl: "https://github.com/yld-cx/yield-orders",
  skillUrl: "https://github.com/yld-cx/yield-orders/blob/main/skills/SKILL.md",
  mcpUrl: "https://mcp.yld.cx",
  agentWalletsUrl: "https://yld.cx/agents",
  assetAndQuote:
    "Asset is the token a provider supplies and a taker receives. Quote is the other token. Tick price is Quote per Asset. Bid/Ask are relative to the market display order, so the Tick Asset changes sides.",
  operations: {
    provide:
      "A Limit supplies the Tick Asset at a fixed price and rental term. Existing or new ticks are supported. Exposure converts to Quote if taken by Swap or a rental expires.",
    swap: "Trade against an Asset amount from the Tick. Receive that amount minus the Asset-denominated taker fee.",
    rent: "Receive Asset and lock Quote principal. Repay the Asset principal plus accrued Asset yield before maturity to unlock Quote. Full-term Asset yield is fixed at opening.",
    repay:
      "The rental owner can repay part or all of an active rental before maturity and unlock Quote proportionally. Accrued Asset Yield rounds up.",
    withdraw:
      "Remove provider principal. Available Asset can return immediately. Working principal can enter the Exit pool and settle as rentals resolve.",
    collect:
      "Collect available Asset and Quote proceeds, including vested yield. Supply and Collect reset the provider vesting timestamp.",
    close:
      "At or after maturity anyone can close the rental. The renter keeps the Asset already received and forfeits locked Quote. The protocol converts it and applies the fee for each provider allocation.",
    settle:
      "Process the next expired rental at a tick in settlement order. Other operations may advance settlement as well.",
  },
  workflow: [
    "List markets and inspect book, then quote a tick and amount. For a new Limit level quote by pair, deposited Asset and price.",
    "Use balances and portfolio with the actual sender. Choose explicit transaction limits and check deadlines before preparing.",
    "Simulate with the same sender and use a compatible external wallet to authorize and submit the prepared plan. Use atomic approvals where available.",
    "Check status for a confirmed receipt and refresh portfolio and balances. Re-quote after changed liquidity or an expired deadline.",
  ],
  risks: [
    "Provider yield depends on usage, vesting and settlement. Marginal term yield is indicative.",
    "RPC quotes are snapshots. Rent and Swap can settle expired liquidity before execution, changing the result.",
    "Use supported exact-transfer ERC-20s. Check token addresses, amounts and approvals before submission.",
    "The wallet pays gas. Failed transactions can consume gas. Independent approvals may remain after a later rejection or revert.",
  ],
};

export function jsonSafe(input: unknown): Json {
  return JSON.parse(
    JSON.stringify(input, (_, value) =>
      typeof value === "bigint" ? value.toString() : value,
    ),
  ) as Json;
}

export function agentError(error: unknown): string {
  if (protocolErrorName(error)) return explainError(error);
  const message = explainError(error);
  if (/eth_simulateV1|simulate calls|method not found/i.test(message))
    return "This RPC does not support batch simulation. Use a compatible RPC or simulate after confirmed approvals with atomic=false.";
  return message.replace(/https?:\/\/\S+/gi, "[redacted URL]").slice(0, 500);
}

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined)
    throw new Error(`Specify ${label} for this operation`);
  return value;
}

function units(amount: string, token: TokenInfo, positive = false) {
  if (!positive && decimalFraction(amount)[0] === 0n) return 0n;
  const value = tokenAmount(amount, token.decimals);
  if (positive && (value <= 0n || value > MAX_AMOUNT))
    throw new Error(
      `Amount must be positive and within the protocol bounds for ${token.symbol}`,
    );
  return value;
}

function tokenAmountInfo(token: TokenInfo, raw: bigint): TokenAmount {
  return {
    token,
    raw: raw.toString(),
    amount: formatUnits(raw, token.decimals),
  };
}

function providerAmounts(position: ProviderPosition) {
  return {
    shares: String(position.shares),
    updatedAt: String(position.timestamp),
    legs: position.legs.map((leg) => ({
      tickId: String(leg.tickId),
      principalX36: String(leg.principalX36),
      exitPrincipalX36: String(leg.exitPrincipalX36),
      activeQuoteX36: String(wideValue(leg.activeQuoteX36)),
      outstandingYieldX36: String(wideValue(leg.outstandingYield)),
      vestedCreditX36: String(leg.vestedCredit),
      exitClaimsX36: Object.fromEntries(
        Object.entries(leg.exitClaimsX36).map(([key, value]) => [key, String(wideValue(value))]),
      ),
    })),
  };
}

function checkOperationFields(
  input: CommandInput<"prepare">,
  allowed: readonly string[],
) {
  for (const [key, value] of Object.entries(input))
    if (
      value !== undefined &&
      key !== "chain" &&
      key !== "operation" &&
      key !== "account" &&
      !allowed.includes(key)
    )
      throw new Error(`${key} does not apply to ${input.operation}`);
}

class MarketReader {
  readonly sdk: EthereumClient;
  readonly network: ReturnType<typeof getNetwork>;
  private readonly metadata = new Map<string, Promise<TokenInfo>>();

  constructor(chain: string, { client, rpcUrl }: SkillsOptions) {
    this.network = getNetwork(chain);
    this.sdk = new EthereumClient(
      client?.(this.network.chain) ??
        createSkillsClient(this.network.chain, rpcUrl),
      this.network.id,
    );
  }

  token(address: Address): Promise<TokenInfo> {
    const key = address.toLowerCase();
    let metadata = this.metadata.get(key);
    if (!metadata) {
      metadata = this.sdk.tokenMetadata(address).then((token) => ({
        ...token,
        address: getAddress(token.address),
        listed: !!registry.getToken(this.network.id, token.address),
      }));
      this.metadata.set(key, metadata);
    }
    return metadata;
  }

  pair(a: Address, b: Address) {
    return canonicalPair(this.network.id, a, b) as readonly [Address, Address];
  }

  async marketSwap(
    input: CommandInput<"prepare">,
    account: Address,
    apiKey: string | undefined,
    executable: boolean,
  ) {
    checkOperationFields(input, [
      "tokenIn",
      "tokenOut",
      "amount",
      "minAmountOut",
      "slippage",
      "deadline",
    ]);
    if (!apiKey)
      throw new Error("Uniswap API configuration is required for market swaps");
    const [asset, quote] = await Promise.all([
      this.token(getAddress(required(input.tokenIn, "tokenIn"))),
      this.token(getAddress(required(input.tokenOut, "tokenOut"))),
    ]);
    if (!asset.listed || !quote.listed || !swapNetwork(this.sdk.chainId))
      throw new Error(
        "Market swaps require listed ERC-20 tokens and a supported router",
      );
    const amount = units(required(input.amount, "amount"), asset, true);
    const { number: blockNumber, timestamp } =
      await this.sdk.publicClient.getBlock({ blockTag: "latest" });
    const deadline =
      input.deadline ??
      Number(timestamp + TRANSACTION_DEFAULTS.deadlineSeconds);
    if (
      deadline > Number(timestamp) + MAX_AGENT_DEADLINE_SECONDS ||
      deadline <= Number(timestamp)
    )
      throw new Error("Specify a market swap deadline within ten minutes");
    const swap = {
      chainId: this.network.chain.id,
      tokenIn: asset.address,
      tokenOut: quote.address,
      amount: String(amount),
      swapper: account,
      slippage: input.slippage ?? DEFAULT_SWAP_SLIPPAGE,
      deadline,
    };
    const uniswap = new UniswapClient({ apiKey });
    if (!executable) {
      const result = await uniswap.price(swap);
      return {
        operation: Operation.MarketSwap,
        slippage: swap.slippage,
        input: tokenAmountInfo(asset, amount),
        estimatedOutput: tokenAmountInfo(
          quote,
          BigInt(result.estimatedAmountOut),
        ),
        minimumOutput: tokenAmountInfo(quote, BigInt(result.minimumAmountOut)),
        quotedAt: result.quotedAt,
      };
    }
    const minimum = units(
      required(input.minAmountOut, "minAmountOut"),
      quote,
      true,
    );
    const result = capAgentSwapDeadline(await uniswap.quote(swap), deadline);
    const { exactPermit } = validateAgentSwap(result, swap, minimum);
    const calls = await swapCalls(
      this.sdk.publicClient,
      result,
      account,
      this.sdk.chainId,
      undefined,
      { exactPermit },
    );
    return {
      plan: {
        chainId: this.sdk.chainId,
          dataSuffix: DATA_SUFFIX[this.sdk.chainId],
        account,
        calls: calls.map((call) => ({ ...call, value: "0" })),
      },
      operation: Operation.MarketSwap,
      blockNumber: String(blockNumber),
      timestamp: String(timestamp),
      expiresAt: result.expiresAt,
      market: { asset, quote },
      inputs: {
        required: tokenAmountInfo(asset, amount),
        approvalCap: tokenAmountInfo(asset, amount),
      },
      execution: {
        atomicBatchRecommended: true,
        approvalCalls: calls.length - 1,
        protocolCallsAtomic: true as const,
        steps: [
          "Submit the approvals and Universal Router swap as one atomic batch.",
        ],
      },
      details: {
        amountIn: String(amount),
        minimumAmountOut: result.minimumAmountOut,
        estimatedAmountOut: result.estimatedAmountOut,
        slippage: swap.slippage,
        deadline,
      },
    };
  }

  async resolve(
    input: CommandInput<"prepare">,
    account: Address,
    options: SkillsOptions,
  ): Promise<PreparedTransaction> {
    checkOperationFields(input, [
      "tickId",
      "tickIds",
      "tokenA",
      "tokenB",
      "baseTick",
      "referencePrice",
      "durationDays",
      "slippage",
      "deadline",
      "minProfitUsd",
    ]);
    const { id: chainId } = this.network.chain;
    const deployment = resolverDeploymentFor(chainId);
    if (!deployment)
      throw new Error(`YieldResolver is not configured on ${this.network.name}`);
    if (!options.uniswapApiKey)
      throw new Error("Uniswap API configuration is required for resolution");
    const { resolver, resolverCodeHash, morpho } = deployment;
    const target = getAddress(resolver);
    const flashSource = getAddress(morpho);
    if (isAddressEqual(target, account))
      throw new Error("Invalid Resolver profit recipient");
    const client = this.sdk.publicClient;
    const { number: blockNumber, timestamp } = await client.getBlock();
    const code = await client.getCode({ address: target, blockNumber });
    if (!code || keccak256(code) !== resolverCodeHash)
      throw new Error("Unverified Resolver deployment");
    const deadline = input.deadline ?? Number(timestamp) + 180;
    if (deadline > Number(timestamp) + 300 || deadline < Number(timestamp) + 30)
      throw new Error(
        "Specify a Resolver deadline between 30 seconds and five minutes from chain time",
      );
    let ticks: ResolverTick[];
    if (input.tickId !== undefined || input.tickIds !== undefined) {
      if (
        (input.tickId !== undefined && input.tickIds !== undefined) ||
        input.tokenA !== undefined ||
        input.tokenB !== undefined ||
        input.baseTick !== undefined ||
        input.referencePrice !== undefined
      )
        throw new Error("Specify a tick ID, a list of tick IDs, or a market");
      const ids = [...new Set((input.tickIds ?? [input.tickId!]).map(BigInt))];
      ticks = await Promise.all(
        ids.map(async (id) => ({
          id,
          ...(await this.sdk.getTick(id, blockNumber)),
        })),
      );
    } else {
      if (input.baseTick !== undefined && input.referencePrice !== undefined)
        throw new Error("Specify one of baseTick and referencePrice");
      const [a, b] = this.pair(
        getAddress(required(input.tokenA, "tokenA")),
        getAddress(required(input.tokenB, "tokenB")),
      );
      const reference = await this.reference(input, a, b, options);
      const data = await this.sdk.discover(pairIdFor(a, b, PRODUCT_MARKET.stepTicks, input.durationDays ?? PRODUCT_MARKET.duration), {
        baseTick: reference.baseTick,
        radius: 10,
        blockNumber,
      });
      ticks = data.reads
        .flatMap((read) => {
          if (read.status !== "exists" || read.tick.state.availableSupply <= 0n)
            return [];
          const { id, direction, state } = read.tick;
          const mid = priceAtTick(
            direction === 0 ? reference.baseTick : -reference.baseTick,
          );
          const margin = ((mid - state.priceX128) * Q128) / mid;
          return margin > 0n ? [{ tick: { id, ...state }, margin }] : [];
        })
        .sort((a, b) =>
          a.margin > b.margin ? -1 : a.margin < b.margin ? 1 : 0,
        )
        .slice(0, RESOLVER_BATCH_SIZE)
        .map(({ tick }) => tick);
    }
    ticks = ticks.filter(
      (tick) =>
        tick.availableSupply > 0n &&
        tick.priceX128 > 0n &&
        !!registry.getToken(this.network.id, tick.asset) &&
        !!registry.getToken(this.network.id, tick.quote),
    );
    if (!ticks.length)
      throw new Error("No supported Resolver ticks with available liquidity");
    const tokens = [
      ...new Set(ticks.flatMap(({ asset, quote }) => [asset, quote])),
    ];
    const flashBalances = await client.multicall({
      allowFailure: false,
      blockNumber,
      contracts: tokens.map((address) => ({
        address,
        abi: erc20Abi,
        functionName: "balanceOf" as const,
        args: [flashSource] as const,
      })),
    });
    const available = new Map(
      tokens.map((token, i) => [token, flashBalances[i]]),
    );
    const uniswap = new UniswapClient({
      apiKey: options.uniswapApiKey,
      signal: AbortSignal.timeout(25_000),
    });
    const slippage = input.slippage ?? DEFAULT_SWAP_SLIPPAGE;
    const candidates: ResolverCandidate[] = [];
    for (const tick of ticks) {
      for (const amount of fundedSizes(
        tick,
        available.get(tick.asset) ?? 0n,
        available.get(tick.quote) ?? 0n,
        MAX_AMOUNT,
        0n,
      ).slice(0, 2)) {
        const cost = quotePrincipal(amount, tick.priceX128);
        const funding =
          (available.get(tick.quote) ?? 0n) >= cost
            ? ([tick.quote, cost] as const)
            : (available.get(tick.asset) ?? 0n) >= swapAssetOut(amount)
              ? ([tick.asset, swapAssetOut(amount)] as const)
              : undefined;
        if (!funding) continue;
        const candidate = await quoteResolverCandidate(
          tick,
          amount,
          ...funding,
          deadline,
          async (tokenIn, tokenOut, value, expiry) => {
            const request = {
              chainId,
              tokenIn,
              tokenOut,
              amount: String(value),
              swapper: target,
              slippage,
              deadline: expiry,
            };
            // YieldResolver bounds each route with single-token approvals and balance checks.
            return uniswap.quote(request);
          },
        ).catch((error: unknown) => {
          if (error instanceof SwapError && [404, 422].includes(error.status))
            return undefined;
          throw error;
        });
        if (candidate) {
          candidates.push(candidate);
          break;
        }
      }
    }
    if (!candidates.length)
      throw new Error(
        "No profitable Resolver opportunity at the selected ticks",
      );
    const { accountingToken, accountingDecimals, wrappedNative } =
      resolverChainConfig[chainId];
    const valueInAccounting = async (token: Address, value: bigint) => {
      if (isAddressEqual(token, accountingToken)) return value;
      const quote = await uniswap.price({
        chainId,
        tokenIn: token,
        tokenOut: accountingToken,
        amount: String(value),
        swapper: target,
        slippage,
      });
      return BigInt(quote.minimumAmountOut);
    };
    const grossByToken = new Map<Address, bigint>();
    for (const { surplusToken, surplus } of candidates)
      grossByToken.set(
        surplusToken,
        (grossByToken.get(surplusToken) ?? 0n) + surplus,
      );
    const [gasUnitUsd, gross, simulation, fees] = await Promise.all([
      valueInAccounting(wrappedNative, resolverGasUnit),
      Promise.all(
        [...grossByToken].map(([token, surplus]) =>
          valueInAccounting(token, surplus),
        ),
      ),
      simulateResolver(client, target, account, account, candidates),
      client.estimateFeesPerGas(),
      verifyResolverLiquidity(
        client,
        flashSource,
        candidates.map(({ order }) => order),
      ),
    ]);
    const profit = {
      grossUsd: String(gross.reduce((sum, value) => sum + value, 0n)),
      minimumNetUsd: String(
        tokenAmount(input.minProfitUsd ?? "0.10", accountingDecimals),
      ),
      gasUnitUsd: String(gasUnitUsd),
      bitmap: String(simulation.bitmap),
      simulationGas: String(simulation.gas),
    };
    const net = resolverNetProfit(profit, simulation.gas * fees.maxFeePerGas);
    const data = encodeFunctionData({
      abi: resolverAbi,
      functionName: "execute",
      args: simulation.args,
    });
    if (data.length > 2 + RESOLVER_CALLDATA_LIMIT * 2)
      throw new Error("Resolve fewer ticks to fit the execution confirmation");
    const tick = ticks.find(({ id }) => id === candidates[0].order.tickId)!;
    return {
      plan: {
        chainId,
        dataSuffix: DATA_SUFFIX[chainId],
        account,
        calls: [{ to: target, data, value: "0" }],
      },
      operation: Operation.Resolve,
      market: {
        asset: await this.token(tick.asset),
        quote: await this.token(tick.quote),
      },
      blockNumber: String(blockNumber),
      timestamp: String(timestamp),
      expiresAt: Math.min(
        deadline * 1000,
        ...candidates.map(({ quotedAt }) => quotedAt + 40_000),
      ),
      resolverProfit: profit,
      execution: {
        atomicBatchRecommended: false,
        approvalCalls: 0,
        protocolCallsAtomic: false,
        steps: [
          "The Resolver isolates each order. Inspect per-tick receipt events for partial successes.",
        ],
      },
      details: jsonSafe({
        profitRecipient: account,
        accountingToken,
        grossProfitUsd: formatUnits(
          BigInt(profit.grossUsd),
          accountingDecimals,
        ),
        estimatedNetProfitUsd: formatUnits(net, accountingDecimals),
        minimumProfitUsd: formatUnits(
          BigInt(profit.minimumNetUsd),
          accountingDecimals,
        ),
        deadline,
        orders: candidates.map(({ order }) => ({
          tickId: order.tickId,
          amount: order.amount,
          flashToken: order.flashToken,
          flashAmount: order.flashAmount,
        })),
      }),
    };
  }

  async uniswapPrice(
    a: Address,
    b: Address,
    apiKey: string,
    options: SkillsOptions,
  ) {
    if (!apiKey || !registry.getMarket(this.network.id, a, b))
      throw new Error("Uniswap reference price unavailable for this market");
    const chainId = this.network.chain.id;
    const metadataRequest = options.tokenMetadata
      ? options.tokenMetadata(chainId, [a, b])
      : dataOperations(options).tokens({ chainId, addresses: [a, b] });
    const [tokens, metadata] = await Promise.all([
      Promise.all([this.token(a), this.token(b)]),
      metadataRequest.catch(() => undefined),
    ]);
    const [token0, token1] = enrichReferenceTokens(
      tokens,
      parseReferenceMetadata(metadata, chainId),
    );
    return uniswapReference(
      new UniswapClient({ apiKey }),
      chainId,
      token0,
      token1,
      this.sdk.address,
    );
  }

  async reference(
    input: Pick<ParsedInput<"price">, "baseTick" | "referencePrice">,
    a: Address,
    b: Address,
    options: SkillsOptions,
  ): Promise<PriceReference> {
    const { baseTick, referencePrice } = input;
    if (baseTick === undefined && referencePrice === undefined) {
      try {
        const reference = options.referencePrice
          ? await options.referencePrice(this.sdk.chainId, a, b)
          : options.uniswapApiKey !== undefined
            ? await this.uniswapPrice(a, b, options.uniswapApiKey, options)
            : await publicReference(this.sdk.chainId, a, b);
        if (
          reference.source !== "uniswap" ||
          !isAddressEqual(reference.baseToken, a) ||
          !isAddressEqual(reference.quoteToken, b) ||
          !Number.isSafeInteger(reference.timestamp) ||
          reference.timestamp <= 0 ||
          !Number.isSafeInteger(reference.baseTick) ||
          reference.baseTick < MIN_TICK ||
          reference.baseTick > MAX_TICK ||
          reference.baseTick % PRODUCT_MARKET.stepTicks !== 0 ||
          decimalFraction(reference.referencePrice)[0] <= 0n
        )
          throw new Error("Invalid Uniswap reference");
        return reference;
      } catch {
        throw new Error(
          "Uniswap reference price unavailable. Specify baseTick or referencePrice.",
        );
      }
    }
    const [token0, token1] = await Promise.all([this.token(a), this.token(b)]);
    if (baseTick !== undefined) {
      return marketReference(this.network.chain.id, token0, token1, {
        baseTick,
        source: "explicit_base_tick",
      });
    }
    return marketReference(this.network.chain.id, token0, token1, {
      referencePrice: required(referencePrice, "referencePrice"),
      source: "explicit_reference_price",
    });
  }

  async tickDetails(tick: TickState) {
    const [asset, quote] = await Promise.all([
      this.token(tick.asset),
      this.token(tick.quote),
    ]);
    const [baseToken, quoteToken] = displayTokens({
      token0:
        asset.address.toLowerCase() < quote.address.toLowerCase()
          ? asset
          : quote,
      token1:
        asset.address.toLowerCase() < quote.address.toLowerCase()
          ? quote
          : asset,
    });
    const ask = asset.address === baseToken.address;
    return {
      asset,
      quote,
      baseToken,
      quoteToken,
      side: ask ? "ask" : "bid",
      priceQuotePerAsset: humanPrice(
        tick.priceX128,
        asset.decimals,
        quote.decimals,
      ),
      marketPrice: humanPrice(
        tick.priceX128,
        asset.decimals,
        quote.decimals,
        !ask,
      ),
      pairId: String(tick.pairId),
      durationDays: tick.durationDays.toString(),
      regularPrincipalX36: String(tick.regularPrincipalX36),
      linkedPrincipalX36: String(tick.linkedPrincipalX36),
      available: tokenAmountInfo(asset, tick.availableSupply),
      working: tokenAmountInfo(asset, (tick.workingSupply * UNIT - tick.exitWorkingX36) / UNIT),
      resolving: tokenAmountInfo(asset, tick.exitWorkingX36 / UNIT),
      marginalTermYieldPercent: marginalYieldPercent(tick) ?? null,
    };
  }

  async provide(
    input: Pick<
      ParsedInput<"prepare">,
      | "tickId"
      | "tokenA"
      | "tokenB"
      | "asset"
      | "price"
      | "durationDays"
      | "linked"
      | "amount"
    >,
    blockNumber: bigint,
  ) {
    const hasIdentity = [
      input.tokenA,
      input.tokenB,
      input.asset,
      input.price,
      input.durationDays,
    ].some((value) => value !== undefined);
    if (input.tickId !== undefined) {
      if (hasIdentity)
        throw new Error("Use tickId or specify a new Limit price and pair");
      const tickId = BigInt(input.tickId);
      const tick = await this.sdk.getTick(tickId, blockNumber);
      const details = await this.tickDetails(tick);
      const amount = units(
        required(input.amount, "amount"),
        details.asset,
        true,
      );
      return { action: { kind: "supply", tickId, amount, linked: input.linked ?? false } as const, details };
    }
    const { action, asset, quote } = await this.provideFromPrice(input);
    const { priceTick, durationDays } = action.initialize;
    const existing = await this.sdk
      .getTick(action.tickId, blockNumber)
      .catch((error: unknown) => {
        if (protocolErrorName(error) !== "NotFound") throw error;
        return undefined;
      });
    return {
      action,
      details: {
        ...(existing
          ? await this.tickDetails(existing)
          : { asset, quote, marginalTermYieldPercent: null }),
        priceTick,
        durationDays: String(durationDays),
        priceQuotePerAsset: humanPrice(
          priceAtTick(priceTick),
          asset.decimals,
          quote.decimals,
        ),
        existing: !!existing,
      },
    };
  }

  private async provideFromPrice(
    input: Pick<
      ParsedInput<"prepare">,
      "tokenA" | "tokenB" | "asset" | "price" | "durationDays" | "amount" | "linked"
    >,
  ) {
    const [tokenA, tokenB] = this.pair(
      required(input.tokenA, "tokenA"),
      required(input.tokenB, "tokenB"),
    );
    const assetAddress = required(input.asset, "asset").toLowerCase();
    if (assetAddress !== tokenA && assetAddress !== tokenB)
      throw new Error("Asset must be one of the pair's two tokens");
    const direction = assetAddress === tokenA ? 0 : 1;
    const [asset, quote] = await Promise.all([
      this.token(assetAddress),
      this.token(direction === 0 ? tokenB : tokenA),
    ]);
    const durationDays = input.durationDays ?? PRODUCT_MARKET.duration;
    const pairId = pairIdFor(tokenA, tokenB, PRODUCT_MARKET.stepTicks, durationDays);
    const { priceTick: baseTick } = snappedPrice(
      required(input.price, "price"),
      direction === 0 ? asset.decimals : quote.decimals,
      direction === 0 ? quote.decimals : asset.decimals,
      PRODUCT_MARKET.stepTicks,
      direction === 1,
    );
    const priceTick = direction === 0 ? baseTick : -baseTick;
    const tickId = tickIdFor(pairId, direction, priceTick);
    const amount = units(required(input.amount, "amount"), asset, true);
    const action = {
      kind: "supply",
      tickId,
      amount,
      linked: input.linked ?? false,
      initialize: { tokenA, tokenB, direction, priceTick, durationDays },
    } as const;
    return { action, asset, quote };
  }

  async grid(input: ParsedInput<"prepare">, account: Address) {
    checkOperationFields(input, ["tokenA", "tokenB", "asset", "durationDays", "prices", "amounts", "linked", "deadline"]);
    const prices = required(input.prices, "prices");
    const amounts = required(input.amounts, "amounts");
    if (prices.length !== amounts.length) throw new Error("Specify an amount for each grid price");
    const block = await this.sdk.publicClient.getBlock();
    const deadline = input.deadline === undefined
      ? block.timestamp + TRANSACTION_DEFAULTS.deadlineSeconds
      : BigInt(input.deadline);
    if (deadline <= block.timestamp) throw new Error("Deadline has passed");
    const levels = await Promise.all(prices.map((price, index) =>
      this.provideFromPrice({ ...input, price, amount: amounts[index] }),
    ));
    const actions = levels.map(({ action }) => ({ ...action, deadline, minOwnershipOut: 0n }));
    const prepared = await this.sdk.prepareGrid(actions, account);
    const { asset, quote } = levels[0];
    const requiredInput = tokenAmountInfo(asset, prepared.input.amount);
    return {
      operation: Operation.Grid,
      plan: { chainId: this.sdk.chainId, dataSuffix: DATA_SUFFIX[this.sdk.chainId], account, calls: prepared.walletCalls.map((call) => ({ ...call, value: "0" })) },
      blockNumber: String(prepared.blockNumber),
      timestamp: String(prepared.timestamp),
      market: { asset, quote },
      execution: {
        atomicBatchRecommended: prepared.walletCalls.length > 1, approvalCalls: prepared.walletCalls.length - 1,
        protocolCallsAtomic: true, steps: ["Simulate and submit all grid levels atomically."],
      },
      inputs: { required: requiredInput, approvalCap: requiredInput },
      details: jsonSafe({ levels: actions }),
    } satisfies PreparedTransaction;
  }

  async action(input: ParsedInput<"prepare">): Promise<EconomicAction> {
    const operation = input.operation;
    if (operation === Operation.MarketSwap || operation === Operation.Resolve || operation === Operation.Grid)
      throw new Error("This operation uses a separate execution plan");
    const allowed: Record<typeof operation, readonly string[]> = {
      provide: [
        "tickId",
        "tokenA",
        "tokenB",
        "asset",
        "price",
        "durationDays",
        "amount", "linked", "minOwnershipOut", "deadline",
      ],
      rent: ["tickId", "amount", "maxFullTermYieldAsset", "deadline"],
      swap: ["tickId", "amount", "maxQuoteIn", "minAssetOut", "deadline"],
      repay: ["positionId", "amount", "maxYieldAsset"],
      withdraw: ["tickId", "amount", "shares", "linked", "minAssetOut", "minQuoteOut", "deadline"],
      close: ["positionId"],
      collect: ["tickId", "linked"],
      settle: ["tickId"],
    };
    checkOperationFields(input, allowed[operation]);
    const block = await this.sdk.publicClient.getBlock();
    const expires = input.deadline === undefined
      ? block.timestamp + TRANSACTION_DEFAULTS.deadlineSeconds
      : BigInt(input.deadline);
    if (expires <= block.timestamp)
      throw new Error("Deadline has passed. Re-quote and choose a future deadline.");
    if (input.operation === Operation.Provide)
      return { ...(await this.provide(input, block.number)).action, deadline: expires,
        minOwnershipOut: BigInt(input.minOwnershipOut ?? "0") };
    if (
      input.operation === Operation.Repay ||
      input.operation === Operation.Close
    ) {
      const positionId = BigInt(required(input.positionId, "positionId"));
      const position = await this.sdk.getUsePosition(positionId, block.number);
      if (input.operation === Operation.Close) {
        if (block.timestamp < position.maturity)
          throw new Error("The rental can be closed at or after maturity");
        return { kind: "close", positionId };
      }
      if (position.user.toLowerCase() !== input.account?.toLowerCase())
        throw new Error("Use the rental owner's address to Repay");
      const asset = await this.token(
        (await this.sdk.getTick(position.tickId, block.number)).asset,
      );
      return {
        kind: "repay",
        positionId,
        amount: input.amount === undefined ? maxUint256 : units(input.amount, asset, true),
        maxYieldAsset: units(
          required(input.maxYieldAsset, "maxYieldAsset"),
          asset,
        ),
      };
    }
    const tickId = BigInt(required(input.tickId, "tickId"));
    if (input.operation === Operation.Collect)
      return { kind: "collect", tickId, linked: input.linked ?? false };
    if (input.operation === Operation.Settle) return { kind: "settle", tickId };
    const tick = await this.sdk.getTick(tickId, block.number);
    const asset = await this.token(tick.asset);
    const amount = input.operation === Operation.Withdraw && input.linked
      ? BigInt(required(input.shares, "shares"))
      : units(required(input.amount, "amount"), asset, true);
    if (input.shares !== undefined && (!input.linked || input.amount !== undefined))
      throw new Error("Specify a raw share amount for Linked Withdraw");
    switch (operation) {
      case Operation.Rent:
        return {
          kind: "use",
          tickId,
          amount,
          deadline: expires,
          maxFullTermYieldAsset: units(
            required(input.maxFullTermYieldAsset, "maxFullTermYieldAsset"),
            asset,
          ),
        };
      case Operation.Swap:
        return {
          kind: "swap",
          tickId,
          amount,
          deadline: expires,
          minAssetOut: input.minAssetOut === undefined ? swapAssetOut(amount) : units(input.minAssetOut, asset),
          maxQuoteIn: units(
            required(input.maxQuoteIn, "maxQuoteIn"),
            await this.token(tick.quote),
          ),
        };
      case Operation.Withdraw:
        return {
          kind: "withdraw",
          tickId,
          amount,
          deadline: expires,
          linked: input.linked ?? false,
          minAssetOut: units(input.minAssetOut ?? "0", asset),
          minQuoteOut: units(input.minQuoteOut ?? "0", await this.token(tick.quote)),
        };
    }
    throw new Error("Unsupported protocol operation");
  }

  async quote(input: ParsedInput<"quote">) {
    const block = await this.sdk.publicClient.getBlock();
    const snapshot = {
      operation: input.operation,
      blockNumber: block.number.toString(),
      timestamp: block.timestamp.toString(),
    };
    if (input.operation === Operation.Provide) {
      const { action, details } = await this.provide(input, block.number);
      return {
        ...snapshot,
        ...details,
        tickId: action.tickId.toString(),
        requiredInput: tokenAmountInfo(details.asset, action.amount),
        yieldNote:
          "Provider yield depends on subsequent usage, vesting and settlement.",
      };
    }
    if (input.operation === Operation.Repay) {
      const positionId = BigInt(required(input.positionId, "positionId"));
      const position = await this.sdk.getUsePosition(positionId, block.number);
      const details = await this.tickDetails(
        await this.sdk.getTick(position.tickId, block.number),
      );
      const requested = input.amount === undefined ? position.assetAmount : units(input.amount, details.asset, true);
      const amount = requested < position.assetAmount ? requested : position.assetAmount;
      const requirement = await this.sdk.requiredInput({
        kind: "repay", positionId, amount, maxYieldAsset: position.fullTermYieldAsset,
      }, block);
      const resulting = required(requirement, "repayment requirements");
      return {
        ...snapshot,
        positionId: String(positionId),
        ...details,
        maturity: String(position.maturity),
        requiredInput: tokenAmountInfo(details.asset, resulting.amount),
        accruedYield: tokenAmountInfo(
          details.asset,
          resulting.amount - amount,
        ),
        maximumAccrual: tokenAmountInfo(
          details.asset,
          position.fullTermYieldAsset,
        ),
        unlockedQuote: tokenAmountInfo(details.quote, position.quotePrincipal * amount / position.assetAmount),
      };
    }
    const tickId = BigInt(required(input.tickId, "tickId"));
    const tick = await this.sdk.getTick(tickId, block.number);
    const details = await this.tickDetails(tick);
    const amount = units(required(input.amount, "amount"), details.asset, true);
    if (amount > tick.availableSupply)
      throw new Error("Amount exceeds available liquidity at this tick");
    if (input.operation === Operation.Swap) {
      const [swap, pendingSettlement] = await this.sdk.quoteSwap(tickId, amount, block.number);
      return {
        ...snapshot, ...details, tickId: String(tickId), pendingSettlement,
        requiredInput: tokenAmountInfo(details.quote, swap.quoteIn),
        expectedOutput: tokenAmountInfo(details.asset, swap.assetOut),
        takerFee: tokenAmountInfo(details.asset, swap.takerFee),
      };
    }
    const [principal, fullYield] = await this.sdk.quoteUse(tickId, amount, block.number);
    return {
      ...snapshot, ...details, tickId: String(tickId),
      requiredInput: tokenAmountInfo(details.quote, principal),
      expectedOutput: tokenAmountInfo(details.asset, amount),
      estimatedMaturity: String(block.timestamp + tick.durationDays * 86400n),
      fullTermYield: tokenAmountInfo(details.asset, fullYield),
      fullTermRepayment: tokenAmountInfo(details.asset, amount + fullYield),
    };
  }
}

export function createSkills(options: SkillsOptions = {}) {
  const reader = async (chain: string) => {
    const market = new MarketReader(chain, options);
    if ((await market.sdk.publicClient.getChainId()) !== market.sdk.chainId)
      throw new Error(
        `The RPC endpoint is not connected to ${market.network.name}`,
      );
    return market;
  };
  const sender = (account?: Address) => {
    const address = getAddress(
      required(account ?? options.account, "account").toLowerCase(),
    );
    if (address === zeroAddress) throw new Error("Specify a nonzero account");
    return address;
  };

  const api = {
    protocol: (_input: CommandInput<"protocol"> = {}) => protocolInfo,
    networks: (_input: CommandInput<"networks"> = {}) => ({
      networks: networks.map(({ id, slug, name, chain }) => ({
        id,
        slug,
        name,
        chainId: chain.id,
        deployment: deploymentFor(id),
      })),
    }),
    ...dataOperations(options),
    async markets(input: CommandInput<"markets"> = {}) {
      const { chain, token, offset, limit } =
        commandInputs.markets.parse(input);
      const r = await reader(chain);
      const list = token
        ? registry.getMarketsByToken(r.network.id, token)
        : registry.getMarkets(r.network.id);
      const markets = await Promise.all(
        list.slice(offset, offset + limit).map(async (market) => {
          const tokens = await Promise.allSettled([
            r.token(market.token0.address as Address),
            r.token(market.token1.address as Address),
          ]);
          const [a, b] = tokens;
          return {
            key: market.key,
            token0: market.token0.address,
            token1: market.token1.address,
            display:
              a.status === "fulfilled" && b.status === "fulfilled"
                ? displayTokens({ token0: a.value, token1: b.value })
                : null,
            defaultDurationDays: Number(market.defaultDuration),
            stepTicks: market.stepTicks,
            tags: market.tags?.map(String) ?? [],
          };
        }),
      );
      return {
        chainId: r.sdk.chainId,
        total: list.length,
        offset,
        nextOffset: offset + limit < list.length ? offset + limit : null,
        markets,
      };
    },
    async price(input: CommandInput<"price">) {
      const request = commandInputs.price.parse(input);
      const r = await reader(request.chain);
      const [a, b] = r.pair(request.tokenA, request.tokenB);
      return r.reference(request, a, b, options);
    },
    async book(input: CommandInput<"book">) {
      const request = commandInputs.book.parse(input);
      const { chain, tokenA, tokenB, durationDays, radius } = request;
      const r = await reader(chain);
      const [a, b] = r.pair(tokenA, tokenB);
      const reference = await r.reference(request, a, b, options);
      const stepTicks = PRODUCT_MARKET.stepTicks;
      const pairId = pairIdFor(a, b, stepTicks, durationDays);
      const data = await r.sdk.discover(pairId, {
        baseTick: reference.baseTick,
        radius,
      });
      const levels = await Promise.all(
        data.reads
          .flatMap((read) => (read.status === "exists" ? [read.tick] : []))
          .map(async (tick) => ({
            tickId: String(tick.id),
            direction: Number(tick.direction),
            priceTick: tick.priceTick,
            ...(await r.tickDetails(tick.state)),
          })),
      );
      return {
        chainId: r.sdk.chainId,
        pairId: String(pairId),
        market: `${a}:${b}`,
        blockNumber: String(data.blockNumber),
        reference,
        window: {
          baseTick: reference.baseTick,
          stepTicks,
          radius,
          durationDays,
          checked: data.reads.length,
          complete: data.complete,
        },
        missing: data.reads.filter((read) => read.status === "missing").length,
        failed: data.reads
          .filter((read) => read.status === "failed")
          .map(({ identity }) => String(identity.id)),
        bids: levels.filter((level) => level.side === "bid"),
        asks: levels.filter((level) => level.side === "ask"),
        scope:
          "The window covers only the selected duration and price grid. Supply outside this window may exist.",
      };
    },
    async balances(input: CommandInput<"balances"> = {}) {
      const { chain, account, tokens } = commandInputs.balances.parse(input);
      const r = await reader(chain);
      const owner = sender(account);
      const selected = [
        ...new Set(tokens.map((token) => token.toLowerCase() as Address)),
      ];
      const [native, erc20] = await Promise.all([
        r.sdk.publicClient.getBalance({ address: owner }),
        Promise.all(
          selected.map(async (address) => {
            const [token, balance] = await Promise.all([
              r.token(address),
              r.sdk.balance(address, owner),
            ]);
            return tokenAmountInfo(token, balance);
          }),
        ),
      ]);
      return {
        chainId: r.sdk.chainId,
        account: owner,
        native: tokenAmountInfo(
          {
            address: zeroAddress,
            ...r.network.chain.nativeCurrency,
            listed: true,
          },
          native,
        ),
        tokens: erc20,
      };
    },
    async portfolio(input: CommandInput<"portfolio"> = {}) {
      const { chain, account, offset, limit, blockNumber } =
        commandInputs.portfolio.parse(input);
      const r = await reader(chain);
      const owner = sender(account);
      const page = await r.sdk.portfolio(
        owner,
        offset,
        limit,
        blockNumber === undefined ? undefined : BigInt(blockNumber),
      );
      const [provides, rentals] = await Promise.all([
        Promise.all(
          page.providers.map(async ({ tickId, linked, position, tick }) => {
            const details = await r.tickDetails(tick);
            return {
              tickId: String(tickId),
              ...details,
              linked,
              ...providerAmounts(position),
            };
          }),
        ),
        Promise.all(
          page.uses.map(async ({ positionId, position, tick }) => {
            const details = await r.tickDetails(tick);
            const matured = page.timestamp >= position.maturity;
            const repay = matured
              ? undefined
              : await r.sdk.requiredInput(
                  {
                    kind: "repay",
                    positionId,
                    amount: position.assetAmount,
                    maxYieldAsset: position.fullTermYieldAsset,
                  },
                  { number: page.blockNumber, timestamp: page.timestamp },
                );
            return {
              positionId: String(positionId),
              tickId: String(position.tickId),
              ...details,
              openedAt: String(position.openedAt),
              maturity: String(position.maturity),
              status: matured ? "matured" : "repayable",
              receivedAsset: tokenAmountInfo(
                details.asset,
                position.assetAmount,
              ),
              lockedQuote: tokenAmountInfo(
                details.quote,
                position.quotePrincipal,
              ),
              fullTermYield: tokenAmountInfo(
                details.asset,
                position.fullTermYieldAsset,
              ),
              repaymentNow: repay
                ? tokenAmountInfo(details.asset, repay.amount)
                : null,
              nextAction: matured ? Operation.Close : Operation.Repay,
            };
          }),
        ),
      ]);
      return {
        account: owner,
        chainId: r.sdk.chainId,
        blockNumber: String(page.blockNumber),
        timestamp: String(page.timestamp),
        nextOffset: page.hasMore ? offset + limit : null,
        provides,
        rentals,
        groups: groupPortfolio(page).map(({ pairId, regular, linked, rentals }) => ({
          pairId: String(pairId), regular: regular.map(String), linked: linked.map(String), rentals: rentals.map(String),
        })),
      };
    },
    async quote(input: CommandInput<"quote">) {
      const request = commandInputs.quote.parse(input);
      const r = await reader(request.chain);
      if (request.operation === Operation.MarketSwap)
        return r.marketSwap(
          request,
          sender(request.account),
          options.uniswapApiKey,
          false,
        );
      if (request.operation === Operation.Resolve) {
        const { plan, ...quote } = await r.resolve(
          request,
          sender(request.account),
          options,
        );
        return quote;
      }
      return r.quote(request);
    },
    async prepare(
      input: CommandInput<"prepare">,
    ): Promise<PreparedTransaction> {
      const request = commandInputs.prepare.parse(input);
      const r = await reader(request.chain);
      const account = sender(request.account);
      if (request.operation === Operation.MarketSwap) {
        const prepared = await r.marketSwap(
          request,
          account,
          options.uniswapApiKey,
          true,
        );
        if ("plan" in prepared && prepared.plan) return prepared;
        throw new Error("Market swap plan unavailable");
      }
      if (request.operation === Operation.Resolve)
        return r.resolve(request, account, options);
      if (request.operation === Operation.Grid) return r.grid(request, account);
      const action = await r.action({ ...request, account });
      const prepared = await r.sdk.prepareWalletCalls(action, account);
      const approvalCalls = prepared.walletCalls.length - 1;
      const token = prepared.input && (await r.token(prepared.input.token));
      let market: PreparedTransaction["market"];
      if (action.kind === "supply" && action.initialize) {
        const { tokenA, tokenB, direction } = action.initialize;
        market = {
          asset: await r.token(direction === 0 ? tokenA : tokenB),
          quote: await r.token(direction === 0 ? tokenB : tokenA),
        };
      } else {
        const tickId =
          "tickId" in action
            ? action.tickId
            : "positionId" in action
              ? (
                  await r.sdk.getUsePosition(
                    action.positionId,
                    prepared.blockNumber,
                  )
                ).tickId
              : undefined;
        const tick = await r.sdk.getTick(
          required(tickId, "tick ID"),
          prepared.blockNumber,
        );
        market = {
          asset: await r.token(tick.asset),
          quote: await r.token(tick.quote),
        };
      }
      const detail =
        action.kind === "supply" && action.initialize
          ? {
              priceQuotePerAsset: humanPrice(
                priceAtTick(action.initialize.priceTick),
                market.asset.decimals,
                market.quote.decimals,
              ),
              ...action,
            }
          : action;
      return {
        plan: {
          chainId: r.sdk.chainId,
          dataSuffix: DATA_SUFFIX[r.sdk.chainId],
          account,
          calls: prepared.walletCalls.map((call) => ({ ...call, value: "0" })),
        },
        operation: request.operation,
        blockNumber: String(prepared.blockNumber),
        timestamp: String(prepared.timestamp),
        market,
        execution: {
          atomicBatchRecommended: approvalCalls > 0,
          approvalCalls,
          protocolCallsAtomic: true,
          steps: approvalCalls
            ? [
                "An atomic wallet batch executes approvals and the protocol call together.",
                "Otherwise send approvals in listed order, confirm them, refresh preparation and simulate before submitting the protocol call.",
              ]
            : [
                "Submit the protocol call as one transaction. Any nested protocol initialization is atomic.",
              ],
        },
        inputs:
          prepared.input && token
            ? {
                required: tokenAmountInfo(token, prepared.input.amount),
                approvalCap: tokenAmountInfo(
                  token,
                  prepared.input.allowanceAmount,
                ),
              }
            : undefined,
        details: jsonSafe(detail),
      };
    },
    async simulate(input: CommandInput<"simulate">): Promise<Json> {
      const { atomic, ...request } = commandInputs.simulate.parse(input);
      const r = await reader(request.chain);
      const account = sender(request.account);
      if (request.operation === Operation.MarketSwap || request.operation === Operation.Grid) {
        const prepared = await api.prepare(request);
        const simulation = await r.sdk.publicClient.simulateCalls({
          account,
          calls: prepared.plan.calls.map(({ to, data, value }) => ({
            to,
            data,
            value: BigInt(value),
          })),
        });
        if (simulation.results.some(({ status }) => status === "failure"))
          throw new Error("Atomic transaction simulation reverted");
        return jsonSafe({ status: "simulated", ...prepared });
      }
      if (request.operation === Operation.Resolve) {
        const prepared = await r.resolve(request, account, options);
        return jsonSafe({ status: "simulated", ...prepared });
      }
      const action = await r.action({ ...request, account });
      const result = await r.sdk.preview(action, account, { atomic });
      const { plan, walletCalls, ...preview } = result;
      const tick = preview.tick ? await r.tickDetails(preview.tick) : undefined;
      const output = tick && {
        market: tick,
        provider:
          preview.provider &&
          providerAmounts(preview.provider),
        swap: preview.swap && {
          input: tokenAmountInfo(tick.quote, preview.swap[0]),
          output: tokenAmountInfo(tick.asset, preview.swap[1]),
          fee: tokenAmountInfo(tick.asset, action.kind === "swap" ? action.amount - preview.swap[1] : 0n),
        },
        rent: action.kind === "use" && preview.position && {
          receivedAsset: tokenAmountInfo(
            tick.asset,
            preview.position.assetAmount,
          ),
          lockedQuote: tokenAmountInfo(
            tick.quote,
            preview.position.quotePrincipal,
          ),
          fullTermYield: tokenAmountInfo(
            tick.asset,
            preview.position.fullTermYieldAsset,
          ),
          maturity: String(preview.position.maturity),
        },
        repay: preview.repay && {
          input: tokenAmountInfo(tick.asset, preview.repay[0]),
          unlockedQuote: tokenAmountInfo(
            tick.quote,
            preview.repay[1],
          ),
        },
        withdraw: preview.withdraw && {
          assetOut: tokenAmountInfo(tick.asset, preview.withdraw[0]),
          quoteOut: tokenAmountInfo(tick.quote, preview.withdraw[1]),
        },
        collect: preview.collect && {
          assetOut: tokenAmountInfo(tick.asset, preview.collect[0]),
          quoteOut: tokenAmountInfo(tick.quote, preview.collect[1]),
        },
      };
      return jsonSafe({
        ...preview,
        display: output,
        status: "simulated",
        approvalsIncluded: atomic,
        plan: {
          chainId: r.sdk.chainId,
          dataSuffix: DATA_SUFFIX[r.sdk.chainId],
          account,
          calls: (
            walletCalls ?? [
              {
                to: r.sdk.address,
                data: encodeFunctionData({
                  abi: protocolAbi,
                  functionName: "multicall",
                  args: [plan.calls],
                }),
              },
            ]
          ).map((call) => ({ to: call.to, data: call.data, value: "0" })),
        },
      });
    },
    async multiply(input: CommandInput<"multiply">) {
      const request = commandInputs.multiply.parse(input);
      const r = await reader(request.chain);
      const owner = sender(request.account);
      const market = multiplyMarket(r.network.slug, request.token);
      const client = new MultiplyClient(r.sdk, market, (swap) => {
        if (!options.uniswapApiKey) throw new Error("Uniswap API configuration is required for Multiply");
        return new UniswapClient({ apiKey: options.uniswapApiKey }).quote(swap);
      });
      if (request.action === "state") {
        const { block, ...state } = await client.readMultiply(owner);
        return jsonSafe({ ...state, blockNumber: block.number, timestamp: block.timestamp });
      }
      const [asset, quote] = await Promise.all([r.token(market.token), r.token(market.quoteToken)]);
      if (!asset.listed || !quote.listed) throw new Error("Multiply requires a listed market");
      const prepareOpen = async () => {
        const [a, b] = r.pair(market.token, market.quoteToken);
        const { baseTick } = await r.reference(request, a, b, options);
        return client.prepareOpen({
          owner,
          side: required(request.side, "side"),
          amount: units(request.amount ?? "0", quote),
          multiplier: required(request.multiplier, "multiplier"),
        }, { baseTick, stepTicks: PRODUCT_MARKET.stepTicks });
      };
      const plan = request.action === "open" ? await prepareOpen() : await client.prepareClose(owner);
      const calls = await client.prepareAtomicSubmission(plan);
      return jsonSafe({
        kind: plan.kind,
        account: owner,
        chainId: market.chainId,
        dataSuffix: DATA_SUFFIX[market.chainId],
        positionAccount: plan.state.account,
        deadline: plan.kind === "recover" ? plan.deadline : plan.order.deadline,
        simulation: plan.simulation,
        calls,
      });
    },
    async flash(input: CommandInput<"flash">) {
      const request = commandInputs.flash.parse(input);
      const r = await reader(request.chain);
      const token = await r.token(request.token);
      const amount = units(request.amount, token, true);
      const blockNumber = await r.sdk.publicClient.getBlockNumber();
      const code = await r.sdk.publicClient.getCode({ address: request.callback, blockNumber });
      if (!code) throw new Error("Flash requires a deployed callback contract");
      const data = flashData(request.token, amount, request.data);
      await r.sdk.publicClient.call({ account: request.callback, to: r.sdk.address, data, blockNumber });
      return {
        chainId: r.sdk.chainId, blockNumber: String(blockNumber), callback: request.callback,
        call: { to: r.sdk.address, data, value: "0" },
        fee: tokenAmountInfo(token, flashFee(amount)),
        payback: tokenAmountInfo(token, amount + flashFee(amount)),
      };
    },
    async status(input: CommandInput<"status">): Promise<Json> {
      const {
        chain,
        hash: transactionHash,
        userOperationHash,
      } = commandInputs.status.parse(input);
      const r = await reader(chain);
      if (userOperationHash) {
        const network = getNetwork(chain).chain;
        const bundler =
          options.bundler?.(network) ??
          createBundlerClient({
            ...viemNetworkConfig(network),
            transport: http(
              options.bundlerRpcUrl ?? publicBundlerUrl(network.id),
              {
                retryCount: 0,
                timeout: RPC_TIMEOUT_MS,
              },
            ),
          });
        const [chainId, entryPoints] = await Promise.all([
          bundler.getChainId(),
          bundler.getSupportedEntryPoints(),
        ]);
        if (chainId !== network.id)
          throw new Error(`The bundler must be connected to ${network.name}`);
        if (
          !entryPoints.some((address) =>
            isAddressEqual(address, entryPoint07Address),
          )
        )
          throw new Error("The bundler must support EntryPoint v0.7");
        try {
          const receipt = await bundler.getUserOperationReceipt({
            hash: userOperationHash,
          });
          if (!isAddressEqual(receipt.entryPoint, entryPoint07Address))
            throw new Error("The UserOperation did not use EntryPoint v0.7");
          return jsonSafe({
            userOperationHash,
            transactionHash: receipt.receipt.transactionHash,
            chainId: network.id,
            status: receipt.success ? "confirmed" : "reverted",
            receipt,
            events: parseEventLogs({
              abi: protocolAbi,
              strict: true,
              logs: receipt.logs.filter(
                ({ address }) =>
                  address.toLowerCase() === r.sdk.address.toLowerCase(),
              ),
            }).map(({ eventName, args }) => ({ eventName, args })),
            ...resolverReceipt(receipt.logs, network.id),
          });
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.name !== "UserOperationReceiptNotFoundError"
          )
            throw error;
          try {
            const operation = await bundler.getUserOperation({
              hash: userOperationHash,
            });
            if (!isAddressEqual(operation.entryPoint, entryPoint07Address))
              throw new Error("The UserOperation did not use EntryPoint v0.7");
            return jsonSafe({
              userOperationHash,
              transactionHash: operation.transactionHash,
              chainId: network.id,
              status: operation.transactionHash ? "receipt_pending" : "pending",
            });
          } catch (missing) {
            if (
              !(missing instanceof Error) ||
              missing.name !== "UserOperationNotFoundError"
            )
              throw missing;
            return { userOperationHash, chainId: network.id, status: "unknown" };
          }
        }
      }
      const hash = required(transactionHash, "hash");
      const client = r.sdk.publicClient;
      const receipt = await client
        .getTransactionReceipt({ hash })
        .catch((error: unknown) => {
          if (
            error instanceof Error &&
            error.name === "TransactionReceiptNotFoundError"
          )
            return null;
          throw error;
        });
      if (!receipt) {
        try {
          const transaction = await client.getTransaction({ hash });
          return jsonSafe({
            hash,
            chainId: r.sdk.chainId,
            status:
              transaction.blockNumber === null ? "pending" : "receipt_pending",
          });
        } catch (error) {
          if (
            error instanceof Error &&
            error.name === "TransactionNotFoundError"
          )
            return jsonSafe({
              hash,
              chainId: r.sdk.chainId,
              status: "unknown",
            });
          throw error;
        }
      }
      const events = parseEventLogs({
        abi: protocolAbi,
        strict: true,
        logs: receipt.logs.filter(
          (log) => log.address.toLowerCase() === r.sdk.address.toLowerCase(),
        ),
      }).map(({ eventName, args }) => ({ eventName, args }));
      return jsonSafe({
        hash,
        chainId: r.sdk.chainId,
        status: receipt.status === "success" ? "confirmed" : "reverted",
        receipt: {
          blockNumber: receipt.blockNumber,
          blockHash: receipt.blockHash,
          from: receipt.from,
          to: receipt.to,
          gasUsed: receipt.gasUsed,
          effectiveGasPrice: receipt.effectiveGasPrice,
        },
        events,
        ...resolverReceipt(receipt.logs, r.sdk.chainId),
      });
    },
  };
  return api;
}
