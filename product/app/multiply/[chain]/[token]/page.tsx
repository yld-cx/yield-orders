import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { getNetwork } from "@yld-cx/sdk/ethereum";
import { MultiplyScreen } from "@/components/multiply/multiply-screen";
import {
  multiplyTokenFallback,
  parseMultiplyRoute,
} from "@/lib/multiply-route";
import { ORIGIN } from "@/lib/registry";
import { socialImageSize, socialMetadataDefaults } from "@/lib/social-preview";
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
      : (multiplyTokenFallback(market) ?? metadata?.symbol ?? "Token");
  const title = `${symbol} · Dump or Pump on ${network.name}`;
  const description = "Choose an amount and a multiplier. Seven days to play.";
  const url = `${ORIGIN}${path}`;
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      ...socialMetadataDefaults.openGraph,
      title,
      description,
      url,
      images: [{ url: `${url}/og`, ...socialImageSize, alt: title }],
    },
    twitter: {
      ...socialMetadataDefaults.twitter,
      title,
      description,
      images: [`${url}/og`],
    },
  };
}

export default async function Page({
  params,
}: PageProps<"/multiply/[chain]/[token]">) {
  const { market, path, chain, token } = await routeFor(params);
  if (market.network !== chain || market.token.toLowerCase() !== token)
    permanentRedirect(path);
  return <MultiplyScreen key={path} market={market} />;
}
