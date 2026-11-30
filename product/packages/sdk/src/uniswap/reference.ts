import {
  MAX_AMOUNT,
  MAX_DECIMAL_INPUT_LENGTH,
  PRODUCT_MARKET,
  Q128,
} from "../constants.ts";
import {
  decimalFraction,
  formatRatio,
  priceAtTick,
  snappedPrice,
} from "../ethereum/math.ts";
import { canonicalPair } from "../registry/addresses.ts";
import { isAddress, type Address } from "viem";
import type { UniswapClient } from "./client.ts";
import {
  DEFAULT_SWAP_SLIPPAGE,
  same,
  type SwapChain,
  type SwapInput,
} from "./types.ts";

export type ReferenceToken = {
  address: Address;
  decimals: number;
  priceUsd?: string;
};
type ReferenceMetadata = {
  address: string;
  status: string;
  stale?: boolean;
  priceUsd?: string;
};
export interface PriceReference {
  /** Quote tokens per base token, in canonical address order. */
  referencePrice: string;
  baseToken: Address;
  quoteToken: Address;
  source:
    "uniswap" | "metadata" | "explicit_base_tick" | "explicit_reference_price";
  timestamp: number;
  baseTick: number;
}

export const DEFAULT_REFERENCE_USD = 10n;
export const DEFAULT_REFERENCE_PRICE_IMPACT = 1;
export const REFERENCE_RETRIES = 2;
// Q128 and uint8 token decimals can require up to 128 + 255 fractional digits.
function formatReferenceRatio(numerator: bigint, denominator: bigint) {
  const wholeDigits = (numerator / denominator).toString().length;
  return formatRatio(
    numerator,
    denominator,
    Math.min(128 + 255, MAX_DECIMAL_INPUT_LENGTH - wholeDigits - 1),
  );
}

export function validUsdPrice(value: unknown): string | undefined {
  if (
    typeof value === "string" &&
    value.length <= 128 &&
    /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) &&
    Number(value) > 0 &&
    Number.isFinite(Number(value))
  )
    return value;
}

export function metadataUsdPrice(value: unknown) {
  const row = value as {
    geckoTerminal?: { attributes?: { price_usd?: unknown } };
  } | null;
  return validUsdPrice(row?.geckoTerminal?.attributes?.price_usd);
}

export function referenceMetadataPath(
  chainId: number,
  addresses: readonly string[],
) {
  return `/tokens?${new URLSearchParams({
    addresses: [...new Set(addresses.map((a) => a.toLowerCase()))].join(","),
    chainId: String(chainId),
  })}`;
}

export function parseReferenceMetadata(
  payload: unknown,
  chainId: number,
): ReferenceMetadata[] {
  const tokens = (payload as { tokens?: unknown } | null)?.tokens;
  if (!Array.isArray(tokens)) return [];
  return tokens.flatMap((row) => {
    if (
      row?.chainId !== chainId ||
      row.status !== "available" ||
      row.stale === true ||
      typeof row.address !== "string" ||
      !isAddress(row.address, { strict: false })
    )
      return [];
    const priceUsd = metadataUsdPrice(row);
    return priceUsd
      ? [{ address: row.address.toLowerCase(), status: "available", priceUsd }]
      : [];
  });
}

export function enrichReferenceTokens<T extends ReferenceToken>(
  tokens: readonly T[],
  metadata: readonly ReferenceMetadata[],
) {
  const prices = new Map(
    metadata
      .filter((row) => row.status === "available" && !row.stale)
      .map((row) => [row.address.toLowerCase(), validUsdPrice(row.priceUsd)]),
  );
  return tokens.map((token) => ({
    ...token,
    priceUsd: prices.get(token.address.toLowerCase()),
  }));
}

export function referenceAmount(
  token: Pick<ReferenceToken, "decimals" | "priceUsd">,
  usdAmount = DEFAULT_REFERENCE_USD,
) {
  if (
    !Number.isInteger(token.decimals) ||
    token.decimals < 0 ||
    token.decimals > 255
  )
    throw new Error("Unsupported token decimals");
  if (usdAmount <= 0n) throw new Error("Invalid reference quote amount");
  const unit = 10n ** BigInt(token.decimals);
  const price = validUsdPrice(token.priceUsd);
  const [numerator, denominator] = price ? decimalFraction(price) : [0n, 1n];
  const amount =
    (numerator > 0n
      ? (usdAmount * unit * denominator) / numerator
      : unit / 1000n) || 1n;
  return amount < MAX_AMOUNT ? amount : MAX_AMOUNT;
}

export async function referenceQuote(
  service: Pick<UniswapClient, "price">,
  request: SwapInput,
  {
    maximumImpact = DEFAULT_REFERENCE_PRICE_IMPACT,
    retries = REFERENCE_RETRIES,
  }: { maximumImpact?: number; retries?: number } = {},
) {
  if (
    !Number.isInteger(retries) ||
    retries < 0 ||
    retries > 4 ||
    !Number.isFinite(maximumImpact) ||
    maximumImpact < 0
  )
    throw new Error("Invalid reference quote options");
  let amount = BigInt(request.amount);
  for (let attempt = 0; ; attempt++) {
    const quote = await service.price({ ...request, amount: String(amount) });
    if (
      !same(quote.tokenIn, request.tokenIn) ||
      !same(quote.tokenOut, request.tokenOut) ||
      quote.amountIn !== String(amount) ||
      BigInt(quote.estimatedAmountOut) <= 0n
    )
      throw new Error("Unusable Uniswap reference price");
    if (
      attempt >= retries ||
      amount <= 1n ||
      quote.priceImpact === undefined ||
      quote.priceImpact <= maximumImpact
    )
      return quote;
    amount = amount / 10n || 1n;
  }
}

function orderedTokens(
  chainId: SwapChain,
  a: ReferenceToken,
  b: ReferenceToken,
) {
  const [baseToken, quoteToken] = canonicalPair(
    `eip155:${chainId}`,
    a.address,
    b.address,
  ) as [Address, Address];
  const [base, quote] = same(a.address, baseToken) ? [a, b] : [b, a];
  return [
    { ...base, address: baseToken },
    { ...quote, address: quoteToken },
  ] as const;
}

export function marketReference<Source extends PriceReference["source"]>(
  chainId: SwapChain,
  a: ReferenceToken,
  b: ReferenceToken,
  input: ({ referencePrice: string } | { baseTick: number }) & {
    source: Source;
  },
  timestamp = Date.now(),
) {
  const [base, quote] = orderedTokens(chainId, a, b);
  const baseTick =
    "baseTick" in input
      ? input.baseTick
      : snappedPrice(
          input.referencePrice,
          base.decimals,
          quote.decimals,
          PRODUCT_MARKET.stepTicks,
        ).priceTick;
  const referencePrice =
    "referencePrice" in input
      ? input.referencePrice
      : formatReferenceRatio(
          priceAtTick(baseTick) * 10n ** BigInt(base.decimals),
          Q128 * 10n ** BigInt(quote.decimals),
        );
  return {
    referencePrice,
    baseToken: base.address,
    quoteToken: quote.address,
    source: input.source,
    timestamp,
    baseTick,
  };
}

export function usdReferencePrice(
  base: { priceUsd?: string },
  quote: { priceUsd?: string },
) {
  const price0 = validUsdPrice(base.priceUsd);
  const price1 = validUsdPrice(quote.priceUsd);
  if (!price0 || !price1) return;
  const [n0, d0] = decimalFraction(price0);
  const [n1, d1] = decimalFraction(price1);
  return formatReferenceRatio(n0 * d1, d0 * n1);
}

export function metadataReference(
  chainId: SwapChain,
  a: ReferenceToken,
  b: ReferenceToken,
  timestamp = Date.now(),
) {
  const [base, quote] = orderedTokens(chainId, a, b);
  const referencePrice = usdReferencePrice(base, quote);
  if (!referencePrice) return;
  try {
    return marketReference(
      chainId,
      base,
      quote,
      { referencePrice, source: "metadata" },
      timestamp,
    );
  } catch {
    // An out-of-range metadata price cannot be projected onto the grid.
  }
}

export async function uniswapReference(
  service: Pick<UniswapClient, "price">,
  chainId: SwapChain,
  a: ReferenceToken,
  b: ReferenceToken,
  swapper: Address,
  options: {
    usdAmount?: bigint;
    amount?: bigint;
    maximumImpact?: number;
    retries?: number;
    mode?: SwapInput["mode"];
    slippage?: number;
  } = {},
) {
  const [base, quote] = orderedTokens(chainId, a, b);
  const result = await referenceQuote(
    service,
    {
      chainId,
      mode: options.mode ?? "wallet-router",
      tokenIn: base.address,
      tokenOut: quote.address,
      amount: String(
        options.amount ?? referenceAmount(base, options.usdAmount),
      ),
      swapper,
      slippage: options.slippage ?? DEFAULT_SWAP_SLIPPAGE,
    },
    options,
  );
  const referencePrice = formatReferenceRatio(
    BigInt(result.estimatedAmountOut) * 10n ** BigInt(base.decimals),
    BigInt(result.amountIn) * 10n ** BigInt(quote.decimals),
  );
  return marketReference(
    chainId,
    base,
    quote,
    { referencePrice, source: "uniswap" },
    result.quotedAt,
  );
}
