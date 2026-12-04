import {
  same,
  SwapError,
  swapCalls,
  SwapTradeType,
  type SwapQuoteResult,
  type SwapInput,
  type SwapPriceResult,
} from "@yld-cx/sdk/uniswap";

export { swapCalls };

export interface MarketSwapAction {
  kind: "market-swap";
  input: SwapInput;
}
export interface MarketSwapPreview {
  quote: SwapQuoteResult;
  calls: Awaited<ReturnType<typeof swapCalls>>;
}

export class SwapRateLimitError extends SwapError {
  constructor(
    message: string,
    public readonly retryAfter: number,
  ) {
    super(message, 429);
  }
}

async function requestSwap(
  input: SwapInput,
  signal?: AbortSignal,
  priceOnly = false,
) {
  const response = await fetch(
    priceOnly ? "/api/swap/quote?mode=price" : "/api/swap/quote",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
        : AbortSignal.timeout(30000),
    },
  );
  const result = await response.json();
  if (!response.ok) {
    const message = result.error ?? "Swap unavailable";
    const retryAfter = Number(response.headers.get("Retry-After"));
    if (
      response.status === 429 &&
      Number.isFinite(retryAfter) &&
      retryAfter > 0
    )
      throw new SwapRateLimitError(message, retryAfter * 1000);
    throw new SwapError(message, response.status);
  }
  if (
    !same(result.tokenIn, input.tokenIn) ||
    !same(result.tokenOut, input.tokenOut) ||
    (input.tradeType === SwapTradeType.ExactOutput
      ? result.estimatedAmountOut !== input.amount || !result.maximumAmountIn
      : result.amountIn !== input.amount ||
        result.maximumAmountIn !== undefined)
  )
    throw new Error(
      "Swap quote no longer matches this order. Request a fresh quote.",
    );
  return result;
}

export async function swapPriceRequest(
  input: SwapInput,
  signal?: AbortSignal,
): Promise<SwapPriceResult> {
  return requestSwap(input, signal, true);
}

export async function swapRequest(
  input: SwapInput,
  signal?: AbortSignal,
): Promise<SwapQuoteResult> {
  const result = await requestSwap(input, signal);
  if (result.chainId !== input.chainId || !same(result.swapper, input.swapper))
    throw new Error(
      "Swap quote no longer matches this order. Request a fresh quote.",
    );
  if (result.expiresAt <= Date.now())
    throw new Error("Swap changed or expired. Request a fresh quote.");
  return result as SwapQuoteResult;
}

export function atomicRequestUnsupported(error: unknown) {
  const seen = new Set<unknown>();
  for (
    let current = error;
    current && typeof current === "object" && !seen.has(current);
  ) {
    seen.add(current);
    const value = current as { code?: unknown; cause?: unknown };
    if ([-32601, 4200, 5700, 5760].includes(Number(value.code))) return true;
    current = value.cause;
  }
  return false;
}
