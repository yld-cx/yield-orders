import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { cookieToInitialState } from "wagmi";
import { DEFAULT_NETWORK } from "@yld-cx/sdk/ethereum";
import { getWagmiConfig } from "@/lib/wagmi";
import { Providers } from "@/components/layout/providers";
import { AppShell } from "@/components/layout/app-shell";
import { isNetworkSlug, ORIGIN } from "@/lib/registry";
import { socialImageSize, socialMetadataDefaults } from "@/lib/social-preview";
import "./globals.css";

const socialTitle = "yld.cx - liquidity rental markets";
const socialDescription = "Trade or rent tokens at your price.";
const socialImageUrl = `${ORIGIN}/opengraph-image`;

export const metadata: Metadata = {
  metadataBase: new URL(ORIGIN),
  title: {
    default: "yld˙ᶜˣ - liquidity rental markets",
    template: "%s | yld.cx",
  },
  description: "Trade or rent tokens at your price. Asset moves. Quote locks.",
  alternates: { canonical: "/" },
  openGraph: {
    ...socialMetadataDefaults.openGraph,
    title: socialTitle,
    description: socialDescription,
    url: ORIGIN,
    images: [{ url: socialImageUrl, ...socialImageSize }],
  },
  twitter: {
    ...socialMetadataDefaults.twitter,
    title: socialTitle,
    description: socialDescription,
    images: [socialImageUrl],
  },
  icons: { icon: "/icon.svg" },
  manifest: "/manifest.json",
};
export const dynamic = "force-dynamic";
export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const requestHeaders = await headers(),
    jar = await cookies();
  const selected = jar.get("yld.network")?.value;
  const initialState = cookieToInitialState(
    getWagmiConfig(),
    requestHeaders.get("cookie"),
  );
  return (
    <html lang="en" className="dark">
      <body className="min-w-[320px] font-sans antialiased">
        <Providers
          initialState={initialState}
          initialNetwork={
            selected && isNetworkSlug(selected) ? selected : DEFAULT_NETWORK
          }
        >
          <AppShell>{children}</AppShell>
        </Providers>
      </body>
    </html>
  );
}
