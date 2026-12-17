import type { Address } from "viem";
import {
  Duration,
  MAX_AMOUNT,
  MAX_UINT256,
  PositionStrategy,
  Q128,
  TICK_SPACING,
  UNIT,
} from "../constants.ts";
import { canonicalPair, pairKey } from "../registry/addresses.ts";
import {
  positionSafeAddress,
  positionSafeDeployment,
} from "../safe/position.ts";
import type { Direction } from "../types/index.ts";
import {
  linkedCounterpart,
  pairIdFor,
  priceAtTick,
  tickIdFor,
} from "./math.ts";
import { getNetwork } from "./networks.ts";

export const RANGE_DAYS = Duration.Weekly;
export const MAX_RANGE_TICKS = 128;
export const RangeSide = { Buy: "buy", Sell: "sell" } as const;
export type RangeSide = (typeof RangeSide)[keyof typeof RangeSide];

export function rangeMarket(network: string, asset: Address, quote: Address) {
  const { id, slug, chain } = getNetwork(network);
  return {
    network: slug,
    chainId: chain.id,
    key: pairKey(id, asset, quote),
    pairId: pairIdFor(asset, quote, TICK_SPACING, RANGE_DAYS),
    asset,
    quote,
    sellDirection: (BigInt(asset) < BigInt(quote) ? 0 : 1) as Direction,
  };
}

/** Orient a pair consistently, preferring the configured quote token when present. */
export function rangeMarketForPair(
  network: string,
  a: string,
  b: string,
  preferredQuote?: string,
) {
  const { id } = getNetwork(network);
  const [first, second] = canonicalPair(id, a, b) as readonly [
    Address,
    Address,
  ];
  return first === preferredQuote?.toLowerCase()
    ? rangeMarket(network, second, first)
    : rangeMarket(network, first, second);
}

export type RangeMarket = ReturnType<typeof rangeMarket>;
export type RangeAccount = {
  owner: Address;
  market: RangeMarket;
  positionIndex: bigint;
};
export type RangeSelection = { side: RangeSide; priceTick: number };
export type RangeAmounts = { asset: bigint; quote: bigint };

function accountKey({ owner, market, positionIndex }: RangeAccount) {
  return {
    owner,
    chainId: market.chainId,
    marketKey: market.key,
    positionIndex,
    strategy: PositionStrategy.Range,
  };
}

export function predictRangeAccount(key: RangeAccount) {
  return positionSafeAddress(accountKey(key));
}

export function deployRangeAccount(key: RangeAccount) {
  return positionSafeDeployment(accountKey(key));
}

function integerSqrt(value: bigint): bigint {
  if (value < 2n) return value;
  let estimate = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  for (;;) {
    const next = (estimate + value / estimate) / 2n;
    if (next >= estimate) return estimate;
    estimate = next;
  }
}

/** Fixed midpoint in raw Quote per raw Asset, scaled by Q128. */
export function rangeMidpoint(market: RangeMarket, canonicalPriceTick: number) {
  const otherPriceTick = linkedCounterpart(
    market.pairId,
    0,
    canonicalPriceTick,
  ).priceTick;
  const ask = priceAtTick(
    market.sellDirection === 0 ? canonicalPriceTick : otherPriceTick,
  );
  const inverseBid = priceAtTick(
    market.sellDirection === 0 ? otherPriceTick : canonicalPriceTick,
  );
  return integerSqrt((ask * Q128 * Q128) / inverseBid);
}

export function rangeTick(
  market: RangeMarket,
  { side, priceTick }: RangeSelection,
) {
  const sell = side === RangeSide.Sell;
  const direction = (
    sell ? market.sellDirection : 1 - market.sellDirection
  ) as Direction;
  const nativeTick = sell ? priceTick : -priceTick;
  const id = tickIdFor(market.pairId, direction, nativeTick);
  const other = linkedCounterpart(market.pairId, direction, nativeTick);
  const pool = direction === 0 ? { id, priceTick: nativeTick } : other;
  return { side, direction, priceTick: nativeTick, id, pool };
}

export type RangeAllocation = ReturnType<typeof rangeTick> & { amount: bigint };

export function allocateRange(
  market: RangeMarket,
  selections: readonly RangeSelection[],
  amounts: RangeAmounts,
) {
  const ticks = new Map(
    selections.map((selection) => {
      const tick = rangeTick(market, selection);
      return [tick.id, tick] as const;
    }),
  );
  if (ticks.size === 0 || ticks.size > MAX_RANGE_TICKS)
    throw new Error(`Select between 1 and ${MAX_RANGE_TICKS} ticks`);
  if (
    [amounts.asset, amounts.quote].some(
      (amount) => amount < 0n || amount >= 1n << 128n,
    )
  )
    throw new Error("Invalid funding amount");

  const allocations: RangeAllocation[] = [];
  let valueX128 = 0n;
  for (const side of [RangeSide.Buy, RangeSide.Sell]) {
    const sell = side === RangeSide.Sell;
    const amount = sell ? amounts.asset : amounts.quote;
    const selected = [...ticks.values()]
      .filter((tick) => tick.side === side)
      .sort((a, b) => a.priceTick - b.priceTick);
    const count = BigInt(selected.length);
    if ((count === 0n) !== (amount === 0n))
      throw new Error(
        sell
          ? "Enter Asset funding and select Sell ticks"
          : "Enter Quote funding and select Buy ticks",
      );
    if (count === 0n) continue;
    if (amount < count)
      throw new Error("Funding is too small for the selected ticks");
    for (const [index, tick] of selected.entries()) {
      const allocated =
        amount / count + (BigInt(index) < amount % count ? 1n : 0n);
      if (allocated > MAX_AMOUNT)
        throw new Error("Funding exceeds capacity per tick");
      const price = sell ? rangeMidpoint(market, tick.pool.priceTick) : Q128;
      valueX128 += allocated * price;
      allocations.push({ ...tick, amount: allocated });
    }
  }
  const initialValue = valueX128 / Q128;
  if (initialValue > MAX_UINT256)
    throw new Error("Range valuation exceeds supported limits");
  allocations.sort(
    (a, b) => a.direction - b.direction || a.priceTick - b.priceTick,
  );
  return { allocations, initialValue };
}

export function rangeGrowth(
  market: RangeMarket,
  pools: readonly { priceTick: number; principalX36: RangeAmounts }[],
  initialValue: bigint,
) {
  if (initialValue === 0n || pools.length === 0) return null;
  let value = 0n;
  let low = MAX_UINT256;
  let high = 0n;
  for (const { priceTick, principalX36 } of pools) {
    const midpoint = rangeMidpoint(market, priceTick);
    if (midpoint < low) low = midpoint;
    if (midpoint > high) high = midpoint;
    value += principalX36.asset * midpoint + principalX36.quote * Q128;
  }
  const reference = integerSqrt(low * high);
  if (reference === 0n) return null;
  const quote = value / (UNIT * Q128) - initialValue;
  return { asset: (quote * Q128) / reference, quote };
}
