import { LoaderCircle } from "lucide-react";
import {
  FORMAT_PRECISION,
  MILLISECONDS_PER_SECOND,
  PERCENT_SCALE,
} from "@yld-cx/sdk";
import type {
  MultiplyMarket,
  MultiplyPosition,
  MultiplySide,
} from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import { Progress } from "@yld-cx/ui/components/ui/progress";
import { Metric } from "@/components/forms/financial-fields";
import {
  TransactionFlow,
  type PreparedWalletAction,
} from "@/components/transactions/transaction-flow";
import { amountText } from "@/lib/utils";
import { MultiplyAmountPanel } from "./multiply-amount-panel";
import {
  MULTIPLY_MODE,
  MULTIPLY_REFRESH_MS,
  MULTIPLY_TEXT,
} from "./multiply-config";
import {
  formatMultiplyMoney,
  formatMultiplyPnlPercent,
  formatMultiplyTimeRemaining,
} from "./multiply-format";

const text = MULTIPLY_TEXT.position;

export type MultiplyDisplayTokens = {
  token: { symbol: string; decimals: number };
  quote: { symbol: string; decimals: number };
};

function RemainingToken({
  amount,
  token,
}: {
  amount?: bigint;
  token: MultiplyDisplayTokens["token"];
}) {
  const minimum =
    10n ** BigInt(Math.max(0, token.decimals - FORMAT_PRECISION.amount));
  if (amount === undefined || amount < minimum) return null;
  return (
    <Metric label={text.remaining(token.symbol)}>
      {amountText(amount, token.decimals)}
    </Metric>
  );
}

export type MultiplyResult = {
  side: MultiplySide | null;
  amount?: bigint;
  returned: bigint;
  remainingToken?: bigint;
  remainingUSD?: bigint;
  returnedToken?: bigint;
  simulated?: boolean;
};

type Valuation = {
  pnl?: bigint;
  remainingToken?: bigint;
  remainingUSD?: bigint;
  refreshing: boolean;
  unavailable: boolean;
  lastRefreshAt: number;
  settled?: boolean;
};

type CloseAction =
  | {
      mode: typeof MULTIPLY_MODE.simulation;
      close: () => void;
      disabled: boolean;
    }
  | {
      mode: typeof MULTIPLY_MODE.onchain;
      prepare: () => Promise<PreparedWalletAction>;
      returnAmount?: bigint;
    };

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
        {formatMultiplyMoney(value, decimals, true, 4)}
      </div>
      {amount > 0n && (
        <div className="text-lg font-medium">
          {formatMultiplyPnlPercent(value, amount)}
        </div>
      )}
    </div>
  );
}

export function MultiplyPositionView({
  network,
  position,
  tokens,
  maturity,
  now,
  locked,
  valuation,
  close,
  recovery = false,
}: {
  network: MultiplyMarket["network"];
  position: MultiplyPosition;
  tokens: MultiplyDisplayTokens;
  maturity?: bigint | null;
  now: number;
  locked: boolean;
  valuation: Valuation;
  close: CloseAction;
  recovery?: boolean;
}) {
  const { token, quote } = tokens;
  const pnlText = text.pnl[close.mode];
  const {
    pnl,
    refreshing,
    unavailable,
    lastRefreshAt,
    settled,
    remainingToken,
    remainingUSD,
  } = valuation;
  const showRefresh =
    !settled &&
    !locked &&
    (pnl !== undefined || close.mode === MULTIPLY_MODE.onchain);
  const pnlLabel =
    pnl !== undefined
      ? pnlText.label
      : !refreshing && unavailable
        ? pnlText.unavailable
        : pnlText.updating;
  const untilRefresh = refreshing
    ? 0
    : Math.min(
        MULTIPLY_REFRESH_MS,
        Math.max(
          0,
          lastRefreshAt + MULTIPLY_REFRESH_MS - now * MILLISECONDS_PER_SECOND,
        ),
      );

  return (
    <div className="space-y-5">
      {recovery ? (
        <p className="text-sm text-muted-foreground">{text.recovery}</p>
      ) : (
        <>
          {pnl !== undefined && (
            <Pnl
              value={pnl}
              amount={position.amount}
              decimals={quote.decimals}
            />
          )}
          <div className="space-y-1">
            <p className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
              <span role={pnl === undefined ? "status" : undefined}>
                {pnl === undefined && refreshing && (
                  <LoaderCircle
                    aria-hidden="true"
                    size={14}
                    className="mr-1 inline-block animate-spin motion-reduce:animate-none"
                  />
                )}
                {pnlLabel}
              </span>
              {showRefresh &&
                ` · ${text.refreshCountdown(
                  Math.ceil(untilRefresh / MILLISECONDS_PER_SECOND),
                )}`}
            </p>
            {showRefresh && (
              <Progress
                aria-label={text.refreshProgress}
                value={(1 - untilRefresh / MULTIPLY_REFRESH_MS) * PERCENT_SCALE}
              />
            )}
          </div>
        </>
      )}
      <div className="space-y-2 py-3 text-left">
        {!recovery && (
          <>
            <Metric label={text.initialAmount}>
              {formatMultiplyMoney(position.amount, quote.decimals)}
            </Metric>
            <Metric label={text.size}>
              {`~ ${formatMultiplyMoney(position.size, quote.decimals)}`}
            </Metric>
          </>
        )}
        <RemainingToken amount={remainingToken} token={token} />
        {!!remainingUSD && (
          <Metric label={text.remaining(quote.symbol)}>
            {formatMultiplyMoney(remainingUSD, quote.decimals)}
          </Metric>
        )}
        <Metric label={text.timeRemaining}>
          {maturity
            ? now
              ? formatMultiplyTimeRemaining(maturity, now)
              : MULTIPLY_TEXT.emptyValue
            : text.settled}
        </Metric>
      </div>
      {close.mode === MULTIPLY_MODE.simulation ? (
        <Button
          className="w-full"
          disabled={close.disabled}
          onClick={close.close}
        >
          {text.closeSimulation}
        </Button>
      ) : (
        <TransactionFlow
          network={network}
          label={text.close}
          showNetworkGuard={false}
          triggerClassName=""
          disabled={locked}
          triggerLabel={
            close.returnAmount === undefined
              ? text.close
              : text.closeValue(
                  formatMultiplyMoney(close.returnAmount, quote.decimals),
                )
          }
          prepare={close.prepare}
        />
      )}
    </div>
  );
}

export function MultiplyResultView({
  result,
  tokens,
  onPlayAgain,
}: {
  result: MultiplyResult;
  tokens: MultiplyDisplayTokens;
  onPlayAgain: () => void;
}) {
  const { token, quote } = tokens;
  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        {result.simulated ? text.simulatedResult : text.confirmedResult}
      </p>
      {result.amount !== undefined && (
        <Pnl
          value={result.returned - result.amount}
          amount={result.amount}
          decimals={quote.decimals}
        />
      )}
      <MultiplyAmountPanel
        label={result.simulated ? text.finalAmount : text.returnedToWallet}
      >
        {formatMultiplyMoney(result.returned, quote.decimals)}
      </MultiplyAmountPanel>
      {!!result.returnedToken && (
        <Metric label={text.received(token.symbol)}>
          {amountText(result.returnedToken, token.decimals)}
        </Metric>
      )}
      {!!result.remainingUSD && (
        <Metric label={text.remaining(quote.symbol)}>
          {formatMultiplyMoney(result.remainingUSD, quote.decimals)}
        </Metric>
      )}
      <RemainingToken amount={result.remainingToken} token={token} />
      <Button className="w-full" onClick={onPlayAgain}>
        {text.playAgain}
      </Button>
    </div>
  );
}
