import type { ReactNode } from "react";
import {
  getNetwork,
  humanPrice,
  wideValue,
  type Preview,
} from "@yld-cx/sdk/ethereum";
import { Q128, UNIT, type Token } from "@yld-cx/sdk";
import { Message, Metric } from "@/components/forms/financial-fields";
import { amountText, timestampText, shortAddress } from "@/lib/utils";
import { priceText } from "@/lib/market-values";
import {
  DEFAULT_YIELD_MODE,
  formatYieldPercent,
  termYieldFromAmounts,
  tickYieldText,
  withYieldSign,
  YIELD_SIGN,
  type YieldSign,
} from "@/lib/yield";
import { ApyLabel } from "@/components/forms/yield-display";

export function TransactionDetails({
  children,
  transactionLink,
  className,
}: {
  children: ReactNode;
  transactionLink?: ReactNode;
  className?: string;
}) {
  return (
    <div className="relative text-xs text-muted-foreground">
      <details className={className}>
        <summary className="w-fit leading-5 cursor-pointer">
          Transaction details
        </summary>
        {children}
      </details>
      {transactionLink && (
        <div className="absolute top-0 right-0">{transactionLink}</div>
      )}
    </div>
  );
}

export function TransactionPreview({
  preview,
  asset,
  quote,
  transactionLink,
}: {
  preview: Preview;
  asset?: Token;
  quote?: Token;
  transactionLink?: ReactNode;
}) {
  const a = (value: bigint, sign?: YieldSign) =>
    withYieldSign(
      value,
      asset
        ? `${amountText(value, asset.decimals)} ${asset.symbol}`
        : `${value} raw Asset units`,
      sign,
    );
  const q = (value: bigint) =>
    quote
      ? `${amountText(value, quote.decimals)} ${quote.symbol}`
      : `${value} raw Quote units`;
  const { action } = preview;
  const estimatedSupplyQuote =
    action.kind === "supply" && preview.tick
      ? (action.amount * preview.tick.priceX128 + Q128 - 1n) / Q128
      : undefined;
  return (
    <div className="space-y-3 border-t pt-3 [&_p]:text-muted-foreground">
      {preview.tick && ["supply", "use", "swap"].includes(action.kind) && (
        <>
          <Metric label="Price">
            {priceText(
              humanPrice(
                preview.tick.priceX128,
                asset?.decimals ?? 0,
                quote?.decimals ?? 0,
              ),
            )}{" "}
            {quote?.symbol ?? "Quote"} / {asset?.symbol ?? "Asset"}
          </Metric>
          {action.kind !== "swap" && (
            <Metric label="Duration">
              {preview.tick.durationDays.toString()}D
            </Metric>
          )}
        </>
      )}
      {action.kind === "createPair" && (
        <>
          <Metric label="Token A">{shortAddress(action.tokenA)}</Metric>
          <Metric label="Token B">{shortAddress(action.tokenB)}</Metric>
          <Message info className="text-xs">
            Creates new market for the token pair.
          </Message>
        </>
      )}
      {action.kind === "createTick" && (
        <>
          <Metric label="Price tick">{action.priceTick}</Metric>
          <Message info className="text-xs">
            Creates the price level. Supply liquidity after confirmation.
          </Message>
        </>
      )}
      {action.kind === "supply" && (
        <>
          <Metric label="You provide">{a(action.amount)}</Metric>
          <Metric label="You receive">
            {estimatedSupplyQuote === undefined
              ? "—"
              : `~ ${q(estimatedSupplyQuote)}`}
          </Metric>
          <Metric label={<ApyLabel>Estimated APY</ApyLabel>}>
            {preview.tick
              ? tickYieldText(
                  preview.tick,
                  DEFAULT_YIELD_MODE.provide,
                  YIELD_SIGN.earned,
                )
              : "—"}
          </Metric>
          {preview.provider?.legs[0] &&
            preview.provider.legs[0].principalX36 !== action.amount * UNIT && (
              <Metric label="Your Active liquidity after">
                {a(preview.provider.legs[0].principalX36 / UNIT)}
              </Metric>
            )}
          <Message info className="text-xs">
            Estimates depend on future Use and are shown before the 1% fee.
            {preview.provider?.legs.some(
              (leg) =>
                wideValue(leg.outstandingYield) +
                  wideValue(leg.exitClaimsX36.yield) >
                0n,
            ) && <p>Supply restarts vesting of uncollected Yield.</p>}
          </Message>
        </>
      )}
      {action.kind === "use" && preview.position && (
        <>
          <Metric label="You receive">{a(preview.position.assetAmount)}</Metric>
          <Metric label="You provide">
            {q(preview.position.quotePrincipal)}
          </Metric>
          <Metric label="Maximum term Yield">
            {a(preview.position.fullTermYieldAsset, YIELD_SIGN.paid)}
          </Metric>
          <Metric label="Term Yield">
            {formatYieldPercent(
              termYieldFromAmounts(
                preview.position.fullTermYieldAsset,
                preview.position.assetAmount,
              ),
              YIELD_SIGN.paid,
            )}
          </Metric>
          <Metric label="Term end">
            {timestampText(preview.position.maturity)}
          </Metric>
          <Message info className="text-xs">
            Repay {asset?.symbol ?? "Asset"} + Yield to unlock{" "}
            {quote?.symbol ?? "Quote"}, or it will be swapped at term end.
          </Message>
        </>
      )}
      {preview.swap && (
        <>
          <Metric label="You receive">{a(preview.swap[1])}</Metric>
          <Metric label="You provide">{q(preview.swap[0])}</Metric>
          <Metric label="Maximum Quote payment">
            {action.kind === "swap" ? q(action.maxQuoteIn) : "—"}
          </Metric>
          <Message info className="text-xs">
            Swaps are instant and final.
          </Message>
        </>
      )}
      {preview.withdraw && action.kind === "withdraw" && (
        <>
          <Metric label="Receive Asset now">{a(preview.withdraw[0])}</Metric>
          <Metric label="Receive Quote now">{q(preview.withdraw[1])}</Metric>
          <Metric label="Minimum Asset now">{a(action.minAssetOut)}</Metric>
          <Message info className="text-xs">
            In-use liquidity moves to Resolving.
          </Message>
        </>
      )}
      {preview.collect && (
        <>
          <Metric label="Asset received">{a(preview.collect[0])}</Metric>
          <Metric label="Quote received">{q(preview.collect[1])}</Metric>
        </>
      )}
      {preview.repay && action.kind === "repay" && (
        <>
          <Metric label="Total Asset to return">{a(preview.repay[0])}</Metric>
          <Metric label="Unlock Quote">{q(preview.repay[1])}</Metric>
          <Metric label="Maximum accepted Yield">
            {a(action.maxYieldAsset, YIELD_SIGN.paid)}
          </Metric>
          {preview.position && (
            <Metric label="Asset remaining">
              {a(preview.position.assetAmount)}
            </Metric>
          )}
        </>
      )}
      {action.kind === "close" && (
        <Message info className="text-xs">
          The renter keeps the Asset and the locked Quote goes to providers
          after fees.
        </Message>
      )}
      {action.kind === "settle" && (
        <Message info className="text-xs">
          Process matured positions.
        </Message>
      )}
      <TransactionDetails transactionLink={transactionLink}>
        <Metric label="Network">
          {getNetwork(`eip155:${preview.chainId}`).name} · {preview.chainId}
        </Metric>
        <Metric label="Account">{shortAddress(preview.account)}</Metric>
        {"deadline" in action && action.deadline !== undefined && (
          <Metric label="Execution deadline">
            {timestampText(action.deadline)}
          </Metric>
        )}
        {action.kind === "use" && (
          <Metric label="Maximum accepted Yield">
            {a(action.maxFullTermYieldAsset, YIELD_SIGN.paid)}
          </Metric>
        )}
        <Metric label="Estimated gas units">{preview.gas.toString()}</Metric>
        <Metric label="Preview block">{preview.blockNumber.toString()}</Metric>
      </TransactionDetails>
    </div>
  );
}
