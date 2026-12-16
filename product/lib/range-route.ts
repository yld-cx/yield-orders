import {
  DEFAULT_NETWORK,
  getNetwork,
  rangeMarketForPair,
  resolverChainConfig,
  type NetworkSlug,
} from "@yld-cx/sdk/ethereum";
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
    return rangeMarketForPair(network, tokens[0], tokens[1], USD_ADDRESSES[id]);
  } catch {
    return undefined;
  }
}

export function defaultRangeMarket(network: NetworkSlug) {
  const { chain, id } = getNetwork(network);
  const usd = USD_ADDRESSES[id]!;
  return rangeMarketForPair(
    network,
    resolverChainConfig[chain.id].wrappedNative,
    usd,
    usd,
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
