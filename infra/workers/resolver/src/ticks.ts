import { quotePrincipal, swapAssetOut } from "@yld-cx/sdk/ethereum";
import {
  address,
  referenceAmount as sizeReference,
  same,
  type SwapPriceResult,
} from "@yld-cx/sdk/uniswap";
import type { Address } from "viem";
import { LIMITS } from "./config.ts";
import { errorKind, log, type Env } from "./shared.ts";
import { readData } from "./data.ts";
import type { Subrequests } from "./subrequests.ts";
import type { TicksResponse } from "../../../../skills/src/data-query.ts";

export interface Tick {
  id: bigint;
  asset: Address;
  quote: Address;
  priceX128: bigint;
  availableSupply: bigint;
}

export async function discoverTicks(
  env: Env,
  subrequests: Subrequests,
  chainIds: number[],
  page: number,
  signal: AbortSignal,
): Promise<{ chainId: number; tick: Tick }[]> {
  if (!chainIds.length) return [];
  const { ticks } = (await readData(
    env,
    subrequests,
    "/ticks",
    {
      chainIds,
      page,
      groupBy: "market",
      sort: "priceX128",
      order: "asc",
      limit: LIMITS.batch,
    },
    signal,
  )) as TicksResponse;
  if (!Array.isArray(ticks) || ticks.length > LIMITS.batch)
    throw new Error("Invalid tick page");
  return ticks.flatMap(
    ({ tickId, chainId, asset, quote, priceX128, availableSupply, active }) => {
      if (!chainIds.includes(chainId) || active !== true) return [];
      try {
        const supply = BigInt(availableSupply);
        if (supply <= 0n) return [];
        return [
          {
            chainId,
            tick: {
              id: BigInt(tickId),
              asset: address(asset),
              quote: address(quote),
              priceX128: BigInt(priceX128),
              availableSupply: supply,
            },
          },
        ];
      } catch (error) {
        log({
          type: "tick_index_row_skipped",
          chainId,
          id: tickId,
          error: errorKind(error),
        });
        return [];
      }
    },
  );
}

export function estimatedSurplus(
  tick: Tick,
  reference: SwapPriceResult,
  amount: bigint,
) {
  // Every resolver order buys asset from Yield Orders and sells asset to the AMM.
  if (
    !same(tick.asset, reference.tokenIn) ||
    !same(tick.quote, reference.tokenOut) ||
    Date.now() - reference.quotedAt > 40000 ||
    tick.priceX128 <= 0n ||
    amount <= 0n
  )
    return 0n;
  const input = BigInt(reference.amountIn);
  if (input <= 0n) return 0n;
  const proceeds =
    (swapAssetOut(amount) * BigInt(reference.estimatedAmountOut)) / input;
  return proceeds - quotePrincipal(amount, tick.priceX128);
}

export function referenceAmount(decimals: number, priceUsd?: string) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30)
    throw new Error("Unsupported token decimals");
  return sizeReference({ decimals, priceUsd });
}

export { fundedSizes, quotePrincipal, sizes } from "@yld-cx/sdk/ethereum";
