import { createElement as h } from "react";
import { ImageResponse } from "next/og";
import { getNetwork } from "@yld-cx/sdk/ethereum";
import {
  multiplyTokenFallback,
  parseMultiplyRoute,
} from "@/lib/multiply-route";
import {
  socialImageColors,
  socialImageFrame,
  socialImageSize,
} from "@/lib/social-preview";
import { fetchTokenMetadata } from "@/lib/token-metadata";

export async function GET(
  _request: Request,
  { params }: RouteContext<"/multiply/[chain]/[token]/og">,
) {
  const { chain, token } = await params;
  let market;
  try {
    ({ market } = parseMultiplyRoute(chain, token));
  } catch {
    return new Response("Market not found", { status: 404 });
  }
  const [metadata] = await fetchTokenMetadata(getNetwork(market.network).id, [
    market.token,
  ]);
  const symbol =
    metadata?.status === "available"
      ? metadata.symbol
      : (multiplyTokenFallback(market) ?? metadata?.symbol ?? "Token");
  return new ImageResponse(
    h(
      "div",
      {
        style: {
          ...socialImageFrame,
          alignItems: "center",
          justifyContent: "center",
          gap: 16,
        },
      },
      h("div", { style: { fontSize: 64 } }, "👑"),
      h("div", { style: { fontSize: 90, fontWeight: 700 } }, symbol),
      h(
        "div",
        { style: { fontSize: 44, display: "flex", gap: 22 } },
        h("span", { style: { color: "#fb7185" } }, "📉 Dump"),
        h("span", { style: { color: socialImageColors.muted } }, "|"),
        h("span", { style: { color: "#6ee7b7" } }, "Pump 📈"),
      ),
      h(
        "div",
        { style: { fontSize: 32, color: socialImageColors.muted } },
        "7 days to play 🕹️",
      ),
      h(
        "div",
        { style: { fontSize: 27, color: socialImageColors.brand } },
        "yld.cx",
      ),
    ),
    { ...socialImageSize, headers: { "Cache-Control": "public, max-age=300" } },
  );
}
