import { ImageResponse } from "next/og";
import { parseMarketRoute, marketTokens } from "@/lib/registry";
import { socialImageResponseOptions } from "@/lib/social-preview";
import { SocialImage, tokenLogoData } from "@/components/layout/social-image";
export async function GET(
  _request: Request,
  {
    params,
  }: {
    params: Promise<{
      network: string;
      pair: string;
    }>;
  },
) {
  const { network, pair } = await params;
  let route;
  try {
    route = parseMarketRoute(network, pair);
  } catch {
    return new Response("Invalid market", { status: 404 });
  }
  const tokens = await marketTokens(route.network.id, route.key);
  const logos = (await Promise.all(
    tokens.map(({ address }) => tokenLogoData(route.network.chain.id, address)),
  )) as [string, string];
  return new ImageResponse(
    <SocialImage
      label={tokens.map((token) => token.symbol).join(" / ")}
      network={route.network.name}
      logos={logos}
    />,
    socialImageResponseOptions,
  );
}
