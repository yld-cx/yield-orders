"use client";
import {
  PERCENT_SCALE,
  UNIT,
  WITHDRAW_PERCENTAGES,
  TRANSACTION_DEFAULTS,
} from "@yld-cx/sdk";
import { Card, CardContent } from "@yld-cx/ui/components/ui/card";
import { Badge } from "@yld-cx/ui/components/ui/badge";
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useConnection } from "wagmi";
import type {
  ProviderPosition,
  TickState,
  UsePosition,
  Token,
} from "@yld-cx/sdk";
import {
  getNetwork,
  wideValue,
  tokenAmount,
  accruedRepayYield,
  explainError,
  type NetworkSlug,
} from "@yld-cx/sdk/ethereum";
import { canonicalPair, displayTokens } from "@yld-cx/sdk/registry";
import { getSdk } from "@/lib/rpc";
import { useToken } from "@/hooks/use-market";
import { amountText, timestampText } from "@/lib/utils";
import { withYieldSign, YIELD_SIGN } from "@/lib/yield";
import { priceText, tickPrice } from "@/lib/market-values";
import { Metric, Message } from "@/components/forms/financial-fields";
import LoadingScreen from "@/components/layout/loading-screen";
import { TransactionFlow } from "@/components/transactions/transaction-flow";
import { maxUint256 } from "viem";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@yld-cx/ui/components/ui/button";

function PositionCardLayout({
  network,
  tick,
  asset,
  quote,
  metrics,
  actions,
  children,
}: {
  network: NetworkSlug;
  tick: TickState;
  asset: Token;
  quote: Token;
  metrics: ReactNode;
  actions: ReactNode;
  children: ReactNode;
}) {
  const pair = canonicalPair(
      getNetwork(network).id,
      tick.asset,
      tick.quote,
    ).join(":"),
    natural = displayTokens({ token0: asset, token1: quote }),
    ask = natural[0].address.toLowerCase() === asset.address.toLowerCase();
  return (
    <Card className="min-w-0" data-slot="position-card">
      <CardContent className="space-y-3">
        <header className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <Link
            className="min-w-0 break-words font-semibold hover:underline"
            href={`/market/${network}/${pair}`}
            aria-label={`View ${natural[0].symbol} / ${natural[1].symbol} market`}
          >
            <h3>
              {natural[0].symbol} / {natural[1].symbol} ↗
            </h3>
          </Link>
          <p
            className={`min-w-0 break-words text-xs ${ask ? "text-ask" : "text-bid"}`}
          >
            {ask ? "Ask" : "Bid"} · {priceText(tickPrice(tick, natural))}{" "}
            {natural[1].symbol} per {natural[0].symbol}
          </p>
          <Badge className="sm:ml-auto">
            {tick.durationDays.toString()}D · {getNetwork(network).name}
          </Badge>
        </header>
        {(!asset.listed || !quote.listed) && (
          <p role="note" className="break-words text-xs text-primary">
            Unlisted token — verify the address in Details before transacting.
          </p>
        )}
        <div className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4 [&_dl]:my-0 [&_dl]:block [&_dl]:min-w-0 [&_dd]:mt-1 [&_dd]:max-w-none [&_dd]:text-left [&_dd]:wrap-anywhere">
          {metrics}
        </div>
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Position actions"
        >
          {actions}
        </div>
        <details className="border-t pt-2 text-xs">
          <summary className="w-fit cursor-pointer rounded-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
            Details
          </summary>
          <div className="mt-3 grid min-w-0 gap-x-6 sm:grid-cols-2 [&_dl]:min-w-0 [&_dd]:wrap-anywhere">
            {children}
          </div>
          <dl className="mt-3 grid min-w-0 gap-x-6 gap-y-2 wrap-anywhere text-muted-foreground sm:grid-cols-2">
            <div className="min-w-0">
              <dt>Asset · {asset.symbol}</dt>
              <dd>
                <code>{asset.address}</code>
              </dd>
            </div>
            <div className="min-w-0">
              <dt>Quote · {quote.symbol}</dt>
              <dd>
                <code>{quote.address}</code>
              </dd>
            </div>
          </dl>
        </details>
      </CardContent>
    </Card>
  );
}

function PositionLoading() {
  return (
    <Card className="min-w-0">
      <CardContent>
        <LoadingScreen className="min-h-32" label="Loading position…" />
      </CardContent>
    </Card>
  );
}

export function ProviderCard({
  network,
  tickId,
  linked,
  position,
  tick,
}: {
  network: NetworkSlug;
  tickId: bigint;
  linked: boolean;
  position: ProviderPosition;
  tick: TickState;
}) {
  const assetQuery = useToken(network, tick.asset),
    quoteQuery = useToken(network, tick.quote),
    account = useConnection();
  const [percent, setPercent] = useState<number>(PERCENT_SCALE);
  const collection = useQuery({
    queryKey: [
      "collect",
      network,
      account.address,
      tickId.toString(),
      linked,
      position.timestamp.toString(),
    ],
    queryFn: () =>
      getSdk(network).quoteCollect(account.address!, tickId, linked),
    enabled: !!account.address,
  });
  if (assetQuery.isError || quoteQuery.isError)
    return (
      <Message error>
        {explainError(assetQuery.error ?? quoteQuery.error)}
      </Message>
    );
  if (!assetQuery.data || !quoteQuery.data) return <PositionLoading />;
  const asset = assetQuery.data,
    quote = quoteQuery.data;
  const a = (n: bigint) => `${amountText(n, asset.decimals)} ${asset.symbol}`;
  const q = (n: bigint) => `${amountText(n, quote.decimals)} ${quote.symbol}`;
  const [leg, opposite] = position.legs;
  const principal = leg?.principalX36 ?? 0n;
  const active = tick.regularPrincipalX36 + tick.linkedPrincipalX36;
  const available = active ? (principal * tick.availableX36) / active : 0n;
  const ownership = linked ? position.shares : principal / UNIT;
  const selectedAmount =
    percent === PERCENT_SCALE
      ? ownership || principal
      : (ownership * BigInt(percent)) / BigInt(PERCENT_SCALE);
  const [collectAsset, collectQuote, pending] = collection.data ?? [
    0n,
    0n,
    false,
  ];
  return (
    <PositionCardLayout
      network={network}
      tick={tick}
      asset={asset}
      quote={quote}
      metrics={
        <>
          <Metric label="Available">{a(available / UNIT)}</Metric>
          <Metric label="In Use">{a((principal - available) / UNIT)}</Metric>
          <Metric label="Resolving">
            {a((leg?.exitPrincipalX36 ?? 0n) / UNIT)}
          </Metric>
          <Metric label="Collectible">
            {a(collectAsset)} · {q(collectQuote)}
          </Metric>
        </>
      }
      actions={
        <>
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label="Withdraw percentage"
          >
            {WITHDRAW_PERCENTAGES.map((p) => (
              <Button
                variant={percent === p ? "secondary" : "outline"}
                size="sm"
                key={p}
                aria-pressed={percent === p}
                onClick={() => setPercent(p)}
              >
                {p === PERCENT_SCALE ? "Max" : `${p}%`}
              </Button>
            ))}
          </div>
          <TransactionFlow
            key={`withdraw/${tickId}/${percent}`}
            network={network}
            showNetworkGuard={false}
            label="Preview Withdraw"
            asset={asset}
            quote={quote}
            disabled={selectedAmount === 0n}
            prepare={async () => {
              const sdk = getSdk(network);
              const block = await sdk.publicClient.getBlock();
              const current = await sdk.getEarnPosition(
                account.address!,
                tickId,
                linked,
                block.number,
              );
              const units = linked
                ? current.shares
                : (current.legs[0]?.principalX36 ?? 0n) / UNIT;
              const hasPrincipal = linked
                ? current.shares > 0n
                : (current.legs[0]?.principalX36 ?? 0n) > 0n;
              const amount =
                percent === PERCENT_SCALE && hasPrincipal
                  ? maxUint256
                  : (units * BigInt(percent)) / BigInt(PERCENT_SCALE);
              if (amount === 0n)
                throw new Error(
                  "No transferable principal for this percentage",
                );
              return {
                kind: "withdraw",
                tickId,
                amount,
                linked,
                minAssetOut: 0n,
                deadline:
                  block.timestamp + TRANSACTION_DEFAULTS.deadlineSeconds,
              };
            }}
          />
          <TransactionFlow
            network={network}
            showNetworkGuard={false}
            label="Preview Collect"
            asset={asset}
            quote={quote}
            disabled={
              collection.isSuccess &&
              collectAsset === 0n &&
              collectQuote === 0n &&
              !pending
            }
            prepare={async () => ({ kind: "collect", tickId, linked })}
            validatePreview={async (preview) => {
              if (
                !preview.collect ||
                preview.collect.some((amount) => amount > 0n)
              )
                return;
              const sdk = getSdk(network);
              const before = await sdk.getTick(tickId, preview.blockNumber);
              if (preview.tick?.settleCursor !== before.settleCursor) return;
              if (
                linked &&
                (
                  await sdk.quoteCollect(
                    preview.account,
                    tickId,
                    true,
                    preview.blockNumber,
                  )
                )[2]
              )
                return;
              throw new Error(
                "Nothing to collect yet. Wait for Yield to vest or liquidity to resolve.",
              );
            }}
          />
        </>
      }
    >
      <Metric label="Liquidity mode">{linked ? "Linked" : "Regular"}</Metric>
      <Metric label="Active Asset">
        {amountText(principal / UNIT, asset.decimals, asset.decimals)}{" "}
        {asset.symbol}
      </Metric>
      {opposite && (
        <Metric label="Active Quote">{q(opposite.principalX36 / UNIT)}</Metric>
      )}
      {leg && (
        <Metric label="Outstanding Yield">
          {a(
            (wideValue(leg.outstandingYield) +
              wideValue(leg.exitClaimsX36.yield)) /
              UNIT,
          )}
        </Metric>
      )}
    </PositionCardLayout>
  );
}

export function UseCard({
  network,
  positionId,
  position,
  tick,
  timestamp,
}: {
  network: NetworkSlug;
  positionId: bigint;
  position: UsePosition;
  tick: TickState;
  timestamp: bigint;
}) {
  const assetQuery = useToken(network, tick.asset),
    quoteQuery = useToken(network, tick.quote),
    mature = timestamp >= position.maturity;
  const [repayAmount, setRepayAmount] = useState("");
  if (assetQuery.isError || quoteQuery.isError)
    return (
      <Message error>
        {explainError(assetQuery.error ?? quoteQuery.error)}
      </Message>
    );
  if (!assetQuery.data || !quoteQuery.data) return <PositionLoading />;
  const asset = assetQuery.data,
    quote = quoteQuery.data,
    a = (n: bigint) => `${amountText(n, asset.decimals)} ${asset.symbol}`,
    rentalYield = (n: bigint) =>
      withYieldSign(n, a(n), mature ? undefined : YIELD_SIGN.paid),
    accrued = position.remainingYieldAsset,
    remaining = position.maturity - timestamp;
  return (
    <PositionCardLayout
      network={network}
      tick={tick}
      asset={asset}
      quote={quote}
      metrics={
        <>
          <Metric label="Rented Asset">{a(position.assetAmount)}</Metric>
          <Metric label="Locked Quote">
            {amountText(position.quotePrincipal, quote.decimals)} {quote.symbol}
          </Metric>
          <Metric label="Accrued Yield">{rentalYield(accrued)}</Metric>
          <Metric label="Term end">
            {mature
              ? "Matured"
              : remaining >= 86400n
                ? `${remaining / 86400n}d ${(remaining % 86400n) / 3600n}h remaining`
                : remaining >= 3600n
                  ? `${remaining / 3600n}h ${(remaining % 3600n) / 60n}m remaining`
                  : `${(remaining + 59n) / 60n}m remaining`}
          </Metric>
        </>
      }
      actions={
        <>
          {!mature && (
            <label className="text-sm">
              Asset to repay
              <input
                className="ml-2 w-28 rounded border px-2 py-1"
                inputMode="decimal"
                placeholder="Full balance"
                value={repayAmount}
                onChange={(event) => setRepayAmount(event.target.value)}
              />
            </label>
          )}
          <TransactionFlow
            key={`${positionId}/${mature}/${repayAmount}`}
            network={network}
            showNetworkGuard={false}
            label={mature ? "Preview Close" : "Preview Repay"}
            asset={asset}
            quote={quote}
            prepare={async () => {
              if (mature) return { kind: "close", positionId };
              if (!repayAmount)
                return {
                  kind: "repay",
                  positionId,
                  amount: maxUint256,
                  maxYieldAsset: position.fullTermYieldAsset,
                };
              const amount = tokenAmount(repayAmount, asset.decimals);
              if (amount > position.assetAmount)
                throw new Error("Amount exceeds remaining rental principal");
              return {
                kind: "repay",
                positionId,
                amount,
                maxYieldAsset: accruedRepayYield(
                  position,
                  amount,
                  position.maturity,
                ),
              };
            }}
          />
        </>
      }
    >
      <Metric label="Full-term Yield">
        {rentalYield(position.fullTermYieldAsset)}
      </Metric>
      <Metric label="Opened">{timestampText(position.openedAt)}</Metric>
      <Metric label="Full-term end">{timestampText(position.maturity)}</Metric>
      <Metric label="Position ID">{positionId.toString()}</Metric>
    </PositionCardLayout>
  );
}
