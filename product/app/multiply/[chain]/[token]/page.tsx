import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { PositionStrategy } from "@yld-cx/sdk";
import { getNetwork } from "@yld-cx/sdk/ethereum";
import { MultiplyScreen } from "@/components/multiply/multiply-screen";
import {
  multiplyTokenFallback,
  parseMultiplyRoute,
} from "@/lib/multiply-route";
import { strategyMetadata } from "@/lib/strategy-metadata";
import { fetchTokenMetadata } from "@/lib/token-metadata";

async function routeFor(
  params: PageProps<"/multiply/[chain]/[token]">["params"],
) {
  const { chain, token } = await params;
  try {
    return { ...parseMultiplyRoute(chain, token), chain, token };
  } catch {
    notFound();
  }
}

export async function generateMetadata({
  params,
}: PageProps<"/multiply/[chain]/[token]">): Promise<Metadata> {
  const { market, path } = await routeFor(params);
  const network = getNetwork(market.network);
  const [metadata] = await fetchTokenMetadata(network.id, [market.token]);
  const symbol =
    metadata?.status === "available"
      ? metadata.symbol
      : multiplyTokenFallback(market);
  return strategyMetadata(
    PositionStrategy.Multiply,
    path,
    symbol ? { name: symbol, network: network.name } : undefined,
    `${path}/og`,
  );
}

export default async function Page({
  params,
}: PageProps<"/multiply/[chain]/[token]">) {
  const { market, path, chain, token } = await routeFor(params);
  if (market.network !== chain || market.token.toLowerCase() !== token)
    permanentRedirect(path);
  return <MultiplyScreen key={path} market={market} />;
}
