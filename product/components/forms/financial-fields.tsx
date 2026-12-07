"use client";
import { useId, type ReactNode } from "react";
import { Info, LoaderIcon, WalletIcon } from "lucide-react";
import { cn } from "@yld-cx/ui/lib/utils";
import { Field, FieldLabel } from "@yld-cx/ui/components/ui/field";
import {
  InputGroup,
  InputGroupInput,
  InputGroupAddon,
  InputGroupText,
} from "@yld-cx/ui/components/ui/input-group";
import { Alert, AlertDescription } from "@yld-cx/ui/components/ui/alert";
import { Button } from "@yld-cx/ui/components/ui/button";
import { formatUnits } from "viem";
import { amountText } from "@/lib/utils";
export function AmountInput({
  label,
  value,
  onChange,
  onFocus,
  onBlur,
  symbol,
  balance,
  max,
  className,
  maxLength,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  symbol: string;
  className?: string;
  maxLength?: number;
  balance?: {
    value?: bigint;
    decimals: number;
    isPending?: boolean;
    isError?: boolean;
  };
  max?: {
    value: bigint;
    decimals: number;
  };
}) {
  const id = useId();
  const maximum = max ?? balance;
  const maxDisabled = max
    ? max.value <= 0n
    : !balance ||
      balance.isPending ||
      balance.isError ||
      balance.value === undefined ||
      balance.value <= 0n;
  return (
    <Field className={cn("my-4", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {maximum && (
          <div className="ml-auto flex min-w-0 items-center justify-end gap-2 text-xs text-muted-foreground">
            {balance && (
              <div
                className="flex items-center gap-1 break-all text-right tabular-nums"
                aria-live="polite"
                aria-label="Wallet balance"
              >
                <WalletIcon className="size-3" aria-hidden="true" />
                {balance.isPending
                  ? "…"
                  : balance.value !== undefined
                    ? `${amountText(balance.value, balance.decimals)}`
                    : "—"}
              </div>
            )}
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto cursor-pointer px-0 py-0 text-muted-foreground font-bold hover:text-primary hover:no-underline"
              disabled={maxDisabled}
              onClick={() => {
                if (maximum.value !== undefined)
                  onChange(formatUnits(maximum.value, maximum.decimals));
              }}
            >
              Max
            </Button>
          </div>
        )}
      </div>
      <InputGroup>
        <InputGroupInput
          id={id}
          aria-label={label}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="0.00"
          value={value}
          maxLength={maxLength}
          onFocus={onFocus}
          onBlur={onBlur}
          onChange={(event) => {
            const next = event.target.value.replaceAll(",", ".");
            if (/^\d*(?:\.\d*)?$/.test(next)) onChange(next);
          }}
          className="tabular-nums"
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>{symbol}</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
    </Field>
  );
}
export function SlippageInput({
  value,
  onChange,
  label = "Slippage",
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
}) {
  return (
    <details className="space-y-2 text-xs text-muted-foreground">
      <summary className="flex cursor-pointer list-none items-start justify-between gap-4 [&::-webkit-details-marker]:hidden">
        <span>{label}</span>
        <span className="text-right font-medium text-foreground tabular-nums underline decoration-dashed underline-offset-4">
          {value || "0"}%
        </span>
      </summary>
      <Field className="my-2">
        <InputGroup>
          <InputGroupInput
            aria-label={label}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={value}
            onChange={(event) => {
              const next = event.target.value.replaceAll(",", ".");
              if (/^\d*(?:\.\d*)?$/.test(next)) onChange(next);
            }}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupText>%</InputGroupText>
          </InputGroupAddon>
        </InputGroup>
      </Field>
    </details>
  );
}
export function Metric({
  label,
  children,
  className,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <dl
      className={cn(
        "my-2 flex items-start justify-between gap-4 text-xs",
        className,
      )}
    >
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="max-w-[65%] text-right font-medium break-words tabular-nums">
        {children}
      </dd>
    </dl>
  );
}
export function Message({
  children,
  error = false,
  busy = false,
  info = false,
  className,
}: {
  children: ReactNode;
  error?: boolean;
  busy?: boolean;
  info?: boolean;
  className?: string;
}) {
  return (
    <Alert
      className={cn("my-3 min-w-0 border-dashed break-all", className)}
      variant={error ? "destructive" : "default"}
      role={error ? "alert" : "status"}
    >
      {busy ? (
        <LoaderIcon
          aria-hidden="true"
          className="size-4 animate-spin motion-reduce:animate-none"
        />
      ) : info ? (
        <Info aria-hidden="true" className="size-4" />
      ) : null}
      <AlertDescription className="min-w-0 text-[length:inherit] break-all">
        {children}
      </AlertDescription>
    </Alert>
  );
}
