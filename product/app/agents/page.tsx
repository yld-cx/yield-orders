import type { Metadata } from "next";
import { AgentsScreen } from "@/components/agents/agents-screen";
import { socialImageSize, socialMetadataDefaults } from "@/lib/social-preview";

const title = "Agent Wallets";
const description = "Manage Safe Agent Wallets and agent signers.";
const path = "/agents";
const image = {
  url: `${path}/og`,
  ...socialImageSize,
  alt: "Agent Wallets on yld.cx",
};

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: path },
  robots: { index: false, follow: true },
  openGraph: {
    ...socialMetadataDefaults.openGraph,
    title,
    description,
    url: path,
    images: [image],
  },
  twitter: {
    ...socialMetadataDefaults.twitter,
    title,
    description,
    images: [image],
  },
};

export default function Page() {
  return <AgentsScreen />;
}
