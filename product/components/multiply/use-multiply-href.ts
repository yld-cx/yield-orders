"use client";

import { DEFAULT_NETWORK, multiplyNetwork } from "@yld-cx/sdk/ethereum";
import { displayTokens } from "@yld-cx/sdk/registry";
import { useMarkets } from "@/hooks/use-market";
import { MULTIPLY_PATH, multiplyPath } from "@/lib/multiply-route";
import type { parseMarketRoute } from "@/lib/registry";

export function useMultiplyHref(route?: ReturnType<typeof parseMarketRoute>) {
  const slug = route?.network.slug ?? DEFAULT_NETWORK;
  const [a, b] = route?.key.split(":") ?? [];
  const usd =
    route && multiplyNetwork(route.network.chain.id).usdToken.toLowerCase();
  const token = a === usd ? b : b === usd ? a : undefined;
  const [marketRead] = useMarkets(slug, route && !token ? [route.key] : []);
  const market = marketRead?.market;
  const asset = token ?? (market && displayTokens(market)[0].address);
  return asset ? multiplyPath(slug, asset) : MULTIPLY_PATH;
}
