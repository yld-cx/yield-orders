import {
  erc20Abi,
  isAddressEqual,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  MAX_AMOUNT,
  MAX_TRANSACTION_GAS,
  Q128,
  TRADE_FEE_DIVISOR,
} from "../constants.ts";
import { type SwapChain, type SwapQuoteResult } from "../uniswap/types.ts";

export const RESOLVER_BATCH_SIZE = 8;
export const RESOLVER_CALLDATA_LIMIT = 6_500;
import { swapNetwork, ROUTE_VERSION } from "../uniswap/config.ts";
import { resolverAbi, resolverDeployments } from "./resolver.generated.ts";

export { resolverAbi, resolverDeployments };

export function resolverDeploymentFor(chainId: number) {
  const chain =
    resolverDeployments.chains[
      String(chainId) as keyof typeof resolverDeployments.chains
    ];
  if (!chain || chain.deploymentBlock == null) return;
  const swap = swapNetwork(chainId);
  if (
    !swap ||
    !isAddressEqual(chain.router, swap.router) ||
    !isAddressEqual(chain.permit2, swap.permit2) ||
    resolverDeployments.routeVersion !== ROUTE_VERSION
  )
    throw new Error("Invalid YieldResolver deployment configuration");
  return {
    ...chain,
    resolver: resolverDeployments.address,
    resolverCodeHash: chain.runtimeCodeHash,
  };
}

export function swapAssetOut(amount: bigint) {
  return amount - amount / TRADE_FEE_DIVISOR;
}

export interface ResolverTick {
  id: bigint;
  asset: Address;
  quote: Address;
  priceX128: bigint;
  availableSupply: bigint;
}

export interface ResolverExecution {
  tickId: bigint;
  amount: bigint;
  flashToken: Address;
  flashAmount: bigint;
  deadline: bigint;
  preSwapData: Hex;
  postSwapData: Hex;
}
export interface ResolverCandidate {
  order: ResolverExecution;
  mode: number;
  surplusToken: Address;
  surplus: bigint;
  quotedAt: number;
  routeIds: string[];
}
export const resolverChainConfig: Record<
  SwapChain,
  {
    wrappedNative: Address;
    accountingToken: Address;
    accountingDecimals: number;
  }
> = {
  1: {
    wrappedNative: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    accountingToken: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    accountingDecimals: 6,
  },
  8453: {
    wrappedNative: "0x4200000000000000000000000000000000000006",
    accountingToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    accountingDecimals: 6,
  },
  4663: {
    wrappedNative: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
    accountingToken: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
    accountingDecimals: 6,
  },
};

export async function quoteResolverCandidate(
  tick: ResolverTick,
  amount: bigint,
  flashToken: Address,
  flashAmount: bigint,
  deadline: number,
  quoteLeg: (
    input: Address,
    output: Address,
    amount: bigint,
    deadline: number,
  ) => Promise<SwapQuoteResult>,
): Promise<ResolverCandidate | undefined> {
  const cost = quotePrincipal(amount, tick.priceX128);
  if (cost <= 0n || cost > MAX_AMOUNT) return;
  const mode =
    flashToken.toLowerCase() === tick.quote.toLowerCase()
      ? 0
      : flashToken.toLowerCase() === tick.asset.toLowerCase()
        ? 1
        : 2;
  const assetOut = swapAssetOut(amount);
  if (mode === 0) flashAmount = cost;
  if (mode === 1) flashAmount = assetOut;
  const pre =
    mode !== 0
      ? await quoteLeg(flashToken, tick.quote, flashAmount, deadline)
      : undefined;
  if (
    pre &&
    (pre.maximumAmountIn !== undefined || BigInt(pre.minimumAmountOut) < cost)
  )
    return;
  const post =
    mode !== 1
      ? await quoteLeg(tick.asset, flashToken, assetOut, deadline)
      : undefined;
  if (post?.maximumAmountIn !== undefined) return;
  const surplus =
    mode === 1
      ? BigInt(pre!.minimumAmountOut) - cost
      : BigInt(post!.minimumAmountOut) - flashAmount;
  if (surplus <= 0n) return;
  return {
    mode,
    surplusToken: mode === 1 ? tick.quote : flashToken,
    surplus,
    quotedAt: Math.min(pre?.quotedAt ?? Infinity, post?.quotedAt ?? Infinity),
    routeIds: [pre?.routeId, post?.routeId].filter((x): x is string => !!x),
    order: {
      tickId: tick.id,
      amount,
      flashToken,
      flashAmount,
      deadline: BigInt(deadline),
      preSwapData: pre?.transaction.data ?? "0x",
      postSwapData: post?.transaction.data ?? "0x",
    },
  };
}

export function expectedBitmap(length: number) {
  return (1n << BigInt(length)) - 1n;
}
export async function simulateResolver(
  client: PublicClient,
  resolver: Address,
  account: Address,
  to: Address,
  candidates: ResolverCandidate[],
) {
  if (
    !candidates.length ||
    candidates.some(
      (c) =>
        Date.now() - c.quotedAt > 40000 ||
        c.order.deadline * 1000n <= BigInt(Date.now() + 15000),
    )
  )
    throw new Error("StaleBatch");
  const args = [candidates.map((c) => c.order), to] as const;
  // Stay below the EVM transaction gas cap; every order still has its own
  // bounded self-call inside the resolver.
  const { gasLimit } = await client.getBlock();
  const ceiling =
    gasLimit < MAX_TRANSACTION_GAS ? gasLimit : MAX_TRANSACTION_GAS;
  const result = await client.simulateContract({
    address: resolver,
    abi: resolverAbi,
    functionName: "execute",
    args,
    account,
    gas: ceiling,
  });
  const bitmap = result.result as bigint;
  if (bitmap !== expectedBitmap(candidates.length))
    throw new Error("PartialSimulation");
  const estimate = await client.estimateContractGas({
    address: resolver,
    abi: resolverAbi,
    functionName: "execute",
    args,
    account,
    gas: ceiling,
  });
  if (estimate <= 0n) throw new Error("InvalidGasEstimate");
  let gas = (estimate * 120n + 99n) / 100n;
  if (gas > ceiling) gas = ceiling;
  // eth_estimateGas only requires a successful transaction. A batch that skips
  // later orders for low gas also succeeds, so verify the intended bitmap at
  // the actual submission limit. Each simulation stays an independent eth_call.
  while (candidates.length > 1 && gas < ceiling) {
    const check = await client.simulateContract({
      address: resolver,
      abi: resolverAbi,
      functionName: "execute",
      args,
      account,
      gas,
    });
    if (check.result === bitmap) break;
    gas = gas * 2n > ceiling ? ceiling : gas * 2n;
  }
  return { args, bitmap, gas };
}

export function sizes(available: bigint, cap: bigint) {
  const bounded = available < cap ? available : cap;
  const maximum = bounded < 10n ** 30n ? bounded : 10n ** 30n;
  return [
    ...new Set([100n, 50n, 25n, 10n].map((p) => (maximum * p) / 100n)),
  ].filter((n) => n > 0n && n <= 10n ** 30n);
}
export function fundedSizes(
  tick: { availableSupply: bigint; priceX128: bigint },
  assetLiquidity: bigint,
  quoteLiquidity: bigint,
  cap: bigint,
  bridgeQuoteLiquidity = 0n,
) {
  if (tick.priceX128 <= 0n) return [];
  const fundingQuote =
    quoteLiquidity > bridgeQuoteLiquidity
      ? quoteLiquidity
      : bridgeQuoteLiquidity;
  const quoteFunded = (fundingQuote << 128n) / tick.priceX128;
  const assetFunded =
    assetLiquidity + assetLiquidity / (TRADE_FEE_DIVISOR - 1n);
  const direct = assetFunded > quoteFunded ? assetFunded : quoteFunded;
  return sizes(tick.availableSupply, direct > cap ? cap : direct);
}
export function quotePrincipal(amount: bigint, priceX128: bigint) {
  return (amount * priceX128 + Q128 - 1n) >> 128n;
}

export async function verifyResolverLiquidity(
  client: PublicClient,
  morpho: Address,
  orders: readonly ResolverExecution[],
) {
  const tokens = [...new Set(orders.map(({ flashToken }) => flashToken))];
  const balances = await client.multicall({
    allowFailure: false,
    contracts: tokens.map((address) => ({
      address,
      abi: erc20Abi,
      functionName: "balanceOf" as const,
      args: [morpho] as const,
    })),
  });
  if (
    orders.some(
      ({ flashToken, flashAmount }) =>
        balances[tokens.indexOf(flashToken)] < flashAmount,
    )
  )
    throw new Error("Morpho flash loan liquidity changed");
}
