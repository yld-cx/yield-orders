import { MAX_AMOUNT, PRODUCT_MARKET } from "../constants.ts";
import {
  decimalFraction,
  formatRatio,
  snappedPrice,
} from "../ethereum/math.ts";
import type { Token } from "../types/index.ts";
import { UniswapClient } from "./client.ts";
import { DEFAULT_SWAP_SLIPPAGE, same, type SwapChain } from "./types.ts";
import type { Address } from "viem";

type ReferenceToken = Pick<Token, "decimals" | "priceUsd"> & {
  address: Address;
};

export function referenceAmount(token: Pick<Token, "decimals" | "priceUsd">) {
  const unit = 10n ** BigInt(token.decimals);
  let amount = unit / 1000n || 1n;
  if (token.priceUsd) {
    const [n, d] = decimalFraction(token.priceUsd);
    if (n > 0n) amount = (10n * unit * d) / n || 1n;
  }
  return amount < MAX_AMOUNT ? amount : MAX_AMOUNT;
}

export async function uniswapReference(
  service: Pick<UniswapClient, "price">,
  chainId: SwapChain,
  token0: ReferenceToken,
  token1: ReferenceToken,
  swapper: Address,
) {
  const amount = referenceAmount(token0).toString();
  const quote = await service.price({
    chainId,
    mode: "wallet-router",
    tokenIn: token0.address,
    tokenOut: token1.address,
    amount,
    swapper,
    slippage: DEFAULT_SWAP_SLIPPAGE,
  });
  if (
    !same(quote.tokenIn, token0.address) ||
    !same(quote.tokenOut, token1.address) ||
    quote.amountIn !== amount ||
    BigInt(quote.estimatedAmountOut) <= 0n
  )
    throw new Error("Unusable Uniswap reference price");
  const referencePrice = formatRatio(
    BigInt(quote.estimatedAmountOut) * 10n ** BigInt(token0.decimals),
    BigInt(amount) * 10n ** BigInt(token1.decimals),
    256,
  );
  return {
    referencePrice,
    source: "uniswap" as const,
    timestamp: quote.quotedAt,
    baseTick: snappedPrice(
      referencePrice,
      token0.decimals,
      token1.decimals,
      PRODUCT_MARKET.stepTicks,
    ).priceTick,
  };
}
