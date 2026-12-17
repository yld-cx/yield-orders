import { PositionStrategy, PRODUCT_MARKET } from "@yld-cx/sdk";
import {
  getNetwork,
  type MultiplyMarket,
  type MultiplySide,
} from "@yld-cx/sdk/ethereum";
import { pairKey } from "@yld-cx/sdk/registry";

export const QUERY_NAMES = {
  token: "token",
  tokenMetadata: "token-metadata",
  tokenDiscovery: "token-discovery",
  markets: "markets",
  pair: "pair",
  ticks: "ticks",
  quote: "quote",
  portfolio: "portfolio",
  deployment: "deployment",
  balance: "balance",
  assetTvl: "asset-tvl",
  agentWallets: "agent-wallets",
  agentWalletSigner: "agent-wallet-signer",
  agentWalletDeposit: "agent-wallet-deposit",
  multiplyPosition: "multiply-position",
  multiplyLiquidity: "multiply-liquidity",
  multiplyOpening: "multiply-opening",
  multiplyPlay: "multiply-play",
  multiplyClose: "multiply-close",
} as const;

type MultiplyMarketKey = Pick<
  MultiplyMarket,
  "chainId" | "key" | "positionIndex"
>;

function positionSuffix(positionIndex?: bigint) {
  return positionIndex ? ([positionIndex.toString()] as const) : [];
}

function canonicalKey(network: string, key: string) {
  if (!key) return key; // Disabled Open Market query while selecting tokens.
  const [a, b] = key.split(":");
  return pairKey(getNetwork(network).id, a, b);
}

export const queryKeys = {
  assetTvl: (network: string, asset: string) =>
    [
      QUERY_NAMES.assetTvl,
      getNetwork(network).id,
      asset.toLowerCase(),
    ] as const,
  markets: (network: string, tag: string) =>
    [QUERY_NAMES.markets, getNetwork(network).id, tag] as const,
  balance: (network: string, token: string, owner?: string) =>
    [
      QUERY_NAMES.balance,
      getNetwork(network).id,
      token.toLowerCase(),
      owner?.toLowerCase(),
    ] as const,
  agentWallets: (network: string, owner: string) =>
    [
      QUERY_NAMES.agentWallets,
      getNetwork(network).id,
      owner.toLowerCase(),
    ] as const,
  agentWalletSigner: (
    network: string,
    account: string,
    owner: string,
    blockNumber: bigint,
  ) =>
    [
      QUERY_NAMES.agentWalletSigner,
      getNetwork(network).id,
      account.toLowerCase(),
      owner.toLowerCase(),
      blockNumber.toString(),
    ] as const,
  agentWalletDeposit: (network: string, account: string) =>
    [
      QUERY_NAMES.agentWalletDeposit,
      getNetwork(network).id,
      account.toLowerCase(),
    ] as const,
  token: (network: string, address: string) =>
    [QUERY_NAMES.token, getNetwork(network).id, address.toLowerCase()] as const,
  tokenMetadata: (network: string, address: string) =>
    [
      QUERY_NAMES.tokenMetadata,
      getNetwork(network).id,
      address.toLowerCase(),
    ] as const,
  tokenDiscovery: (network: string) =>
    [QUERY_NAMES.tokenDiscovery, getNetwork(network).id] as const,
  pair: (network: string, key: string) =>
    [
      QUERY_NAMES.pair,
      getNetwork(network).id,
      canonicalKey(network, key),
    ] as const,
  ticks: (
    network: string,
    key: string,
    direction: 0 | 1,
    duration: typeof PRODUCT_MARKET.duration,
    stepTicks: number,
    canonicalTicks: readonly number[],
  ) =>
    [
      QUERY_NAMES.ticks,
      getNetwork(network).id,
      canonicalKey(network, key),
      direction,
      duration,
      stepTicks,
      canonicalTicks,
    ] as const,
  reference: (network: string, key: string) =>
    [
      "market-price",
      getNetwork(network).id,
      canonicalKey(network, key),
    ] as const,
  quote: (
    network: string,
    key: string,
    tickId: bigint | undefined,
    amount: bigint,
  ) =>
    [
      QUERY_NAMES.quote,
      getNetwork(network).id,
      canonicalKey(network, key),
      tickId?.toString(),
      amount.toString(),
    ] as const,
  rangePosition: (
    network: string,
    key: string,
    owner: string | undefined,
    index: bigint,
  ) =>
    [
      PositionStrategy.Range,
      getNetwork(network).id,
      key,
      owner?.toLowerCase(),
      index.toString(),
    ] as const,
  multiplyPosition: (
    { chainId, key, positionIndex }: MultiplyMarketKey,
    owner?: string,
  ) =>
    [
      QUERY_NAMES.multiplyPosition,
      chainId,
      key,
      owner,
      ...positionSuffix(positionIndex),
    ] as const,
  multiplyLiquidity: (
    { chainId, key }: MultiplyMarketKey,
    side: MultiplySide,
    baseTick?: number,
    stepTicks?: number,
  ) =>
    [
      QUERY_NAMES.multiplyLiquidity,
      chainId,
      key,
      side,
      baseTick,
      stepTicks,
    ] as const,
  multiplyOpening: (
    { chainId, key, positionIndex }: MultiplyMarketKey,
    owner: string | undefined,
    side: MultiplySide,
    amount: bigint | undefined,
    multiplier: number,
    block?: bigint,
    accountBlock?: bigint,
  ) =>
    [
      QUERY_NAMES.multiplyOpening,
      chainId,
      key,
      owner,
      side,
      amount?.toString(),
      multiplier,
      block?.toString(),
      accountBlock?.toString(),
      ...positionSuffix(positionIndex),
    ] as const,
  multiplyPlay: (
    { chainId, key, positionIndex }: MultiplyMarketKey,
    owner: string | undefined,
    startedAt?: number,
  ) =>
    [
      QUERY_NAMES.multiplyPlay,
      chainId,
      key,
      owner,
      startedAt,
      ...positionSuffix(positionIndex),
    ] as const,
  multiplyClose: (
    { chainId, key, positionIndex }: MultiplyMarketKey,
    owner?: string,
    nonce?: bigint,
    blockNumber?: bigint,
  ) =>
    [
      QUERY_NAMES.multiplyClose,
      chainId,
      key,
      owner,
      nonce?.toString(),
      blockNumber?.toString(),
      ...positionSuffix(positionIndex),
    ] as const,
  portfolio: (network: string, owner?: string) =>
    [
      QUERY_NAMES.portfolio,
      getNetwork(network).id,
      owner?.toLowerCase(),
    ] as const,
  deployment: (network: string) =>
    [QUERY_NAMES.deployment, getNetwork(network).id] as const,
};
