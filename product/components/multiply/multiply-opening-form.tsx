import Link from "next/link";
import {
  explainError,
  getNetwork,
  type MultiplyMarket,
  type MultiplyOpen,
  type MultiplyPlay,
  type MultiplySide,
} from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@yld-cx/ui/components/ui/input-group";
import { Switch } from "@yld-cx/ui/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@yld-cx/ui/components/ui/tabs";
import { Message } from "@/components/forms/financial-fields";
import {
  TransactionFlow,
  type PreparedWalletAction,
} from "@/components/transactions/transaction-flow";
import { marketPath } from "@/lib/registry";
import { MultiplyAmountPanel } from "./multiply-amount-panel";
import {
  MULTIPLY_CUSTOM_FUNDING,
  MULTIPLY_DIRECTION,
  MULTIPLY_DIRECTIONS,
  MULTIPLY_FUNDING_PRESETS,
  MULTIPLY_LIQUIDITY_STATUS,
  MULTIPLY_MIN_MULTIPLIER,
  MULTIPLY_MODE,
  MULTIPLY_OPENING_BUFFER_SECONDS,
  MULTIPLY_TEXT,
} from "./multiply-config";
import { formatMultiplyMoney } from "./multiply-format";
import type { useMultiplyOpening } from "./use-multiply-opening";

const text = MULTIPLY_TEXT.opening;
const sliderId = "multiply-slider";

export type MultiplySelection = {
  side: MultiplySide;
  preset: (typeof MULTIPLY_FUNDING_PRESETS)[number];
  custom: string;
  multiplier: number;
};

export function MultiplyOpeningForm({
  market,
  quote,
  selection,
  opening,
  onchain,
  onchainDeployed,
  locked,
  now,
  accountError,
  onSelectionChange,
  onModeChange,
  onOpenSimulation,
  prepareOnchain,
  prepareRecovery,
}: {
  market: MultiplyMarket;
  quote: { symbol: string; decimals: number };
  selection: MultiplySelection;
  opening: ReturnType<typeof useMultiplyOpening>;
  onchain: boolean;
  onchainDeployed: boolean;
  locked: boolean;
  now: number;
  accountError: Error | null;
  onSelectionChange: (selection: MultiplySelection) => void;
  onModeChange: (onchain: boolean) => void;
  onOpenSimulation: (play: MultiplyPlay) => void;
  prepareOnchain: (plan: MultiplyOpen) => Promise<PreparedWalletAction>;
  prepareRecovery?: () => Promise<PreparedWalletAction>;
}) {
  const { preset, custom, multiplier, side } = selection;
  const {
    maxMultiplier,
    hasPumpReference,
    liquidityStatus,
    targetSize,
    prepared,
    ready,
    error,
  } = opening;
  const [minimum, maximum] = [MULTIPLY_MIN_MULTIPLIER, maxMultiplier];
  const direction = MULTIPLY_DIRECTION[side];
  const buttonClass = `h-12 w-full font-semibold ${direction.buttonClass}`;
  const plan =
    onchain && prepared?.mode === MULTIPLY_MODE.onchain
      ? prepared.plan
      : undefined;
  const play =
    !onchain && prepared?.mode === MULTIPLY_MODE.simulation
      ? prepared.play
      : undefined;

  return (
    <div className="space-y-5">
      <Tabs
        value={side}
        onValueChange={(value) =>
          onSelectionChange({
            ...selection,
            side: value as MultiplySide,
            multiplier: minimum,
          })
        }
      >
        <TabsList
          className="grid w-full grid-cols-2"
          aria-label={text.direction}
        >
          {MULTIPLY_DIRECTIONS.map((value) => (
            <TabsTrigger
              key={value}
              value={value}
              data-intent={MULTIPLY_DIRECTION[value].intent}
              disabled={locked}
            >
              {MULTIPLY_DIRECTION[value].buttonLabel}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div
        className="grid grid-cols-3 gap-2"
        role="group"
        aria-label={text.fundingGroup}
      >
        {MULTIPLY_FUNDING_PRESETS.map((value) => (
          <Button
            key={value}
            type="button"
            className={`h-11 hover:border-primary/40 hover:bg-primary/15 hover:text-primary dark:hover:bg-primary/15 ${preset === value ? "border-primary/30 bg-primary/10 text-primary" : ""}`}
            disabled={locked}
            aria-pressed={preset === value}
            variant={preset === value ? "secondary" : "outline"}
            onClick={() =>
              onSelectionChange({
                ...selection,
                preset: value,
                multiplier: minimum,
              })
            }
          >
            ${value}
            {value === MULTIPLY_CUSTOM_FUNDING ? "+" : ""}
          </Button>
        ))}
      </div>
      {preset === MULTIPLY_CUSTOM_FUNDING && (
        <InputGroup>
          <InputGroupInput
            aria-label={text.customFunding(quote.symbol)}
            inputMode="decimal"
            disabled={locked}
            value={custom}
            onChange={(event) =>
              onSelectionChange({
                ...selection,
                custom: event.target.value,
                multiplier: minimum,
              })
            }
            className="tabular-nums"
          />
          <InputGroupAddon align="inline-end">
            <InputGroupText>{quote.symbol}</InputGroupText>
          </InputGroupAddon>
        </InputGroup>
      )}
      <div className="space-y-2 text-left">
        <label
          htmlFor={sliderId}
          className="flex justify-between text-sm font-medium"
        >
          {text.multiplier}{" "}
          <span className="text-emerald-300">{text.multiples(multiplier)}</span>
        </label>
        <input
          id={sliderId}
          type="range"
          className="h-6 w-full accent-emerald-400"
          min={minimum}
          max={Math.max(maximum, multiplier)}
          step={1}
          value={multiplier}
          disabled={locked || (maximum === minimum && multiplier === minimum)}
          onChange={(event) =>
            onSelectionChange({
              ...selection,
              multiplier: Number(event.target.value),
            })
          }
        />
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>{text.multiples(minimum)}</span>
          <span role="status">
            {liquidityStatus === MULTIPLY_LIQUIDITY_STATUS.loading &&
              text.loadingLiquidity}
            {liquidityStatus === MULTIPLY_LIQUIDITY_STATUS.missing && (
              <Link
                href={marketPath({
                  network: getNetwork(market.network).id,
                  key: market.key,
                })}
                className="text-primary underline underline-offset-2"
              >
                {text.missingLiquidity}
              </Link>
            )}
            {liquidityStatus === MULTIPLY_LIQUIDITY_STATUS.unknown &&
              text.unknownLiquidity}
            {liquidityStatus === MULTIPLY_LIQUIDITY_STATUS.available && (
              <span
                title={
                  hasPumpReference
                    ? text.pumpCapacityDescription
                    : text.capacityDescription
                }
              >
                {text.maximum(maximum)}
              </span>
            )}
          </span>
        </div>
      </div>

      <MultiplyAmountPanel label={text.targetSize}>
        {targetSize
          ? formatMultiplyMoney(targetSize, quote.decimals)
          : MULTIPLY_TEXT.emptyValue}
      </MultiplyAmountPanel>

      <div className="flex items-center justify-center gap-2 text-sm">
        <span className={onchain ? "text-muted-foreground" : "font-medium"}>
          {text.simulation}
        </span>
        <Switch
          aria-label={text.onchain}
          checked={onchain}
          disabled={locked}
          onCheckedChange={onModeChange}
        />
        <span className={onchain ? "font-medium" : "text-muted-foreground"}>
          {text.onchain}
        </span>
      </div>

      {plan ? (
        <TransactionFlow
          key={side}
          network={market.network}
          label={direction.label}
          showNetworkGuard={false}
          triggerClassName={buttonClass}
          triggerLabel={direction.buttonLabel}
          disabled={
            !ready ||
            plan.order.deadline <= BigInt(now + MULTIPLY_OPENING_BUFFER_SECONDS)
          }
          prepare={() => prepareOnchain(plan)}
        />
      ) : (
        <Button
          className={buttonClass}
          disabled={!ready || !play}
          onClick={() => {
            if (play) onOpenSimulation(play);
          }}
        >
          {direction.buttonLabel}
        </Button>
      )}
      {!onchainDeployed && (
        <p className="text-xs text-muted-foreground">
          {onchain ? text.onchainUnavailable : text.simulationUnavailable}
        </p>
      )}
      {error && <Message error>{explainError(error)}</Message>}
      {accountError && <Message error>{explainError(accountError)}</Message>}
      <div className="flex items-center justify-center gap-2 text-sm whitespace-nowrap text-muted-foreground">
        <p>{text.duration}</p>
        {prepareRecovery && (
          <>
            <span aria-hidden="true">·</span>
            <TransactionFlow
              network={market.network}
              label={MULTIPLY_TEXT.position.recoverAssets}
              showNetworkGuard={false}
              triggerClassName="cursor-pointer w-auto bg-transparent px-0 font-normal text-inherit underline underline-offset-4 hover:bg-transparent hover:text-foreground"
              disabled={locked || !!accountError}
              prepare={prepareRecovery}
            />
          </>
        )}
      </div>
    </div>
  );
}
