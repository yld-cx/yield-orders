import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Camera, ChevronDown, Share2 } from "lucide-react";
import {
  getNetwork,
  type MultiplyMarket,
  type MultiplySide,
} from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import { Skeleton } from "@yld-cx/ui/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@yld-cx/ui/components/ui/dialog";
import { TokenSelector } from "@/components/markets/token-selector";
import { multiplyPath, parseMultiplyRoute } from "@/lib/multiply-route";
import { marketPath, ORIGIN } from "@/lib/registry";
import { USD_ADDRESSES } from "@/lib/trending-markets";
import { MULTIPLY_DIRECTION, MULTIPLY_TEXT } from "./multiply-config";

const text = MULTIPLY_TEXT.market;

function MarketSelector({
  market,
  symbol,
}: {
  market: MultiplyMarket;
  symbol: string;
}) {
  const router = useRouter();
  const [token, setToken] = useState<string>(market.token);
  const network = getNetwork(market.network);
  const excludedTokens = [
    market.quoteToken.toLowerCase(),
    USD_ADDRESSES[network.id]?.toLowerCase(),
  ];
  const isPlayableToken = (address: string) =>
    !excludedTokens.includes(address.toLowerCase());
  const isCurrentToken = token.toLowerCase() === market.token.toLowerCase();
  let next: string | undefined;
  try {
    if (isCurrentToken)
      next = marketPath({ network: network.id, key: market.key });
    else if (isPlayableToken(token))
      next = parseMultiplyRoute(market.network, token).path;
  } catch {}

  return (
    <Dialog>
      <DialogTrigger
        render={
          <Button
            variant="ghost"
            className="h-auto gap-2 rounded-xl px-3 py-1 text-[clamp(2rem,10vw,3rem)] font-bold tracking-tight"
          />
        }
        aria-label={text.selectToken(symbol)}
      >
        {symbol}
        <ChevronDown size={18} aria-hidden="true" />
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{text.chooseToken}</DialogTitle>
          <DialogDescription className="sr-only">
            {text.description}
          </DialogDescription>
        </DialogHeader>
        <TokenSelector
          label={text.token}
          network={market.network}
          value={token}
          onChange={setToken}
          includeToken={isPlayableToken}
        />
        <Button
          disabled={!next}
          onClick={() => {
            if (next) router.push(next);
          }}
        >
          {isCurrentToken ? text.openYieldMarket : MULTIPLY_TEXT.title}
          {isCurrentToken && <ArrowRight size={16} aria-hidden="true" />}
        </Button>
      </DialogContent>
    </Dialog>
  );
}

export function MultiplyHeader({
  market,
  tokenSymbol,
  quoteSymbol,
  side,
  loadingSymbol,
  shareable,
  onScreenshot,
  onFeedback,
}: {
  market: MultiplyMarket;
  tokenSymbol: string;
  quoteSymbol: string;
  side?: MultiplySide | null;
  loadingSymbol: boolean;
  shareable: boolean;
  onScreenshot: () => void;
  onFeedback: (message: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  async function share() {
    setCopied(false);
    const url = `${ORIGIN}${multiplyPath(market.network, market.token)}`;
    try {
      if (navigator.share) await navigator.share({ url });
      else {
        await navigator.clipboard.writeText(url);
        setCopied(true);
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        onFeedback(text.shareUnavailable);
    }
  }

  const direction = side ? MULTIPLY_DIRECTION[side] : undefined;
  return (
    <header className="relative grid justify-items-center gap-1">
      <span className="absolute top-0 left-0 flex h-7 items-center text-2xl text-brand">
        yld.cx
      </span>
      <div className="absolute top-0 right-0 flex gap-1">
        <Button
          variant="outline"
          size="icon-sm"
          aria-label={text.downloadScreenshot}
          title={text.downloadScreenshot}
          onClick={onScreenshot}
        >
          <Camera aria-hidden="true" />
        </Button>
        {shareable && (
          <Button variant="outline" size="sm" onClick={() => void share()}>
            <Share2 aria-hidden="true" />
            {copied ? text.copied : text.share}
          </Button>
        )}
      </div>
      <div className="text-4xl" aria-hidden="true">
        👑
      </div>
      <div className="flex flex-wrap items-center justify-center gap-1">
        {loadingSymbol ? (
          <div
            role="status"
            aria-label={text.loadingSymbol}
            className="flex box-content h-[1lh] items-center border border-transparent py-1 text-[clamp(2rem,10vw,3rem)]"
          >
            <Skeleton className="h-[0.75em] w-[3em] motion-reduce:animate-none" />
          </div>
        ) : (
          <MarketSelector market={market} symbol={tokenSymbol} />
        )}
        {direction && (
          <span className={`text-base font-semibold ${direction.textClass}`}>
            · {direction.buttonLabel}
          </span>
        )}
      </div>
      <p className="text-sm font-medium text-muted-foreground">{quoteSymbol}</p>
    </header>
  );
}
