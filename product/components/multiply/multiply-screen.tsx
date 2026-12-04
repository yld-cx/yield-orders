"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ChevronDown, Share2 } from "lucide-react";
import { formatUnits, getAddress, isAddressEqual, type Address } from "viem";
import { useConnection } from "wagmi";
import {
  explainError,
  formatRatio,
  getNetwork,
  MULTIPLY_TERM,
  MultiplyClient,
  multiplyNetwork,
  multiplyPayout,
  tokenAmount,
  type MultiplyMarket,
  type MultiplyPlan,
  type MultiplySide,
} from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import { Skeleton } from "@yld-cx/ui/components/ui/skeleton";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@yld-cx/ui/components/ui/input-group";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@yld-cx/ui/components/ui/dialog";
import { NetworkGuard } from "@/components/wallet/wallet-connect";
import {
  TransactionFlow,
  type PreparedWalletAction,
} from "@/components/transactions/transaction-flow";
import { TokenSelector } from "@/components/markets/token-selector";
import { Metric, Message } from "@/components/forms/financial-fields";
import { useMarket } from "@/hooks/use-market";
import { getSdk } from "@/lib/rpc";
import {
  multiplyPath,
  multiplyTokenFallback,
  parseMultiplyRoute,
} from "@/lib/multiply-route";
import { type MarketReference } from "@/lib/market-reference";
import { amountText, shortAddress, timestampText } from "@/lib/utils";
import { swapRequest } from "@/lib/swap-flow";
import { queryKeys } from "@/lib/query-keys";
import { marketPath, ORIGIN } from "@/lib/registry";
import { USD_ADDRESSES } from "@/lib/trending-markets";

const refreshMs = 8_000;
const directionLabel = { dump: "📉 Dump", pump: "Pump 📈" } as const;
const directionStyle = {
  dump: "border border-rose-400/35 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25",
  pump: "border border-emerald-400/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25",
};
const minimum = 2;
const defaultAmount = 1;

type Preview = Awaited<ReturnType<MultiplyClient["previewMultiply"]>>;
type Result = {
  side: MultiplySide | null;
  amount: bigint;
  returned: bigint;
  equity?: bigint;
  remainingToken?: bigint;
  remainingUSD?: bigint;
};

function ratioText(n: bigint, d: bigint, precision = 2) {
  return formatRatio(n < 0n ? -n : n, d, precision);
}
function signed(n: bigint) {
  return n > 0n ? "+" : n < 0n ? "−" : "";
}
function money(value: bigint, decimals: number, withSign = false) {
  const scale = 10n ** BigInt(decimals);
  const number = ratioText(value, scale).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${withSign || value < 0n ? signed(value) : ""}$${number}`;
}
function timeLeft(maturity: bigint, now: number) {
  const seconds = Number(maturity) - now;
  if (seconds <= 0) return "Matured";
  if (seconds >= 86_400)
    return `${Math.floor(seconds / 86_400)}d ${Math.floor(seconds / 3600) % 24}h`;
  if (seconds >= 3600)
    return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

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
        aria-label={`Select token, ${symbol}`}
      >
        {symbol}
        <ChevronDown size={18} aria-hidden="true" />
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Choose a token</DialogTitle>
          <DialogDescription className="sr-only">
            Choose the token for your Multiply play.
          </DialogDescription>
        </DialogHeader>
        <TokenSelector
          label="Token"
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
          {isCurrentToken ? "Open Yield Market" : "Multiply"}
          {isCurrentToken && <ArrowRight size={16} aria-hidden="true" />}
        </Button>
      </DialogContent>
    </Dialog>
  );
}

function Pnl({
  value,
  amount,
  decimals,
}: {
  value: bigint;
  amount: bigint;
  decimals: number;
}) {
  const valueClass =
    value > 0n
      ? "text-emerald-300"
      : value < 0n
        ? "text-rose-300"
        : "text-foreground";
  return (
    <div className={`space-y-1 tabular-nums ${valueClass}`} aria-live="polite">
      <div className="text-[clamp(2.5rem,10vw,3.8rem)] leading-none font-semibold tracking-tight">
        {money(value, decimals, true)}
      </div>
      {amount > 0n && (
        <div className="text-lg font-medium">
          {signed(value)}
          {ratioText(value * 100n, amount, 1)}%
        </div>
      )}
    </div>
  );
}

export function MultiplyScreen({ market }: { market: MultiplyMarket }) {
  const sdk = getSdk(market.network);
  const client = useMemo(
    () => new MultiplyClient(sdk, market, swapRequest),
    [sdk, market],
  );
  const connection = useConnection();
  const deployment = multiplyNetwork(market.chainId);
  const onchainDeployed = !!(deployment.multiply && deployment.codeHash);
  const realOwner = connection.address;
  const virtual = !realOwner;
  const [quoteOwner, setQuoteOwner] = useState<Address>();
  const [preset, setPreset] = useState(defaultAmount);
  const [custom, setCustom] = useState("10");
  const [multiplier, setMultiplier] = useState(minimum);
  const [lock, setLock] = useState(false);
  const [now, setNow] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [completed, setCompleted] = useState<{
    owner: Address;
    result: Result;
  }>();
  const [shared, setShared] = useState(false);
  useEffect(() => {
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    const owner = getAddress(
      `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
    );
    const first = setTimeout(() => {
      setQuoteOwner(owner);
      setNow(Math.floor(Date.now() / 1000));
    }, 0);
    const timer = setInterval(
      () => setNow(Math.floor(Date.now() / 1000)),
      1_000,
    );
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [market.chainId, market.key]);

  const marketRead = useMarket(market.network, market.key);
  const metadata = marketRead.market;
  const token =
    metadata &&
    (isAddressEqual(metadata.token0.address as Address, market.token)
      ? metadata.token0
      : metadata.token1);
  const quote =
    metadata &&
    (isAddressEqual(metadata.token0.address as Address, market.quoteToken)
      ? metadata.token0
      : metadata.token1);
  const symbol = token?.symbol || multiplyTokenFallback(market);
  const tokenLabel = symbol ?? shortAddress(market.token);
  const loadingSymbol = !symbol && marketRead.isPending;
  const quoteSymbol = deployment.usdSymbol;
  const decimals = quote?.decimals ?? 6;
  const fundingInput = preset === 10 ? custom : String(preset);
  let funding: bigint | undefined;
  try {
    funding = /^0(?:\.0+)?$/.test(fundingInput)
      ? 0n
      : tokenAmount(fundingInput, decimals);
  } catch {}
  const amount = funding ?? 0n;
  const state = useQuery({
    queryKey: queryKeys.multiplyPosition(market, realOwner),
    queryFn: () => client.readMultiply(realOwner!),
    enabled: !!realOwner && onchainDeployed,
    retry: false,
    refetchInterval: refreshMs,
    refetchIntervalInBackground: false,
  });
  const positionRead = realOwner ? state.data : undefined;
  const hasAccountCapital =
    !!positionRead &&
    (positionRead.usdcBalance > 0n || positionRead.tokenBalance > 0n);
  const invalid = !!positionRead?.rentals.length && !positionRead.valid;
  const active = positionRead?.valid ? positionRead : undefined;
  const result =
    realOwner && completed?.owner === realOwner ? completed.result : undefined;
  const opening = !invalid && !active && !result;
  const [quotedSelection, setQuotedSelection] = useState({
    amount: 0n,
    multiplier: minimum,
  });
  useEffect(() => {
    const timer = setTimeout(
      () => setQuotedSelection({ amount, multiplier }),
      300,
    );
    return () => clearTimeout(timer);
  }, [amount, multiplier]);
  const selectionReady =
    funding !== undefined &&
    amount === quotedSelection.amount &&
    multiplier === quotedSelection.multiplier;
  const owner = realOwner ?? quoteOwner;
  const price = useQuery({
    queryKey: queryKeys.reference(market.network, market.key),
    queryFn: async ({ signal }): Promise<MarketReference> => {
      const [tokenA, tokenB] = market.key.split(":");
      const params = new URLSearchParams({
        chainId: String(market.chainId),
        tokenA,
        tokenB,
      });
      const response = await fetch(`/api/market-price?${params}`, { signal });
      if (!response.ok) throw new Error("Market price unavailable");
      return response.json();
    },
    enabled: opening && onchainDeployed,
    retry: false,
    staleTime: 30_000,
    refetchIntervalInBackground: false,
  });
  const reference = price.data;
  const liquidity = useQuery({
    queryKey: queryKeys.multiplyLiquidity(
      market,
      reference?.baseTick ?? metadata?.baseTick,
    ),
    queryFn: () =>
      client.discoverRentals({
        baseTick: reference?.baseTick ?? metadata!.baseTick,
        stepTicks: metadata!.stepTicks,
      }),
    enabled:
      opening && onchainDeployed && !!metadata && !!marketRead.pair.data?.[3],
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const maximum = useQuery({
    queryKey: queryKeys.multiplyMaximum(
      market,
      owner,
      quotedSelection.amount,
      liquidity.data?.block.number,
      realOwner,
    ),
    queryFn: () =>
      client.quoteMaxMultiplier(
        { owner: owner!, market, amount: quotedSelection.amount },
        liquidity.data!,
        realOwner
          ? (quote) => client.quoteMultiply(quote)
          : (quote) => client.previewMultiply(quote, false),
      ),
    enabled:
      opening &&
      onchainDeployed &&
      !!owner &&
      funding !== undefined &&
      (quotedSelection.amount > 0n || hasAccountCapital) &&
      !!liquidity.data &&
      (!realOwner || (!!positionRead && !state.isError)),
    staleTime: 60_000,
    retry: false,
  });
  const maxMultiplier = Math.max(
    minimum,
    maximum.data?.pump.maximum ?? 0,
    maximum.data?.dump.maximum ?? 0,
  );
  const quotedEquity = selectionReady ? maximum.data?.equity : undefined;
  const initialEquity =
    quotedEquity ??
    (funding !== undefined && !positionRead?.tokenBalance
      ? funding + (positionRead?.usdcBalance ?? 0n)
      : undefined);
  const selectedSize =
    initialEquity === undefined
      ? undefined
      : initialEquity * BigInt(multiplier);
  const selected = useQuery({
    queryKey: queryKeys.multiplySelected(
      market,
      owner,
      amount,
      multiplier,
      liquidity.data?.block.number,
      realOwner,
    ),
    queryFn: async () => {
      const check = async (side: MultiplySide) => {
        const limits = maximum.data?.[side];
        if (!limits || multiplier > limits.bound || multiplier > maxMultiplier)
          return false;
        if (limits.executable.includes(multiplier)) return true;
        try {
          const route = await client.quoteOpeningRoute(
            { owner: owner!, market, amount, multiplier, side },
            liquidity.data!,
          );
          if (realOwner) await client.quoteMultiply(route);
          else await client.previewMultiply(route, false);
          return true;
        } catch {
          return false;
        }
      };
      const [dump, pump] = await Promise.all([check("dump"), check("pump")]);
      return { dump, pump };
    },
    enabled:
      opening &&
      selectionReady &&
      !!owner &&
      !!liquidity.data &&
      !!maximum.data &&
      !maximum.isFetching,
    staleTime: 60_000,
    retry: false,
  });
  const closeValue = useQuery({
    queryKey: queryKeys.multiplyClose(
      market,
      realOwner,
      positionRead?.position.index,
    ),
    queryFn: () => client.simulateClose(realOwner!, positionRead),
    enabled: !!realOwner && !!active && !lock && !state.isError,
    staleTime: refreshMs,
    refetchInterval: refreshMs,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const stale =
    !!closeValue.data && now * 1000 - closeValue.dataUpdatedAt > refreshMs * 2;
  const live =
    !closeValue.isError && !state.isError && !stale
      ? closeValue.data
      : undefined;
  const retryRefresh = () => {
    void state.refetch();
    void closeValue.refetch();
  };

  async function share() {
    setShared(false);
    const url = `${ORIGIN}${multiplyPath(market.network, market.token)}`;
    try {
      if (navigator.share) await navigator.share({ url });
      else {
        await navigator.clipboard.writeText(url);
        setShared(true);
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        setFeedback("Sharing unavailable");
    }
  }

  async function walletAction(
    plan: MultiplyPlan,
  ): Promise<PreparedWalletAction> {
    const { state: snapshot, address, order, simulation } = plan;
    const isOpen = plan.kind === "open";
    const values = isOpen ? simulation.position : snapshot.position;
    const openingMaturity = simulation.timestamp + MULTIPLY_TERM;
    const [gasPrice, submission] = await Promise.all([
      sdk.publicClient.getGasPrice().catch(() => undefined),
      client.prepareSubmission(plan),
    ]);

    const details = [
      {
        label: "Initial equity",
        value: money(values.amount, decimals),
      },
      ...(values.amount > 0n
        ? [
            { label: "Position size", value: money(values.size, decimals) },
            {
              label: "Effective multiplier",
              value: `${ratioText(values.size, values.amount)}×`,
            },
          ]
        : []),
      ...(isOpen
        ? [
            {
              label: "Estimated seven-day Yield",
              value:
                plan.opening.input.side === "pump"
                  ? `${amountText(plan.opening.fullYield, decimals)} ${quoteSymbol}`
                  : `${amountText(plan.opening.fullYield, token?.decimals ?? 0)} ${tokenLabel}`,
            },
            ...(order.funding > 0n
              ? [
                  {
                    label: "From your wallet",
                    value: money(order.funding, decimals),
                  },
                ]
              : []),
          ]
        : [
            {
              label: `Minimum ${quoteSymbol} return`,
              value: money(order.minimumReturn, decimals),
            },
          ]),
      ...(isOpen || snapshot.maturity
        ? [
            {
              label: isOpen ? "Estimated maturity" : "Maturity",
              value: timestampText(
                isOpen ? openingMaturity : snapshot.maturity!,
              ),
            },
          ]
        : []),
      {
        label: "Estimated network costs",
        value:
          gasPrice === undefined
            ? `${simulation.gas.toLocaleString()} gas`
            : `${formatUnits(simulation.gas * gasPrice, 18)} ${getNetwork(market.network).chain.nativeCurrency.symbol}`,
      },
    ];
    return {
      ...submission,
      kind: "prepared-wallet",
      owner: snapshot.owner,
      details,
      explanation: isOpen
        ? "Close by repaying Asset and accrued Yield before maturity. At expiry, the rental settles and the Locked Quote goes to liquidity providers."
        : `Closing settles the rentals and returns the available ${quoteSymbol} to your wallet.`,
      onReceipt: (receipt) => {
        if (!isOpen) {
          const returned = multiplyPayout(
            receipt,
            address,
            snapshot.account,
            snapshot.owner,
          );
          const confirmed = {
            side: snapshot.side,
            amount: values.amount,
            returned,
          };
          setCompleted({ owner: snapshot.owner, result: confirmed });
          void client
            .readClosingEquity(
              snapshot.owner,
              returned,
              receipt.blockNumber,
              plan.price,
            )
            .then(({ equity, tokenBalance, usdcBalance }) => {
              setCompleted((current) =>
                current?.result === confirmed
                  ? {
                      owner: snapshot.owner,
                      result: {
                        ...confirmed,
                        equity,
                        remainingToken: tokenBalance,
                        remainingUSD: usdcBalance,
                      },
                    }
                  : current,
              );
            })
            .catch(() => undefined);
        }
        retryRefresh();
      },
    };
  }
  async function prepareOpen(side: MultiplySide) {
    if (!realOwner || !metadata || funding === undefined)
      throw new Error("Market unavailable");
    setLock(true);
    try {
      const plan = await client.prepareOpen(
        { owner: realOwner, amount, multiplier, side },
        {
          baseTick: reference?.baseTick ?? metadata.baseTick,
          stepTicks: metadata.stepTicks,
        },
      );
      return await walletAction(plan);
    } finally {
      setLock(false);
    }
  }
  async function prepareClose() {
    if (!realOwner) throw new Error("Wallet unavailable");
    setLock(true);
    try {
      return await walletAction(await client.prepareClose(realOwner));
    } finally {
      setLock(false);
    }
  }

  async function preparePreview(side: MultiplySide) {
    if (!virtual || !quoteOwner || !metadata || funding === undefined) return;
    setLock(true);
    setFeedback("");
    setPreview(undefined);
    try {
      setPreview(
        await client.previewOpen(
          { owner: quoteOwner, amount, multiplier, side },
          {
            baseTick: reference?.baseTick ?? metadata.baseTick,
            stepTicks: metadata.stepTicks,
          },
        ),
      );
    } catch (error) {
      setFeedback(explainError(error));
    } finally {
      setLock(false);
    }
  }

  const position = active?.position;
  const side = active?.side ?? result?.side;
  const maturity = active?.maturity;

  return (
    <section
      className="mx-auto max-w-[470px] pt-8 pb-4 sm:pt-14"
      aria-label="Multiply"
    >
      <div className="space-y-7 rounded-3xl border border-white/10 bg-linear-to-b from-emerald-950/25 to-card px-5 py-7 text-center shadow-xl sm:px-8 sm:py-9">
        <header className="relative grid justify-items-center gap-1">
          {!invalid && (opening || result || position) && (
            <Button
              variant="outline"
              size="sm"
              className="absolute top-0 right-0"
              onClick={() => void share()}
            >
              <Share2 aria-hidden="true" />
              {shared ? "Copied" : "Share"}
            </Button>
          )}
          <div className="text-4xl" aria-hidden="true">
            👑
          </div>
          <div className="flex flex-wrap items-center justify-center gap-1">
            {loadingSymbol ? (
              <div
                role="status"
                aria-label="Loading token symbol"
                className="flex box-content h-[1lh] items-center border border-transparent py-1 text-[clamp(2rem,10vw,3rem)]"
              >
                <Skeleton className="h-[0.75em] w-[3em] motion-reduce:animate-none" />
              </div>
            ) : (
              <MarketSelector market={market} symbol={tokenLabel} />
            )}
            {side && (
              <span
                className={`text-base font-semibold ${side === "pump" ? "text-emerald-300" : "text-rose-300"}`}
              >
                · {directionLabel[side]}
              </span>
            )}
          </div>
          <p className="text-sm font-medium text-muted-foreground">
            {quoteSymbol}
          </p>
        </header>

        {invalid ? (
          <p className="py-9 text-sm text-muted-foreground">
            No Multiply position
          </p>
        ) : result ? (
          <div className="space-y-5">
            <p className="text-sm text-muted-foreground">Confirmed result</p>
            {result.equity !== undefined && (
              <Pnl
                value={result.equity - result.amount}
                amount={result.amount}
                decimals={decimals}
              />
            )}
            <Metric label="Returned to wallet">
              {money(result.returned, decimals)}
            </Metric>
            {!!result.remainingUSD && (
              <Metric label={`Remaining ${quoteSymbol}`}>
                {money(result.remainingUSD, decimals)}
              </Metric>
            )}
            {!!result.remainingToken && (
              <Metric label={`Remaining ${tokenLabel}`}>
                {amountText(result.remainingToken, token?.decimals ?? 0)}
              </Metric>
            )}
            <Button
              className="w-full"
              onClick={() => {
                setCompleted(undefined);
                setPreset(defaultAmount);
                setMultiplier(minimum);
              }}
            >
              Play again
            </Button>
          </div>
        ) : position ? (
          <div className="space-y-5">
            {live?.pnl !== undefined && (
              <>
                <Pnl
                  value={live.pnl}
                  amount={position.amount}
                  decimals={decimals}
                />
                <p className="text-xs text-muted-foreground">Simulated PnL</p>
              </>
            )}
            <div className="space-y-2 border-y border-border py-3 text-left">
              <Metric label="Initial equity">
                {money(position.amount, decimals)}
              </Metric>
              <Metric label="Multiplier">
                {ratioText(position.size, position.amount)}×
              </Metric>
              <Metric label="Position size">
                {money(position.size, decimals)}
              </Metric>
              {live?.closingEquity !== undefined && (
                <Metric label="Estimated closing equity">
                  {money(live.closingEquity, decimals)}
                </Metric>
              )}
              {live && !!live.simulation.remainingToken && (
                <Metric label={`Remaining ${tokenLabel}`}>
                  {amountText(
                    live.simulation.remainingToken,
                    token?.decimals ?? 0,
                  )}
                </Metric>
              )}
              {live && !!live.simulation.remainingUSD && (
                <Metric label={`Remaining ${quoteSymbol}`}>
                  {money(live.simulation.remainingUSD, decimals)}
                </Metric>
              )}
              <Metric label="Time remaining">
                {maturity ? (now ? timeLeft(maturity, now) : "—") : "Settled"}
              </Metric>
            </div>
            <TransactionFlow
              network={market.network}
              label="Close"
              showNetworkGuard={false}
              triggerClassName=""
              disabled={!live}
              triggerLabel={
                live
                  ? `Close · ${money(live.simulation.returnAmount, decimals)}`
                  : "Close unavailable"
              }
              prepare={prepareClose}
            />
          </div>
        ) : (
          <div className="space-y-5">
            <p id="multiply-funding" className="text-sm font-medium text-left">
              Additional funding
            </p>
            <div
              className="grid grid-cols-3 gap-2"
              role="group"
              aria-labelledby="multiply-funding"
            >
              {[1, 5, 10].map((value) => (
                <Button
                  key={value}
                  type="button"
                  className={`h-11 hover:border-primary/40 hover:bg-primary/15 hover:text-primary dark:hover:bg-primary/15 ${preset === value ? "border-primary/30 bg-primary/10 text-primary" : ""}`}
                  disabled={lock}
                  aria-pressed={preset === value}
                  variant={preset === value ? "secondary" : "outline"}
                  onClick={() => {
                    setPreset(value);
                    setMultiplier(minimum);
                    setPreview(undefined);
                    setFeedback("");
                  }}
                >
                  {"$"}
                  {value}
                  {value === 10 ? "+" : ""}
                </Button>
              ))}
            </div>
            {preset === 10 && (
              <InputGroup>
                <InputGroupInput
                  aria-label={`Custom ${quoteSymbol} funding`}
                  inputMode="decimal"
                  disabled={lock}
                  value={custom}
                  onChange={(event) => {
                    setCustom(event.target.value);
                    setMultiplier(minimum);
                    setPreview(undefined);
                    setFeedback("");
                  }}
                  className="tabular-nums"
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupText>{quoteSymbol}</InputGroupText>
                </InputGroupAddon>
              </InputGroup>
            )}
            <div className="space-y-2 text-left">
              <label
                htmlFor="multiply-slider"
                className="flex justify-between text-sm font-medium"
              >
                Multiplier{" "}
                <span className="text-emerald-300">{multiplier}×</span>
              </label>
              <input
                id="multiply-slider"
                type="range"
                className="h-6 w-full accent-emerald-400"
                min={minimum}
                max={Math.max(maxMultiplier, multiplier)}
                step={1}
                value={multiplier}
                disabled={
                  lock || (maxMultiplier === minimum && multiplier === minimum)
                }
                onChange={(event) => {
                  setMultiplier(Number(event.target.value));
                  setPreview(undefined);
                  setFeedback("");
                }}
              />
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{minimum}×</span>
                {maximum.data &&
                  Math.max(
                    maximum.data.pump.maximum,
                    maximum.data.dump.maximum,
                  ) >= minimum && <span>{maxMultiplier}× MAX</span>}
              </div>
            </div>
            <div className="space-y-2 rounded-xl bg-muted/40 px-4 py-3 text-left">
              {hasAccountCapital && (
                <Metric label="Initial equity">
                  {initialEquity === undefined
                    ? "—"
                    : money(initialEquity, decimals)}
                </Metric>
              )}
              <Metric label="Position size" className="text-md">
                {selectedSize ? money(selectedSize, decimals) : "—"}
              </Metric>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {(["dump", "pump"] as const).map((direction) =>
                virtual ? (
                  <Button
                    key={direction}
                    className={`h-12 font-semibold ${directionStyle[direction]}`}
                    disabled={
                      !selectionReady || !selected.data?.[direction] || lock
                    }
                    onClick={() => void preparePreview(direction)}
                  >
                    {directionLabel[direction]}
                  </Button>
                ) : (
                  <TransactionFlow
                    key={direction}
                    network={market.network}
                    label={direction === "dump" ? "Dump" : "Pump"}
                    showNetworkGuard={false}
                    triggerClassName={`h-12 font-semibold ${directionStyle[direction]}`}
                    triggerLabel={directionLabel[direction]}
                    disabled={
                      !selectionReady ||
                      state.isError ||
                      !selected.data?.[direction] ||
                      lock
                    }
                    prepare={() => prepareOpen(direction)}
                  />
                ),
              )}
            </div>
            {!onchainDeployed && (
              <p className="text-xs text-muted-foreground">
                {virtual
                  ? "Execution preview unavailable on this network"
                  : "Multiply unavailable on this network"}
              </p>
            )}
            {virtual && preview && (
              <div
                className="space-y-2 border-y border-border py-3 text-left"
                aria-live="polite"
              >
                <p className="text-sm font-medium">
                  {directionLabel[preview.side]} execution preview
                </p>
                <Metric label="Initial equity">
                  {money(preview.position.amount, decimals)}
                </Metric>
                <Metric label="Position size">
                  {money(preview.position.size, decimals)}
                </Metric>
                <Metric label="Opening gas">
                  {preview.openingGas.toLocaleString()} gas
                </Metric>
                {preview.closeReturn === undefined ? (
                  <p className="text-sm text-muted-foreground">
                    Close unavailable
                  </p>
                ) : (
                  <>
                    <Metric label="Immediate close proceeds">
                      {money(preview.closeReturn, decimals)}
                    </Metric>
                    {preview.pnl !== undefined && (
                      <Metric label="Simulated PnL">
                        {money(preview.pnl, decimals, true)}
                      </Metric>
                    )}
                    {preview.closingEquity !== undefined && (
                      <Metric label="Closing equity">
                        {money(preview.closingEquity, decimals)}
                      </Metric>
                    )}
                    {!!preview.remainingToken && (
                      <Metric label={`Remaining ${tokenLabel}`}>
                        {amountText(
                          preview.remainingToken,
                          token?.decimals ?? 0,
                        )}
                      </Metric>
                    )}
                    {!!preview.remainingUSD && (
                      <Metric label={`Remaining ${quoteSymbol}`}>
                        {money(preview.remainingUSD, decimals)}
                      </Metric>
                    )}
                  </>
                )}
              </div>
            )}
            {realOwner && state.isError && (
              <Message error>{explainError(state.error)}</Message>
            )}
            <p className="text-sm text-muted-foreground">7 days to play 🕹️</p>
          </div>
        )}
        {!invalid && feedback && <Message>{feedback}</Message>}
        {!invalid && realOwner && <NetworkGuard chainId={market.chainId} />}
      </div>
    </section>
  );
}
