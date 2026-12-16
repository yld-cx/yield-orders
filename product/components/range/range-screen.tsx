"use client";

import { useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import { useConnection } from "wagmi";
import {
  MAX_TICK,
  MIN_TICK,
  PRODUCT_MARKET,
  QUERY_TIMING,
  TICK_SPACING,
  UNIT,
  type Token,
} from "@yld-cx/sdk";
import {
  allocateRange,
  decimalFraction,
  explainError,
  getNetwork,
  lensAbi,
  MAX_RANGE_TICKS,
  priceAtTick,
  RANGE_DAYS,
  RANGE_OPEN_LIMIT,
  RangeClient,
  rangeNetwork,
  RangeSide,
  RangeStatus,
  rangeTick,
  snappedPrice,
  type RangeAmounts,
  type RangeMarket,
  type RangeSelection,
  type RangeState,
} from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import { Input } from "@yld-cx/ui/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@yld-cx/ui/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@yld-cx/ui/components/ui/tabs";
import {
  AmountInput,
  Message,
  Metric,
} from "@/components/forms/financial-fields";
import { MarketPairForm } from "@/components/markets/market-pair-form";
import { RangeYieldBook } from "@/components/markets/yield-book";
import { PositionId } from "@/components/positions/position-id";
import {
  TransactionFlow,
  type PreparedWalletAction,
} from "@/components/transactions/transaction-flow";
import {
  NetworkGuard,
  WalletConnect,
} from "@/components/wallet/wallet-connect";
import { useMarket } from "@/hooks/use-market";
import { calculatedBaseTick, priceText, tickPrice } from "@/lib/market-values";
import { rangePath } from "@/lib/range-route";
import { queryKeys } from "@/lib/query-keys";
import { getSdk } from "@/lib/rpc";
import { amountText, shortAddress } from "@/lib/utils";

type Display = readonly [Token, Token];
const minimumTick = Math.ceil(MIN_TICK / TICK_SPACING) * TICK_SPACING;
const maximumTick = Math.floor(MAX_TICK / TICK_SPACING) * TICK_SPACING;

function assetQuote(market: RangeMarket, tokens: Display): Display {
  return market.sellDirection === 0 ? tokens : [tokens[1], tokens[0]];
}

function MarketSelector({
  market,
  tokens,
}: {
  market: RangeMarket;
  tokens?: Display;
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

export function RangeScreen({ market }: { market: RangeMarket }) {
  return (
    <MarketRange key={`${market.network}/${market.key}`} market={market} />
  );
}

function MarketRange({ market }: { market: RangeMarket }) {
  const [index, setIndex] = useState(0n);
  const metadata = useMarket(market.network, market.key);
  const tokens =
    metadata.market &&
    assetQuote(market, [metadata.market.token0, metadata.market.token1]);
  const connection = useConnection();
  const sdk = getSdk(market.network);
  const deployed = !!rangeNetwork(market.chainId).address;
  const owner = connection.address;
  const client = useMemo(
    () =>
      owner
        ? new RangeClient(sdk, { owner, market, positionIndex: index })
        : undefined,
    [owner, sdk, market, index],
  );
  const exists = metadata.pair.data?.[3] === true;
  const state = useQuery({
    queryKey: queryKeys.rangePosition(market.network, market.key, owner, index),
    queryFn: () => client!.read(),
    enabled: !!client && deployed && exists,
    refetchInterval: QUERY_TIMING.liveRefresh,
  });
  const position = state.isError ? undefined : state.data;
  const reference = useQuery({
    queryKey: ["range-reference", market.network, market.key],
    queryFn: () =>
      sdk.publicClient.readContract({
        address: sdk.lens,
        abi: lensAbi,
        functionName: "getReference",
        args: [market.pairId],
      }),
    enabled: exists,
  });
  const spot =
    metadata.market &&
    calculatedBaseTick(metadata.market.token0, metadata.market.token1);
  const [bid, ask, hasBid, hasAsk] = reference.data ?? [0, 0, false, false];
  const existing = hasAsk ? ask : hasBid ? bid : undefined;
  const anchor = spot ?? existing;
  const isManagement = position && position.state !== RangeStatus.Empty;

  return (
    <section
      className="mx-auto max-w-[500px] px-3 pt-8 pb-6 sm:pt-14"
      aria-label="Range"
    >
      <PositionId label="Dual Investment" index={index} onChange={setIndex} />
      <div className="space-y-5 rounded-3xl border border-white/10 bg-linear-to-b from-emerald-950/25 to-card px-4 py-6 shadow-xl sm:px-7">
        <div className="space-y-1.5">
          <h1 className="text-sm font-semibold">Yield Market</h1>
          <MarketSelector market={market} tokens={tokens} />
        </div>
        {!deployed && (
          <Message>
            Range is awaiting deployment on {getNetwork(market.network).name}.
          </Message>
        )}
        {metadata.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            Loading Yield Market…
          </p>
        ) : metadata.error || !tokens ? (
          <Message>Could not load the Yield Market.</Message>
        ) : !exists ? (
          <Message>Choose an existing weekly Yield Market.</Message>
        ) : state.isError ? (
          <div className="space-y-3">
            <Message>
              Could not read this Position ID. {explainError(state.error)}
            </Message>
            <Button variant="outline" onClick={() => void state.refetch()}>
              Retry
            </Button>
          </div>
        ) : client && deployed && !position ? (
          <p role="status" className="text-sm text-muted-foreground">
            Reading position…
          </p>
        ) : isManagement ? (
          <ManageRange
            key={`${owner}/${index}`}
            state={position}
            client={client!}
            tokens={tokens}
            refresh={() => void state.refetch()}
          />
        ) : (
          <OpenRange
            key={`${owner}/${index}`}
            client={client}
            tokens={tokens}
            market={market}
            anchor={anchor}
            spot={spot}
            enabled={!!position && deployed}
            refresh={() => void state.refetch()}
          />
        )}
        {owner && deployed && <NetworkGuard chainId={market.chainId} />}
      </div>
    </section>
  );
}

function useBalance(market: RangeMarket, token: Token, owner?: Address) {
  const query = useQuery({
    queryKey: queryKeys.balance(market.network, token.address, owner),
    queryFn: () =>
      getSdk(market.network).balance(token.address as Address, owner!),
    enabled: !!owner,
    refetchInterval: QUERY_TIMING.liveRefresh,
  });
  return owner
    ? {
        ...query,
        value: query.isError ? undefined : query.data,
        decimals: token.decimals,
      }
    : undefined;
}

function readAmount(input: string, decimals: number) {
  if (input === "") return 0n;
  const [numerator, denominator] = decimalFraction(input);
  const scaled = numerator * 10n ** BigInt(decimals);
  if (scaled % denominator !== 0n)
    throw new Error(`This token supports ${decimals} decimal places`);
  return scaled / denominator;
}

function amount(value: bigint, token: Token, scaled = false) {
  const text = amountText(
    value < 0n ? -value : value,
    token.decimals + (scaled ? 36 : 0),
  );
  return `${value < 0n ? "−" : ""}${text} ${token.symbol}`;
}

function both(values: RangeAmounts, tokens: Display, scaled = false) {
  return [
    amount(values.asset, tokens[0], scaled),
    amount(values.quote, tokens[1], scaled),
  ] as const;
}

function Lines({ values }: { values: readonly string[] }) {
  return (
    <>
      {values.map((value, i) => (
        <span className="block" key={i}>
          {value}
        </span>
      ))}
    </>
  );
}

function Action({
  label,
  market,
  disabled,
  prepare,
}: {
  label: string;
  market: RangeMarket;
  disabled?: boolean;
  prepare: () => Promise<PreparedWalletAction>;
}) {
  return (
    <TransactionFlow
      label={label}
      network={market.network}
      disabled={disabled}
      prepare={prepare}
      showNetworkGuard={false}
      triggerClassName="w-full"
    />
  );
}

function OpenRange({
  client,
  enabled,
  market,
  tokens,
  anchor,
  spot,
  refresh,
}: {
  client?: RangeClient;
  enabled: boolean;
  market: RangeMarket;
  tokens: Display;
  anchor?: number;
  spot?: number;
  refresh: () => void;
}) {
  const [assetText, setAssetText] = useState("");
  const [quoteText, setQuoteText] = useState("");
  const [side, setSide] = useState<RangeSide>(RangeSide.Buy);
  const [selected, setSelected] = useState(new Map<number, RangeSide>());
  const [inverted, setInverted] = useState(false);
  const [count, setCount] = useState<number>(PRODUCT_MARKET.visibleRows);
  const [start, setStart] = useState<number>();
  const [anchorInput, setAnchorInput] = useState("");
  const [anchorError, setAnchorError] = useState("");
  const asset = useBalance(market, tokens[0], client?.key.owner);
  const quote = useBalance(market, tokens[1], client?.key.owner);
  const sign = market.sellDirection === 0 ? 1 : -1;
  const defaultStart =
    anchor === undefined
      ? undefined
      : anchor * sign - Math.floor(count / 2) * TICK_SPACING;
  const rawStart = start ?? defaultStart;
  const highestStart = maximumTick - (count - 1) * TICK_SPACING;
  const first =
    rawStart === undefined
      ? undefined
      : Math.max(minimumTick, Math.min(highestStart, rawStart));
  const display: Display = inverted ? [tokens[1], tokens[0]] : tokens;
  const picks: RangeSelection[] = [...selected].map(([priceTick, side]) => ({
    priceTick,
    side,
  }));
  let amounts: RangeAmounts | undefined;
  let inputError = "";
  const visibleAllocations = new Map<number, string>();
  try {
    amounts = {
      asset: readAmount(assetText, tokens[0].decimals),
      quote: readAmount(quoteText, tokens[1].decimals),
    };
    for (const direction of [RangeSide.Buy, RangeSide.Sell]) {
      const orders = picks.filter((pick) => pick.side === direction);
      if (orders.length === 0) continue;
      const sell = direction === RangeSide.Sell;
      try {
        const { allocations } = allocateRange(market, orders, {
          asset: sell ? amounts.asset : 0n,
          quote: sell ? 0n : amounts.quote,
        });
        for (const tick of allocations)
          visibleAllocations.set(
            sell ? tick.priceTick : -tick.priceTick,
            amount(tick.amount, tokens[sell ? 0 : 1]),
          );
      } catch {}
    }
    if (picks.length > 0 || amounts.asset > 0n || amounts.quote > 0n)
      allocateRange(market, picks, amounts);
    if (
      (asset?.value !== undefined && amounts.asset > asset.value) ||
      (quote?.value !== undefined && amounts.quote > quote.value)
    )
      inputError = "Insufficient wallet balance.";
  } catch (error) {
    inputError = explainError(error);
  }
  const crossed =
    spot !== undefined &&
    picks.some((pick) =>
      pick.side === RangeSide.Buy
        ? pick.priceTick >= spot * sign
        : pick.priceTick <= spot * sign,
    );
  function changeTick(tick: number) {
    setSelected((previous) => {
      const next = new Map(previous);
      if (next.get(tick) === side) next.delete(tick);
      else if (next.has(tick) || next.size < RANGE_OPEN_LIMIT)
        next.set(tick, side);
      return next;
    });
  }
  const rows =
    first === undefined
      ? []
      : Array.from({ length: count }, (_, i) => {
          const priceTick =
            first + (inverted ? i : count - i - 1) * TICK_SPACING;
          const direction = selected.get(priceTick);
          const sell = direction !== RangeSide.Buy;
          const source = tokens[sell ? 0 : 1];
          let select: (() => void) | undefined;
          try {
            rangeTick(market, { priceTick, side });
            if (
              direction === side ||
              direction ||
              selected.size < RANGE_OPEN_LIMIT
            )
              select = () => changeTick(priceTick);
          } catch {}
          return {
            key: String(priceTick),
            direction,
            select,
            price: priceText(
              tickPrice(
                {
                  priceX128: priceAtTick(sell ? priceTick : -priceTick),
                  asset: source.address as Address,
                },
                display,
              ),
            ),
            cells: [visibleAllocations.get(priceTick) ?? "—"],
          };
        });

  async function prepare(): Promise<PreparedWalletAction> {
    if (!client || !amounts || inputError)
      throw new Error("Complete funding and tick selection");
    const plan = await client.prepareOpenRange(picks, amounts);
    return {
      ...plan,
      kind: "prepared-wallet",
      owner: client.key.owner,
      onReceipt: refresh,
      details: [
        { label: "Provide", value: both(amounts, tokens).join(" + ") },
        { label: "Selected ticks", value: String(plan.allocations.length) },
        { label: "Gas estimate", value: plan.gas.toLocaleString("en-US") },
      ],
      explanation:
        "Funding is split equally across selected ticks for each token. Linked conversions reinvest proceeds into the grid.",
    };
  }

  return (
    <div className="space-y-4">
      <AmountInput
        label={`Provide ${tokens[0].symbol}`}
        value={assetText}
        onChange={setAssetText}
        symbol={tokens[0].symbol}
        balance={asset}
      />
      <AmountInput
        label={`Provide ${tokens[1].symbol}`}
        value={quoteText}
        onChange={setQuoteText}
        symbol={tokens[1].symbol}
        balance={quote}
      />
      <Tabs value={side} onValueChange={(value) => setSide(value as RangeSide)}>
        <TabsList
          className="grid w-full grid-cols-2"
          aria-label="Direction for tick selection"
        >
          <TabsTrigger value={RangeSide.Buy} data-intent="bid">
            Buy
          </TabsTrigger>
          <TabsTrigger value={RangeSide.Sell} data-intent="ask">
            Sell
          </TabsTrigger>
        </TabsList>
      </Tabs>
      {anchor === undefined && (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            try {
              const tick = snappedPrice(
                anchorInput,
                tokens[0].decimals,
                tokens[1].decimals,
                TICK_SPACING,
              );
              setStart(tick.priceTick - Math.floor(count / 2) * TICK_SPACING);
              setAnchorError("");
            } catch (error) {
              setAnchorError(explainError(error));
            }
          }}
        >
          <Input
            aria-label={`Price anchor in ${tokens[1].symbol}`}
            placeholder={`Price in ${tokens[1].symbol}`}
            inputMode="decimal"
            value={anchorInput}
            onChange={(event) => setAnchorInput(event.target.value)}
          />
          <Button type="submit" variant="outline">
            Go to price
          </Button>
        </form>
      )}
      {anchorError && <Message>{anchorError}</Message>}
      <RangeYieldBook
        rows={rows}
        columns={["Allocation"]}
        quote={display[1].symbol}
        count={count}
        onCount={setCount}
        onInvert={() => setInverted(!inverted)}
        onHigher={
          first !== undefined &&
          (inverted ? first > minimumTick : first < highestStart)
            ? () => setStart(first + (inverted ? -1 : 1) * count * TICK_SPACING)
            : undefined
        }
        onLower={
          first !== undefined &&
          (inverted ? first < highestStart : first > minimumTick)
            ? () => setStart(first + (inverted ? 1 : -1) * count * TICK_SPACING)
            : undefined
        }
      />
      <div className="border-t pt-2">
        <Metric label="Rental term">{RANGE_DAYS}d</Metric>
        <Metric label="Selected ticks">
          {selected.size} / {MAX_RANGE_TICKS}
        </Metric>
        <Metric label="Buy / Sell">
          {picks.filter((pick) => pick.side === RangeSide.Buy).length} /{" "}
          {picks.filter((pick) => pick.side === RangeSide.Sell).length}
        </Metric>
      </div>
      {selected.size === RANGE_OPEN_LIMIT && (
        <Message>
          Up to {RANGE_OPEN_LIMIT} ticks can be funded in one opening.
        </Message>
      )}
      {inputError && <Message>{inputError}</Message>}
      {crossed && (
        <Message>
          Some selected orders could execute immediately at the current
          reference price.
        </Message>
      )}
      {!client && <WalletConnect />}
      <Action
        label="Open Range"
        market={market}
        disabled={
          !enabled ||
          !amounts ||
          !!inputError ||
          picks.length === 0 ||
          asset?.isError ||
          quote?.isError
        }
        prepare={prepare}
      />
    </div>
  );
}

function currentValue(principalX36: RangeAmounts, tokens: Display) {
  let total = 0n;
  try {
    for (const [value, token] of [
      [principalX36.asset, tokens[0]],
      [principalX36.quote, tokens[1]],
    ] as const) {
      if (value === 0n) continue;
      if (!token.priceUsd) return null;
      const [numerator, denominator] = decimalFraction(String(token.priceUsd));
      if (numerator <= 0n) return null;
      total +=
        (value * numerator * 100n) /
        (denominator * 10n ** BigInt(token.decimals) * UNIT);
    }
  } catch {
    return null;
  }
  return `$${amountText(total, 2, 2)}`;
}

function ManageRange({
  state,
  client,
  tokens,
  refresh,
}: {
  state: RangeState;
  client: RangeClient;
  tokens: Display;
  refresh: () => void;
}) {
  const [inverted, setInverted] = useState(false);
  const [count, setCount] = useState<number>(PRODUCT_MARKET.visibleRows);
  const [page, setPage] = useState(0);
  const { market, owner } = state.key;
  const active =
    state.state === RangeStatus.Active || state.state === RangeStatus.Closing;
  const exiting = state.state === RangeStatus.Exiting;
  const recover = state.state === RangeStatus.Recoverable;
  const display: Display = inverted ? [tokens[1], tokens[0]] : tokens;
  const items = state.ordered
    .flatMap((pool) =>
      pool.rows.filter((row) =>
        active
          ? row.availableX36 > 0n || row.rentedX36 > 0n
          : row.pendingX36 > 0n || row.fullClaim > 0n,
      ),
    )
    .sort((a, b) => {
      const x = a.isAsset ? a.tick.priceTick : -a.tick.priceTick;
      const y = b.isAsset ? b.tick.priceTick : -b.tick.priceTick;
      return inverted ? x - y : y - x;
    });
  const visible = Math.min(page, Math.max(0, items.length - count));
  const rows = items.slice(visible, visible + count).map((row) => {
    const token = tokens[row.isAsset ? 0 : 1];
    return {
      key: row.id.toString(),
      direction: row.isAsset ? RangeSide.Sell : RangeSide.Buy,
      price: priceText(tickPrice(row.tick, display)),
      cells: (active
        ? [
            [row.availableX36, true],
            [row.rentedX36, true],
          ]
        : [
            [row.pendingX36, true],
            [row.collectible, false],
          ]
      ).map(([value, scaled]) =>
        value === 0n ? "—" : amount(value as bigint, token, !!scaled),
      ),
    };
  });
  const walletAction = (
    plan: Pick<PreparedWalletAction, "revalidate" | "calls" | "requiresBatch">,
    details: PreparedWalletAction["details"],
    explanation: string,
  ): PreparedWalletAction => ({
    ...plan,
    kind: "prepared-wallet",
    owner,
    onReceipt: refresh,
    details,
    explanation,
  });
  const value = active ? currentValue(state.principalX36, tokens) : null;

  if (state.state === RangeStatus.Unsupported)
    return (
      <Message>
        This account contains activity outside the selected Range market. Review
        its positions in your Safe.
      </Message>
    );

  return (
    <div className="space-y-4">
      {state.external && (
        <Message>
          External activity was detected. Check your Safe for any activity
          outside this Range.
        </Message>
      )}
      {state.state === RangeStatus.Closing && (
        <p className="font-medium">Closing</p>
      )}
      {active && (
        <>
          {value && <Metric label="Position value">{value}</Metric>}
          <div className="grid gap-2">
            {both(state.principalX36, tokens, true).map((text) => (
              <p
                key={text}
                className="rounded-lg border bg-muted/30 px-3 py-2 text-sm tabular-nums"
              >
                {text}
              </p>
            ))}
          </div>
        </>
      )}
      {exiting && (
        <>
          <p className="font-medium">Exiting</p>
          <Metric label="Pending settlement">
            <Lines values={both(state.pendingX36, tokens, true)} />
          </Metric>
          <Metric label="Collectible">
            <Lines values={both(state.collectible, tokens)} />
          </Metric>
        </>
      )}
      {(active || exiting) && (
        <RangeYieldBook
          rows={rows}
          columns={
            active ? ["Available", "Rented"] : ["Pending", "Collectible"]
          }
          quote={display[1].symbol}
          count={count}
          onCount={setCount}
          onInvert={() => {
            setInverted(!inverted);
            setPage(0);
          }}
          onHigher={
            visible > 0
              ? () => setPage(Math.max(0, visible - count))
              : undefined
          }
          onLower={
            visible + count < items.length
              ? () => setPage(visible + count)
              : undefined
          }
        />
      )}
      {active && (
        <div className="border-t pt-2">
          <Metric label="Rental term">{RANGE_DAYS}d</Metric>
          <Metric label="Linked ticks">{state.active.length}</Metric>
          <Metric
            label={
              <span title="Estimated growth from linked grid trading, expressed in both market tokens. Already reinvested into your liquidity.">
                Range Yield
              </span>
            }
          >
            {state.rangeYield ? (
              <Lines
                values={both(state.rangeYield, tokens).map((text, i) =>
                  (i === 0
                    ? state.rangeYield!.asset
                    : state.rangeYield!.quote) > 0n
                    ? `+${text}`
                    : text,
                )}
              />
            ) : (
              "Unavailable"
            )}
          </Metric>
          <Metric
            label={
              <span title="Currently collectible yield from rental repayments. Collected separately from your liquidity.">
                {state.state === RangeStatus.Closing || state.external
                  ? "Collectible"
                  : "Rent Yield"}
              </span>
            }
          >
            <Lines values={both(state.collectible, tokens)} />
          </Metric>
        </div>
      )}
      {exiting && (
        <p className="text-sm text-muted-foreground">
          {state.pendingX36.asset > 0n || state.pendingX36.quote > 0n
            ? "Remaining liquidity becomes collectible as rentals settle."
            : "Remaining claims become collectible as they vest."}{" "}
          You can open another Position ID.
        </p>
      )}
      {recover && (
        <>
          <p className="font-medium">Recovery available</p>
          <Lines
            values={both(
              {
                asset: state.balances.asset + state.collectible.asset,
                quote: state.balances.quote + state.collectible.quote,
              },
              tokens,
            )}
          />
          <Action
            label="Recover"
            market={market}
            prepare={async () => {
              const plan = await client.prepareRecoverRange();
              return walletAction(
                plan,
                [
                  {
                    label: "Estimated payout",
                    value: both(plan.payout, tokens).join(" + "),
                  },
                  {
                    label: "Gas estimate",
                    value: plan.gas.toLocaleString("en-US"),
                  },
                ],
                state.needsClearance
                  ? "Verification of accumulated tick records can take multiple transactions."
                  : "Recover available tokens, clear residual approvals and prepare this Position ID for reuse.",
              );
            }}
          />
        </>
      )}
      {(active || exiting) && (
        <Action
          label="Collect"
          market={market}
          disabled={!state.canCollect}
          prepare={async () => {
            const plan = await client.prepareCollectRange();
            return walletAction(
              plan,
              [
                {
                  label: "Estimated payout",
                  value: both(plan.payout, tokens).join(" + "),
                },
                {
                  label: "Gas estimate",
                  value: plan.gas.toLocaleString("en-US"),
                },
              ],
              "Collecting restarts vesting on affected ticks. Settlement can require more than one transaction.",
            );
          }}
        />
      )}
      {active && (
        <>
          <Action
            label={
              state.state === RangeStatus.Closing
                ? "Continue Close"
                : "Close Range"
            }
            market={market}
            disabled={!state.canClose}
            prepare={async () => {
              const plan = await client.prepareCloseRange();
              const details = [
                {
                  label: "Immediate withdrawal",
                  value: both(plan.immediate, tokens).join(" + "),
                },
                {
                  label: "Payable Rent Yield",
                  value: both(plan.rent, tokens).join(" + "),
                },
                {
                  label: "Pending settlement",
                  value: both(plan.pendingX36, tokens, true).join(" + "),
                },
                {
                  label: "Unvested yield forfeited",
                  value: both(plan.forfeitedX36, tokens, true).join(" + "),
                },
                {
                  label: "Gas estimate",
                  value: plan.gas.toLocaleString("en-US"),
                },
              ];
              if (plan.remainingPools)
                details.push({
                  label: "Linked ticks remaining after this batch",
                  value: String(plan.remainingPools),
                });
              return walletAction(
                plan,
                details,
                "Available liquidity is returned to your wallet. Pending rentals stay attached to this Position ID until settlement.",
              );
            }}
          />
          {!state.canClose && (
            <p className="text-xs text-muted-foreground">
              Close is available after blockchain time advances past your last
              Supply or Collect.
            </p>
          )}
        </>
      )}
    </div>
  );
}
