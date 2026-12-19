import { useState, type ReactNode } from "react";
import { PRODUCT_MARKET, UNIT } from "@yld-cx/sdk";
import {
  decimalFraction,
  RANGE_DAYS,
  RangeSide,
  RangeStatus,
  type RangeAmounts,
  type RangeClient,
  type RangeState,
} from "@yld-cx/sdk/ethereum";
import { Message, Metric } from "@/components/forms/financial-fields";
import type { PreparedWalletAction } from "@/components/transactions/transaction-flow";
import { priceText, tickPrice } from "@/lib/market-values";
import { amountText } from "@/lib/utils";
import { withYieldSign, YIELD_SIGN } from "@/lib/yield";
import { RangeAction } from "./range-action";
import { rangeAmount, rangeAmounts, type RangeTokens } from "./range-amounts";
import { RangePanel, RangePanels } from "./range-layout";
import { RangeYieldBook } from "./range-yield-book";

function yieldAmounts(values: RangeAmounts, tokens: RangeTokens) {
  const [asset, quote] = rangeAmounts(values, tokens);
  return [
    withYieldSign(values.asset, asset, YIELD_SIGN.earned),
    withYieldSign(values.quote, quote, YIELD_SIGN.earned),
  ];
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

function currentValue(principalX36: RangeAmounts, tokens: RangeTokens) {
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

export function ManageRange({
  state,
  client,
  tokens,
  refresh,
  marketHeader,
  networkGuard,
}: {
  state: RangeState;
  client: RangeClient;
  tokens: RangeTokens;
  refresh: () => void;
  marketHeader: ReactNode;
  networkGuard: ReactNode;
}) {
  const [inverted, setInverted] = useState(false);
  const [count, setCount] = useState<number>(PRODUCT_MARKET.visibleRows);
  const [page, setPage] = useState(0);
  const { market, owner } = state.key;
  const active =
    state.state === RangeStatus.Active || state.state === RangeStatus.Closing;
  const exiting = state.state === RangeStatus.Exiting;
  const recover = state.state === RangeStatus.Recoverable;
  const display: RangeTokens = inverted ? [tokens[1], tokens[0]] : tokens;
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
        value === 0n ? "—" : rangeAmount(value as bigint, token, !!scaled),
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
      <RangePanel>
        {marketHeader}
        <Message>
          This account contains activity outside the selected Range market.
          Review its positions in your Safe.
        </Message>
        {networkGuard}
      </RangePanel>
    );

  const book = (active || exiting) && (
    <RangeYieldBook
      rows={rows}
      columns={active ? ["Available", "Rented"] : ["Pending", "Collectible"]}
      quote={display[1].symbol}
      count={count}
      onCount={setCount}
      onInvert={() => {
        setInverted(!inverted);
        setPage(0);
      }}
      onHigher={
        visible > 0 ? () => setPage(Math.max(0, visible - count)) : undefined
      }
      onLower={
        visible + count < items.length
          ? () => setPage(visible + count)
          : undefined
      }
    />
  );
  const details = (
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
            {rangeAmounts(state.principalX36, tokens, true).map((text) => (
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
            <Lines values={rangeAmounts(state.pendingX36, tokens, true)} />
          </Metric>
          <Metric label="Collectible">
            <Lines values={rangeAmounts(state.collectible, tokens)} />
          </Metric>
          {book}
        </>
      )}
      {active && (
        <div className="border-t pt-2">
          <Metric label="Rental term">{RANGE_DAYS}d</Metric>
          <Metric label="Linked ticks">{state.active.length}</Metric>
          <Metric
            label={
              <span title="Both amounts express the same estimated gain from linked grid trading in different token denominations. The gain is already reinvested into your liquidity.">
                Range Yield
              </span>
            }
          >
            {state.rangeYield ? (
              <Lines values={yieldAmounts(state.rangeYield, tokens)} />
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
            <Lines
              values={
                state.state === RangeStatus.Closing || state.external
                  ? rangeAmounts(state.collectible, tokens)
                  : yieldAmounts(state.collectible, tokens)
              }
            />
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
            values={rangeAmounts(
              {
                asset: state.balances.asset + state.collectible.asset,
                quote: state.balances.quote + state.collectible.quote,
              },
              tokens,
            )}
          />
          <RangeAction
            label="Recover"
            market={market}
            prepare={async () => {
              const plan = await client.prepareRecoverRange();
              return walletAction(
                plan,
                [
                  {
                    label: "Estimated payout",
                    value: rangeAmounts(plan.payout, tokens).join(" + "),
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
        <RangeAction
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
                  value: rangeAmounts(plan.payout, tokens).join(" + "),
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
          <RangeAction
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
                  value: rangeAmounts(plan.immediate, tokens).join(" + "),
                },
                {
                  label: "Payable Rent Yield",
                  value: yieldAmounts(plan.rent, tokens).join(" · "),
                },
                {
                  label: "Pending settlement",
                  value: rangeAmounts(plan.pendingX36, tokens, true).join(
                    " + ",
                  ),
                },
                {
                  label: "Unvested yield",
                  value: rangeAmounts(plan.forfeitedX36, tokens, true).join(
                    " + ",
                  ),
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
                "Available tokens return to your wallet, while pending rentals remain until settlement.",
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

  if (active)
    return (
      <RangePanels>
        <RangePanel label="Range ticks">
          {marketHeader}
          {book}
        </RangePanel>
        <RangePanel label="Position details">
          {details}
          {networkGuard}
        </RangePanel>
      </RangePanels>
    );

  return (
    <RangePanel>
      {marketHeader}
      {details}
      {networkGuard}
    </RangePanel>
  );
}
