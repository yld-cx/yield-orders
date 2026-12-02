import type { Metadata } from "next";
import { AgentsScreen } from "@/components/agents/agents-screen";

const title = "Agent Wallets";
const description = "Manage Safe Agent Wallets and agent signers.";
const path = "/agents";
const image = {
  url: `${path}/og`,
  width: 1200,
  height: 630,
  alt: "Agent Wallets on yld.cx",
};

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: path },
  robots: { index: false, follow: true },
  openGraph: {
    type: "website",
    siteName: "yld.cx",
    title,
    description,
    url: path,
    images: [image],
  },
  twitter: {
    card: "summary_large_image",
    title,
    description,
    images: [image],
  },
};

export default function Page() {
  return <AgentsScreen />;
}
