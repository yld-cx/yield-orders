import type { Metadata } from "next";
import { PositionStrategy } from "@yld-cx/sdk";
import { ORIGIN } from "@/lib/registry";
import { socialImageSize, socialMetadataDefaults } from "@/lib/social-preview";

const copy = {
  [PositionStrategy.Multiply]: {
    name: "Multiply",
    product: "Boosted Trading",
    description:
      "Dump or Pump. Choose an amount and a multiplier. Seven days to play.",
  },
  [PositionStrategy.Range]: {
    name: "Range",
    product: "Dual Investment",
    description:
      "Choose your ticks. Provide one or both tokens. Capture volatility and earn rental yield.",
  },
};

export function strategyMetadata(
  strategy: PositionStrategy,
  path: string,
  selection?: { name: string; network: string },
  imagePath = "/opengraph-image",
): Metadata {
  const { name, product, description } = copy[strategy];
  const title = selection
    ? `${selection.name} · ${product} on ${selection.network}`
    : `${name} · ${product}`;
  const socialTitle = `${title} | yld.cx`;
  const url = `${ORIGIN}${path}`;
  const image = `${ORIGIN}${imagePath}`;

  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      ...socialMetadataDefaults.openGraph,
      title: socialTitle,
      description,
      url,
      images: [{ url: image, ...socialImageSize, alt: title }],
    },
    twitter: {
      ...socialMetadataDefaults.twitter,
      title: socialTitle,
      description,
      images: [image],
    },
  };
}
