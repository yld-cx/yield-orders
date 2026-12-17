import type { Token } from "@yld-cx/sdk";
import type { RangeAmounts } from "@yld-cx/sdk/ethereum";
import { amountText } from "@/lib/utils";

export type RangeTokens = readonly [Token, Token];

export function rangeAmount(value: bigint, token: Token, scaled = false) {
  const text = amountText(
    value < 0n ? -value : value,
    token.decimals + (scaled ? 36 : 0),
  );
  return `${value < 0n ? "−" : ""}${text} ${token.symbol}`;
}

export function rangeAmounts(
  values: RangeAmounts,
  tokens: RangeTokens,
  scaled = false,
) {
  return [
    rangeAmount(values.asset, tokens[0], scaled),
    rangeAmount(values.quote, tokens[1], scaled),
  ] as const;
}
