import {
  DEFAULT_NETWORK,
  getNetwork,
  rangeMarket,
  resolverChainConfig,
  type NetworkSlug,
} from "@yld-cx/sdk/ethereum";
import { canonicalPair } from "@yld-cx/sdk/registry";
import type { Address } from "viem";
import { isNetworkSlug } from "@/lib/registry";
import { USD_ADDRESSES } from "@/lib/trending-markets";

export const RANGE_PATH = "/range";

export function rangePath(network: NetworkSlug, key?: string) {
  const params = new URLSearchParams({ network });
  if (key) params.set("market", key);
  return `${RANGE_PATH}?${params}`;
}

export function parseRangeMarket(
  network: NetworkSlug,
  pair: string | null | undefined,
) {
  const tokens = pair?.split(":");
  if (tokens?.length !== 2) return;
  const { id } = getNetwork(network);
  try {
    const [first, second] = canonicalPair(
      id,
      tokens[0],
      tokens[1],
    ) as readonly [Address, Address];
    return first === USD_ADDRESSES[id]?.toLowerCase()
      ? rangeMarket(network, second, first)
      : rangeMarket(network, first, second);
  } catch {
    return undefined;
  }
}

export function defaultRangeMarket(network: NetworkSlug) {
  const { chain, id } = getNetwork(network);
  return rangeMarket(
    network,
    resolverChainConfig[chain.id].wrappedNative,
    USD_ADDRESSES[id] as Address,
  );
}

export function resolveRangeMarket(
  network: string | null | undefined,
  pair: string | null | undefined,
  savedNetwork?: string,
) {
  const selected = network && isNetworkSlug(network) ? network : savedNetwork;
  const slug = selected && isNetworkSlug(selected) ? selected : DEFAULT_NETWORK;
  return parseRangeMarket(slug, pair) ?? defaultRangeMarket(slug);
}
