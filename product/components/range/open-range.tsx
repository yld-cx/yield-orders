import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import {
  MAX_TICK,
  MIN_TICK,
  PRODUCT_MARKET,
  QUERY_TIMING,
  TICK_SPACING,
  type Token,
} from "@yld-cx/sdk";
import {
  allocateRange,
  decimalFraction,
  explainError,
  linkedCounterpart,
  priceAtTick,
  RANGE_DAYS,
  RANGE_OPEN_LIMIT,
  RangeSide,
  rangeTick,
  snappedPrice,
  type RangeAmounts,
  type RangeClient,
  type RangeMarket,
  type RangeSelection,
} from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import { Input } from "@yld-cx/ui/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@yld-cx/ui/components/ui/tabs";
import {
  AmountInput,
  Message,
  Metric,
} from "@/components/forms/financial-fields";
import type { PreparedWalletAction } from "@/components/transactions/transaction-flow";
import { NetworkGuard } from "@/components/wallet/wallet-connect";
import { priceText, tickPrice } from "@/lib/market-values";
import { queryKeys } from "@/lib/query-keys";
import { getSdk } from "@/lib/rpc";
import { RangeAction } from "./range-action";
import { rangeAmount, rangeAmounts, type RangeTokens } from "./range-amounts";
import { RangePanel, RangePanels } from "./range-layout";
import { RangeYieldBook } from "./range-yield-book";

const minimumTick = Math.ceil(MIN_TICK / TICK_SPACING) * TICK_SPACING;
const maximumTick = Math.floor(MAX_TICK / TICK_SPACING) * TICK_SPACING;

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

export function OpenRange({
  client,
  enabled,
  market,
  tokens,
  anchor,
  spot,
  refresh,
  marketHeader,
  networkGuard,
}: {
  client?: RangeClient;
  enabled: boolean;
  market: RangeMarket;
  tokens: RangeTokens;
  anchor?: number;
  spot?: number;
  refresh: () => void;
  marketHeader: ReactNode;
  networkGuard: ReactNode;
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
  const display: RangeTokens = inverted ? [tokens[1], tokens[0]] : tokens;
  const picks: RangeSelection[] = [...selected].map(([priceTick, side]) => ({
    priceTick,
    side,
  }));
  const gridTicks = new Set(selected.keys());
  for (const pick of picks) {
    const tick = rangeTick(market, pick);
    const counterpart = linkedCounterpart(
      market.pairId,
      tick.direction,
      tick.priceTick,
    );
    gridTicks.add(
      pick.side === RangeSide.Buy
        ? counterpart.priceTick
        : -counterpart.priceTick,
    );
  }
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
            rangeAmount(tick.amount, tokens[sell ? 0 : 1]),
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
            inGrid: gridTicks.has(priceTick),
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
        { label: "Provide", value: rangeAmounts(amounts, tokens).join(" + ") },
        { label: "Selected ticks", value: String(plan.allocations.length) },
        { label: "Gas estimate", value: plan.gas.toLocaleString("en-US") },
      ],
      explanation:
        "Funding is split equally across selected ticks for each token. Linked conversions reinvest proceeds into the grid.",
    };
  }

  return (
    <RangePanels>
      <RangePanel label="Tick selection">
        {marketHeader}
        <Tabs
          value={side}
          onValueChange={(value) => setSide(value as RangeSide)}
        >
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
        {anchorError && <Message className="my-0">{anchorError}</Message>}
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
              ? () =>
                  setStart(first + (inverted ? -1 : 1) * count * TICK_SPACING)
              : undefined
          }
          onLower={
            first !== undefined &&
            (inverted ? first < highestStart : first > minimumTick)
              ? () =>
                  setStart(first + (inverted ? 1 : -1) * count * TICK_SPACING)
              : undefined
          }
        />
      </RangePanel>
      <RangePanel label="Funding">
        <AmountInput
          className="my-0"
          label={`Provide ${tokens[0].symbol}`}
          value={assetText}
          onChange={setAssetText}
          symbol={tokens[0].symbol}
          balance={asset}
        />
        <AmountInput
          className="my-0"
          label={`Provide ${tokens[1].symbol}`}
          value={quoteText}
          onChange={setQuoteText}
          symbol={tokens[1].symbol}
          balance={quote}
        />
        <div>
          <Metric label="Rental term">{RANGE_DAYS}d</Metric>
          <Metric label="Selected ticks">
            {selected.size} / {RANGE_OPEN_LIMIT}
          </Metric>
          <Metric label="Buy / Sell">
            {picks.filter((pick) => pick.side === RangeSide.Buy).length} /{" "}
            {picks.filter((pick) => pick.side === RangeSide.Sell).length}
          </Metric>
        </div>
        {selected.size === RANGE_OPEN_LIMIT && (
          <Message className="my-0">
            Up to {RANGE_OPEN_LIMIT} ticks can be funded in one opening.
          </Message>
        )}
        {inputError && <Message className="my-0">{inputError}</Message>}
        {crossed && (
          <Message className="my-0">
            Some selected orders could execute immediately at the current
            reference price.
          </Message>
        )}
        {!client && <NetworkGuard chainId={market.chainId} />}
        <RangeAction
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
        {networkGuard}
      </RangePanel>
    </RangePanels>
  );
}
