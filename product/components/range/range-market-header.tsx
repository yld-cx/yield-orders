import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { getNetwork, type RangeMarket } from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@yld-cx/ui/components/ui/dialog";
import { Field } from "@yld-cx/ui/components/ui/field";
import { Message } from "@/components/forms/financial-fields";
import { MarketPairForm } from "@/components/markets/market-pair-form";
import { rangePath } from "@/lib/range-route";
import { shortAddress } from "@/lib/utils";
import type { RangeTokens } from "./range-amounts";

function MarketSelector({
  market,
  tokens,
}: {
  market: RangeMarket;
  tokens?: RangeTokens;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={<Button variant="outline" className="w-full justify-between" />}
        aria-label="Select Yield Market"
      >
        {tokens
          ? `${tokens[0].symbol} / ${tokens[1].symbol}`
          : `${shortAddress(market.asset)} / ${shortAddress(market.quote)}`}
        <ChevronDown aria-hidden="true" />
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto bg-card sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Yield Market</DialogTitle>
          <DialogDescription className="sr-only">
            Choose the two tokens in a weekly Yield Market.
          </DialogDescription>
        </DialogHeader>
        <MarketPairForm
          network={market.network}
          initialTokenA={market.asset}
          initialTokenB={market.quote}
          actionLabel="Select market"
          viewMarketHref={(key) => rangePath(market.network, key)}
          onNavigate={() => setOpen(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

export function RangeMarketHeader({
  market,
  tokens,
  deployed,
}: {
  market: RangeMarket;
  tokens?: RangeTokens;
  deployed: boolean;
}) {
  return (
    <>
      <Field>
        <h1 className="text-sm leading-snug font-semibold">Yield Market</h1>
        <MarketSelector market={market} tokens={tokens} />
      </Field>
      {!deployed && (
        <Message className="my-0">
          Range is unavailable on {getNetwork(market.network).name}.
        </Message>
      )}
    </>
  );
}
