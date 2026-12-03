"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ChevronDown, Share2 } from "lucide-react";
import {
  formatUnits,
  getAddress,
  hashTypedData,
  isAddressEqual,
  type Address,
} from "viem";
import { useConnection } from "wagmi";
import { safeAbi } from "@yld-cx/sdk/safe";
import {
  decimalFraction,
  explainError,
  formatRatio,
  getNetwork,
  MULTIPLY_TERM,
  MultiplyClient,
  multiplyNetwork,
  multiplyPayout,
  readMultiply,
  simulateMultiplyExecution,
  tokenAmount,
  type MultiplyClose,
  type MultiplyMarket,
  type MultiplyPlan,
  type MultiplySide,
} from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import { Switch } from "@yld-cx/ui/components/ui/switch";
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
import { displayReference, type MarketReference } from "@/lib/market-reference";
import { amountText, timestampText } from "@/lib/utils";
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

type VirtualPlay = {
  side: MultiplySide;
  amount: string;
  multiplier: number;
  entry: string;
  maturity: number;
  result?: string;
};
type Result = {
  side: MultiplySide | null;
  amount: bigint;
  size: bigint;
  returned: bigint;
  mode: "confirmed" | "virtual" | "simulated";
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

function readVirtual(key: string): VirtualPlay | null {
  try {
    const play = JSON.parse(
      localStorage.getItem(key) ?? "null",
    ) as VirtualPlay | null;
    if (
      !play ||
      !["dump", "pump"].includes(play.side) ||
      !/^[1-9]\d{0,29}$/.test(play.amount) ||
      !Number.isSafeInteger(play.multiplier) ||
      play.multiplier < minimum ||
      !Number.isSafeInteger(play.maturity) ||
      decimalFraction(play.entry)[0] <= 0n ||
      (play.result !== undefined && !/^\d{1,100}$/.test(play.result))
    )
      return null;
    return play;
  } catch {
    return null;
  }
}

function virtualValue(play: VirtualPlay, price: string) {
  const amount = BigInt(play.amount);
  const [entry, entryScale] = decimalFraction(play.entry);
  const [now, nowScale] = decimalFraction(price);
  const move = now * entryScale - entry * nowScale;
  const pnl =
    (amount * BigInt(play.multiplier) * (play.side === "pump" ? move : -move)) /
    (entry * nowScale);
  return amount + pnl < 0n ? 0n : amount + pnl;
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
          <DialogTitle>Select token</DialogTitle>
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
  const canGoOnchain = onchainDeployed && !!connection.address;
  const [practice, setPractice] = useState(false);
  const realOwner = !practice && canGoOnchain ? connection.address : undefined;
  const virtual = !realOwner;
  const [quoteOwner, setQuoteOwner] = useState<Address>();
  const [preset, setPreset] = useState(defaultAmount);
  const [custom, setCustom] = useState("10");
  const [multiplier, setMultiplier] = useState(minimum);
  const [lock, setLock] = useState(false);
  const [now, setNow] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [play, setPlay] = useState<VirtualPlay | null>(null);
  const [completed, setCompleted] = useState<{
    owner: Address;
    result: Result;
  }>();
  const [shared, setShared] = useState(false);
  const storageKey = `yld:virtual-multiply:${market.chainId}:${market.key}`;
  useEffect(() => {
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    const owner = getAddress(
      `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
    );
    const first = setTimeout(() => {
      setQuoteOwner(owner);
      setPlay(readVirtual(storageKey));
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
  }, [storageKey]);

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
  const symbol = token?.symbol ?? multiplyTokenFallback(market) ?? "Token";
  const quoteSymbol = deployment.usdSymbol;
  const decimals = quote?.decimals ?? 6;
  let amount = 0n;
  try {
    amount = tokenAmount(preset === 10 ? custom : String(preset), decimals);
  } catch {}
  const state = useQuery({
    queryKey: ["multiply-position", market.chainId, market.key, realOwner],
    queryFn: () => client.readMultiply(realOwner!),
    enabled: !!realOwner,
    retry: false,
    refetchInterval: refreshMs,
    refetchIntervalInBackground: false,
  });
  const positionRead = realOwner ? state.data : undefined;
  const invalid = !!positionRead?.rentals.length && !positionRead.valid;
  const active = positionRead?.valid ? positionRead : undefined;
  const recovery =
    positionRead?.deployed &&
    !positionRead.rentals.length &&
    (positionRead.usdcBalance > 0n || positionRead.tokenBalance > 0n);
  const result =
    realOwner && completed?.owner === realOwner
      ? completed.result
      : virtual && play?.result !== undefined
        ? {
            side: play.side,
            amount: BigInt(play.amount),
            size: BigInt(play.amount) * BigInt(play.multiplier),
            returned: BigInt(play.result),
            mode: "virtual" as const,
          }
        : undefined;
  const virtualActive =
    virtual && play && play.result === undefined ? play : null;
  const opening = !invalid && !active && !recovery && !result && !virtualActive;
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
    enabled: virtual || opening,
    retry: false,
    staleTime: 30_000,
    refetchInterval: virtualActive ? 30_000 : false,
    refetchIntervalInBackground: false,
  });
  const reference = price.data;
  const referencePrice =
    reference &&
    (reference.price.amm || reference.price.meta) &&
    reference.baseToken &&
    reference.quoteToken &&
    displayReference(
      reference,
      reference.baseToken.toLowerCase() === market.quoteToken.toLowerCase(),
      reference.price.amm ? "amm" : "meta",
    );

  const liquidity = useQuery({
    queryKey: [
      "multiply-liquidity",
      market.chainId,
      market.key,
      reference?.baseTick ?? metadata?.baseTick,
    ],
    queryFn: () =>
      client.discoverRentals({
        baseTick: reference?.baseTick ?? metadata!.baseTick,
        stepTicks: metadata!.stepTicks,
      }),
    enabled: opening && !!metadata && !!marketRead.pair.data?.[3],
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const maximum = useQuery({
    queryKey: [
      "multiply-maximum",
      market.chainId,
      market.key,
      owner,
      amount.toString(),
      liquidity.data?.block.number.toString(),
      realOwner,
    ],
    queryFn: () =>
      client.quoteMaxMultiplier(
        { owner: owner!, market, amount },
        liquidity.data!,
        realOwner ? (quote) => client.quoteMultiply(quote) : undefined,
      ),
    enabled:
      opening &&
      !!owner &&
      amount > 0n &&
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
  const selectedSize = amount * BigInt(multiplier);
  const selected = useQuery({
    queryKey: [
      "multiply-selected",
      market.chainId,
      market.key,
      owner,
      amount.toString(),
      multiplier,
      liquidity.data?.block.number.toString(),
      realOwner,
    ],
    queryFn: async () => {
      const check = async (side: MultiplySide) => {
        const limits = maximum.data?.[side];
        if (!limits || multiplier > limits.maximum) return false;
        if (limits.executable.includes(multiplier)) return true;
        try {
          const route = await client.quoteOpeningRoute(
            { owner: owner!, market, amount, multiplier, side },
            liquidity.data!,
          );
          if (realOwner) await client.quoteMultiply(route);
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
      !!owner &&
      !!liquidity.data &&
      !!maximum.data &&
      !maximum.isFetching,
    staleTime: 60_000,
    retry: false,
  });
  const closeValue = useQuery({
    queryKey: [
      "multiply-close",
      market.chainId,
      market.key,
      realOwner,
      active?.position.index.toString(),
    ],
    queryFn: () => client.simulateClose(realOwner!),
    enabled: !!realOwner && (!!active || !!recovery) && !lock && !state.isError,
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

  function updateVirtual(next: VirtualPlay | null) {
    setPlay(next);
    try {
      if (next) localStorage.setItem(storageKey, JSON.stringify(next));
      else localStorage.removeItem(storageKey);
    } catch {}
  }
  async function share(current?: Result) {
    setShared(false);
    const url = `${ORIGIN}${multiplyPath(market.network, market.token)}`;
    const directional = current?.side
      ? ` · ${current.side === "pump" ? "Pump" : "Dump"} · ${ratioText(current.size, current.amount)}×`
      : "";
    const status =
      current?.mode === "confirmed"
        ? "Confirmed result"
        : current?.mode === "virtual"
          ? "Virtual simulation"
          : "Simulated onchain PnL";
    const pnl =
      current && current.amount > 0n
        ? current.returned - current.amount
        : undefined;
    const text = `${symbol}${directional}${pnl === undefined ? "" : `\n${status} · ${signed(pnl)}${ratioText(pnl * 100n, current!.amount, 1)}%`}\n\nPlay the yld.cx way 👑\n\n${url}`;
    try {
      if (navigator.share) await navigator.share({ text });
      else {
        await navigator.clipboard.writeText(text);
        setShared(true);
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        setFeedback("Sharing unavailable");
    }
  }

  async function walletAction(
    plan: MultiplyPlan | MultiplyClose,
  ): Promise<PreparedWalletAction> {
    const {
      state: snapshot,
      address,
      order,
      preparation,
      authorization,
      simulation,
    } = plan;
    const isOpen = "opening" in plan;
    const values = isOpen ? simulation.position : snapshot.position;
    const openingMaturity = simulation.timestamp + MULTIPLY_TERM;
    const [gasPrice, code] = await Promise.all([
      sdk.publicClient.getGasPrice().catch(() => undefined),
      sdk.publicClient.getCode({ address: snapshot.owner }),
    ]);
    const contractOwner = !!code && code !== "0x";

    const settlingBalances = !isOpen && snapshot.rentals.length === 0;
    const details = [
      {
        label: `Committed ${quoteSymbol}`,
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
                  : `${amountText(plan.opening.fullYield, token?.decimals ?? 0)} ${symbol}`,
            },
            { label: "Capital at risk", value: money(order.funding, decimals) },
          ]
        : [
            {
              label: `Minimum ${quoteSymbol} return`,
              value: money(order.minimumReturn, decimals),
            },
          ]),
      ...(settlingBalances
        ? [
            {
              label: `Remaining ${quoteSymbol}`,
              value: money(order.recoveryUSDC, decimals),
            },
            {
              label: `Remaining ${symbol}`,
              value: amountText(order.recoveryToken, token?.decimals ?? 0),
            },
          ]
        : []),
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
    const assertLive = () => {
      if (BigInt(Math.floor(Date.now() / 1000)) >= order.deadline)
        throw new Error("Quote expired. Review a fresh quote.");
    };
    return {
      kind: "prepared-wallet",
      owner: snapshot.owner,
      details,
      explanation: isOpen
        ? "Close by repaying Asset and accrued Yield before maturity. At expiry, the rental settles and the Locked Quote goes to liquidity providers."
        : snapshot.rentals.length
          ? `Closing repays open rentals or settles matured rentals and returns the available ${quoteSymbol} to your wallet.`
          : "Return these remaining market balances to your wallet. When a token swap is unavailable, you receive the remaining tokens directly.",
      requiresBatch: preparation.length > 0 || contractOwner,
      revalidate: async () => {
        assertLive();
        const latest = await readMultiply(sdk, snapshot.owner, market);
        if (
          latest.nonce !== snapshot.nonce ||
          latest.usdcBalance !== snapshot.usdcBalance ||
          latest.tokenBalance !== snapshot.tokenBalance ||
          latest.deployed !== snapshot.deployed ||
          latest.position.index !== snapshot.position.index
        )
          throw new Error("Position Account changed. Review a fresh quote.");
        await simulateMultiplyExecution(
          sdk,
          address,
          latest,
          authorization,
          preparation,
        );
      },
      calls: async (wallet, atomic) => {
        assertLive();
        if (atomic || contractOwner) {
          const approved =
            snapshot.deployed &&
            (await sdk.publicClient.readContract({
              address: snapshot.account,
              abi: safeAbi,
              functionName: "approvedHashes",
              args: [snapshot.owner, hashTypedData(authorization.typedData)],
            }));
          return [
            ...preparation,
            ...(!approved ? [authorization.approval] : []),
            authorization.execute(authorization.approvedSignature),
          ];
        }
        return [
          ...preparation,
          authorization.execute(await authorization.sign(wallet)),
        ];
      },
      onReceipt: (receipt) => {
        if (!isOpen)
          setCompleted({
            owner: snapshot.owner,
            result: {
              side: snapshot.side,
              amount: settlingBalances ? 0n : values.amount,
              size: values.size,
              returned: multiplyPayout(
                receipt,
                address,
                snapshot.account,
                snapshot.owner,
              ),
              mode: "confirmed",
            },
          });
        retryRefresh();
      },
    };
  }
  async function prepareOpen(side: MultiplySide) {
    if (!realOwner || !metadata) throw new Error("Market unavailable");
    setLock(true);
    try {
      const snapshot = await client.discoverRentals({
        baseTick: reference?.baseTick ?? metadata.baseTick,
        stepTicks: metadata.stepTicks,
      });
      const quote = await client.quoteOpeningRoute(
        { owner: realOwner, market, amount, multiplier, side },
        snapshot,
      );
      return await walletAction(await client.quoteMultiply(quote));
    } finally {
      setLock(false);
    }
  }
  async function prepareClose() {
    if (!realOwner) throw new Error("Wallet unavailable");
    setLock(true);
    try {
      return await walletAction(await client.quoteClose(realOwner));
    } finally {
      setLock(false);
    }
  }

  let virtualReturn: bigint | undefined;
  if (virtualActive && referencePrice && !price.isError) {
    try {
      virtualReturn =
        now >= virtualActive.maturity
          ? 0n
          : virtualValue(virtualActive, referencePrice);
    } catch {}
  }
  const position = active
    ? active.position
    : virtualActive
      ? {
          amount: BigInt(virtualActive.amount),
          size: BigInt(virtualActive.amount) * BigInt(virtualActive.multiplier),
        }
      : undefined;
  const side = active?.side ?? virtualActive?.side ?? result?.side;
  const activeReturn = active ? live?.simulation.returnAmount : virtualReturn;
  const maturity =
    active?.maturity ?? (virtualActive ? BigInt(virtualActive.maturity) : null);
  const shareResult: Result | undefined =
    result ??
    (position && activeReturn !== undefined
      ? {
          ...position,
          side: side ?? null,
          returned: activeReturn,
          mode: virtual ? "virtual" : "simulated",
        }
      : undefined);

  return (
    <section
      className="mx-auto max-w-[470px] pt-8 pb-4 sm:pt-14"
      aria-label="Multiply"
    >
      <div className="space-y-7 rounded-3xl border border-white/10 bg-linear-to-b from-emerald-950/25 to-card px-5 py-7 text-center shadow-xl sm:px-8 sm:py-9">
        <header className="relative grid justify-items-center gap-1">
          {!invalid && (opening || result || (position && maturity)) && (
            <Button
              variant="outline"
              size="sm"
              className="absolute top-0 right-0"
              onClick={() => void share(shareResult)}
            >
              <Share2 aria-hidden="true" />
              {shared ? "Copied" : "Share"}
            </Button>
          )}
          <div className="text-4xl" aria-hidden="true">
            👑
          </div>
          <div className="flex flex-wrap items-center justify-center gap-1">
            <MarketSelector market={market} symbol={symbol} />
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
            <p className="text-sm text-muted-foreground">
              {result.mode === "confirmed"
                ? "Confirmed result"
                : "Virtual result"}
            </p>
            {result.amount > 0n && (
              <Pnl
                value={result.returned - result.amount}
                amount={result.amount}
                decimals={decimals}
              />
            )}
            <Metric
              label={
                result.mode === "confirmed"
                  ? "Returned to wallet"
                  : "Simulated return"
              }
            >
              {money(result.returned, decimals)}
            </Metric>
            <Button
              className="w-full"
              onClick={() => {
                if (result.mode === "virtual") updateVirtual(null);
                else setCompleted(undefined);
                setPreset(defaultAmount);
                setMultiplier(minimum);
              }}
            >
              Play again
            </Button>
          </div>
        ) : position && maturity ? (
          <div className="space-y-5">
            {activeReturn === undefined ? (
              <p className="py-2 text-sm text-muted-foreground">
                {stale
                  ? "Simulation stale · Close unavailable"
                  : "Close unavailable"}
              </p>
            ) : (
              <>
                <Pnl
                  value={activeReturn - position.amount}
                  amount={position.amount}
                  decimals={decimals}
                />
                <p className="text-xs text-muted-foreground">
                  {virtual ? "Hypothetical PnL" : "Simulated onchain PnL"}
                </p>
              </>
            )}
            <div className="space-y-2 border-y border-border py-3 text-left">
              <Metric label="Amount">{money(position.amount, decimals)}</Metric>
              <Metric label="Multiplier">
                {ratioText(position.size, position.amount)}×
              </Metric>
              <Metric label="Position size">
                {money(position.size, decimals)}
              </Metric>
              <Metric label="Time remaining">
                {now ? timeLeft(maturity, now) : "—"}
              </Metric>
            </div>
            {virtual ? (
              <Button
                className="w-full"
                disabled={activeReturn === undefined}
                onClick={() => {
                  if (virtualActive && activeReturn !== undefined)
                    updateVirtual({
                      ...virtualActive,
                      result: activeReturn.toString(),
                    });
                }}
              >
                {activeReturn === undefined
                  ? "Close unavailable"
                  : `Close · ${money(activeReturn, decimals)}`}
              </Button>
            ) : (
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
            )}
          </div>
        ) : recovery ? (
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
        ) : (
          <div className="space-y-5">
            <div
              className="grid grid-cols-3 gap-2"
              role="group"
              aria-label="Amount"
            >
              {[1, 5, 10].map((value) => (
                <Button
                  key={value}
                  type="button"
                  className="h-11"
                  aria-pressed={preset === value}
                  variant={preset === value ? "secondary" : "outline"}
                  onClick={() => {
                    setPreset(value);
                    setMultiplier(minimum);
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
                  aria-label={`Custom ${quoteSymbol} amount`}
                  inputMode="decimal"
                  value={custom}
                  onChange={(event) => {
                    setCustom(event.target.value);
                    setMultiplier(minimum);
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
                disabled={maxMultiplier === minimum && multiplier === minimum}
                onChange={(event) => setMultiplier(Number(event.target.value))}
              />
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{minimum}×</span>
                {maximum.data &&
                  Math.max(
                    maximum.data.pump.maximum,
                    maximum.data.dump.maximum,
                  ) >= minimum && (
                    <span>
                      {maxMultiplier}× {virtual ? "QUOTED MAX" : "MAX"}
                    </span>
                  )}
              </div>
            </div>
            <div className="rounded-xl bg-muted/40 px-4 py-3 text-left">
              <Metric label="Position size" className="text-md">
                {amount ? money(selectedSize, decimals) : "—"}
              </Metric>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {(["dump", "pump"] as const).map((direction) =>
                virtual ? (
                  <Button
                    key={direction}
                    className={`h-12 font-semibold ${directionStyle[direction]}`}
                    disabled={
                      !amount ||
                      !referencePrice ||
                      (multiplier !== minimum && !selected.data?.[direction])
                    }
                    onClick={() => {
                      if (referencePrice)
                        updateVirtual({
                          side: direction,
                          amount: amount.toString(),
                          multiplier,
                          entry: referencePrice,
                          maturity:
                            Math.floor(Date.now() / 1000) +
                            Number(MULTIPLY_TERM),
                        });
                    }}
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
                      state.isError || !selected.data?.[direction] || lock
                    }
                    prepare={() => prepareOpen(direction)}
                  />
                ),
              )}
            </div>
            {virtual && !referencePrice && (
              <p className="text-xs text-muted-foreground">
                Market reference unavailable
              </p>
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
      {!invalid && (
        <div className="mt-4 flex items-center justify-center gap-3 text-sm font-medium text-muted-foreground">
          <span className={virtual ? "text-foreground" : undefined}>
            Simulation
          </span>
          <Switch
            aria-label="Onchain"
            checked={!virtual}
            disabled={!canGoOnchain}
            onCheckedChange={(onchain) => setPractice(!onchain)}
            title={
              !onchainDeployed
                ? "Onchain mode requires a deployment on this network"
                : !connection.address
                  ? "Connect a wallet to use Onchain mode"
                  : undefined
            }
          />
          <span className={!virtual ? "text-foreground" : undefined}>
            Onchain
          </span>
        </div>
      )}
    </section>
  );
}
