import { PERCENT_SCALE } from "@yld-cx/sdk";
import { formatRatio } from "@yld-cx/sdk/ethereum";
import { MULTIPLY_TEXT } from "./multiply-config";

function absoluteRatio(value: bigint, divisor: bigint, precision: number) {
  return formatRatio(value < 0n ? -value : value, divisor, precision);
}

function sign(value: bigint) {
  return value > 0n ? "+" : value < 0n ? "−" : "";
}

export function formatMultiplyMoney(
  value: bigint,
  decimals: number,
  withSign = false,
  precision = 2,
) {
  const scale = 10n ** BigInt(decimals);
  const [whole, fraction] = absoluteRatio(value, scale, precision).split(".");
  const number = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${withSign || value < 0n ? sign(value) : ""}$${number}${fraction ? `.${fraction}` : ""}`;
}

export function formatMultiplyPnlPercent(value: bigint, amount: bigint) {
  return `${sign(value)}${absoluteRatio(value * BigInt(PERCENT_SCALE), amount, 1)}%`;
}

export function formatMultiplyTimeRemaining(maturity: bigint, now: number) {
  const seconds = Number(maturity) - now;
  if (seconds <= 0) return MULTIPLY_TEXT.position.matured;
  if (seconds >= 86_400)
    return `${Math.floor(seconds / 86_400)}d ${Math.floor(seconds / 3600) % 24}h`;
  if (seconds >= 3600)
    return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
