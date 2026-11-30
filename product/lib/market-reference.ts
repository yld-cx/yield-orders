import { decimalFraction, formatRatio } from "@yld-cx/sdk/ethereum";
export { referenceAmount } from "@yld-cx/sdk/uniswap";

export interface MarketReference {
  baseToken?: string;
  quoteToken?: string;
  source?: "uniswap" | "metadata" | "configured";
  price: {
    amm?: string;
    meta?: string;
    configured?: string;
  };
  baseTick?: number;
  timestamp: number;
}

export function displayReference(
  reference: MarketReference,
  inverse: boolean,
  field?: keyof MarketReference["price"],
) {
  const price = field
    ? reference.price[field]
    : (reference.price.amm ??
      reference.price.meta ??
      reference.price.configured);
  if (!price) return;
  if (!inverse) return price;
  const [n, d] = decimalFraction(price);
  return n > 0n ? formatRatio(d, n, 256) : undefined;
}
