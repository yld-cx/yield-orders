"use client";

import Link from "next/link";
import { getNetwork, type NetworkSlug } from "@yld-cx/sdk/ethereum";
import { Card, CardContent } from "@yld-cx/ui/components/ui/card";
import { useNetwork } from "@/components/layout/providers";
import { registry } from "@/lib/registry";
import { USD_ADDRESSES } from "@/lib/trending-markets";
import { MarketPairForm } from "./market-pair-form";

export function OpenMarket() {
  const { network } = useNetwork();
  return <OpenMarketForm key={network} network={network} />;
}

function OpenMarketForm({ network }: { network: NetworkSlug }) {
  const { id } = getNetwork(network);
  const tokens = registry.getTokens(id);
  const quoteAddress = USD_ADDRESSES[id]?.toLowerCase();
  const initialTokenB =
    tokens.find((token) => token.address === quoteAddress)?.address ??
    tokens[1]?.address;
  return (
    <div className="mx-auto max-w-2xl py-6">
      <div className="flex flex-wrap items-center gap-3 py-6 text-xs text-muted-foreground">
        <Link href="/">Yield</Link>
        <span>|</span>
        <span>Open Market</span>
      </div>
      <div className="my-8 space-y-3 text-center [&>h1]:text-4xl [&>h1]:font-semibold [&>p]:text-muted-foreground">
        <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">
          Your pair · Permissionless
        </p>
        <h1>
          Launch a Yield market<span className="text-brand">.</span>
        </h1>
        <p>Select two tokens to view or create a liquidity rental market.</p>
      </div>
      <Card className="open-card">
        <CardContent>
          <MarketPairForm network={network} initialTokenB={initialTokenB} />
        </CardContent>
      </Card>
      <p className="mx-auto mt-4 max-w-xl text-center text-xs leading-relaxed text-muted-foreground">
        Creating a market unlocks trading and use of your token for everyone.
      </p>
    </div>
  );
}
