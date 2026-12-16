import type { Metadata } from "next";
import { cookies } from "next/headers";
import { PositionStrategy } from "@yld-cx/sdk";
import { getNetwork } from "@yld-cx/sdk/ethereum";
import { RangeScreen } from "@/components/range/range-screen";
import { rangePath, resolveRangeMarket } from "@/lib/range-route";
import { strategyMetadata } from "@/lib/strategy-metadata";
import { fetchTokenMetadata } from "@/lib/token-metadata";

type RangePageProps = PageProps<"/range">;

async function resolveMarket(searchParams: RangePageProps["searchParams"]) {
  const params = await searchParams;
  const network = Array.isArray(params.network)
    ? params.network[0]
    : params.network;
  const pair = Array.isArray(params.market) ? params.market[0] : params.market;
  return resolveRangeMarket(
    network,
    pair,
    (await cookies()).get("yld.network")?.value,
  );
}

export async function generateMetadata({
  searchParams,
}: RangePageProps): Promise<Metadata> {
  const market = await resolveMarket(searchParams);

  const chain = getNetwork(market.network);
  const [asset, quote] = await fetchTokenMetadata(chain.id, [
    market.asset,
    market.quote,
  ]);
  const name =
    asset?.status === "available" && quote?.status === "available"
      ? { name: `${asset.symbol} / ${quote.symbol}`, network: chain.name }
      : undefined;
  return strategyMetadata(
    PositionStrategy.Range,
    rangePath(market.network, market.key),
    name,
  );
}

export default async function Page({ searchParams }: RangePageProps) {
  const market = await resolveMarket(searchParams);
  return <RangeScreen market={market} />;
}
