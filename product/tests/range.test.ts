import { describe, expect, it } from "vitest";
import { MAX_TICK, MAX_UINT256, UNIT } from "@yld-cx/sdk";
import {
  allocateRange,
  MAX_RANGE_TICKS,
  multiplyMarket,
  predictPositionAccount,
  predictRangeAccount,
  rangeGrowth,
  rangeMarket,
  rangeMarketForPair,
  rangeMidpoint,
  rangeTick,
  RangeSide,
} from "@yld-cx/sdk/ethereum";
import { defaultRangeMarket, parseRangeMarket } from "@/lib/range-route";

const owner = "0x00000000000000000000000000000000000000a1";
const otherOwner = "0x00000000000000000000000000000000000000a2";
const asset = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
const quote = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const weth = "0x4200000000000000000000000000000000000006";
const market = rangeMarket("base", asset, quote);
const key = { owner, market, positionIndex: 0n } as const;

describe("position account derivation", () => {
  it("preserves the published Multiply derivation at index zero and adds independent indices", () => {
    const legacy = "0x349aF0ead008a26cc1DBdF76a8A3133B77399c23";
    expect(predictPositionAccount(owner, multiplyMarket("base", asset))).toBe(
      legacy,
    );
    expect(
      predictPositionAccount(owner, multiplyMarket("base", asset, 0n)),
    ).toBe(legacy);
    expect(
      predictPositionAccount(owner, multiplyMarket("base", asset, 1n)),
    ).toBe("0x69Ba37CAE0066C71a4a2EBD1e6460380215b0545");
    expect(predictRangeAccount(key)).toBe(
      "0xce617cf5470546f8803c934AAEfE1609eC3DA915",
    );
    expect(predictRangeAccount({ ...key, positionIndex: 1n })).toBe(
      "0x9dD001f7CFf8Fd419e16C8C24512da10254712bF",
    );
    expect(predictRangeAccount({ ...key, positionIndex: 4n })).toBe(
      "0x41FA3ad88f4697cedb5aDc2B848b46018F7EeB2b",
    );
  });

  it("isolates owners, markets and chains while keeping the normalized pair identity", () => {
    const address = predictRangeAccount(key);
    expect(
      predictRangeAccount({
        ...key,
        market: rangeMarket("base", quote, asset),
      }),
    ).toBe(address);
    expect(predictRangeAccount({ ...key, owner: otherOwner })).not.toBe(
      address,
    );
    expect(
      predictRangeAccount({ ...key, market: rangeMarket("base", weth, quote) }),
    ).not.toBe(address);
    expect(
      predictRangeAccount({
        ...key,
        market: rangeMarket("ethereum", asset, quote),
      }),
    ).not.toBe(address);
    expect(() => predictRangeAccount({ ...key, positionIndex: -1n })).toThrow();
    expect(() =>
      predictRangeAccount({ ...key, positionIndex: MAX_UINT256 + 1n }),
    ).toThrow();
  });
});

it("uses the same Range orientation and Safe with reversed token inputs", () => {
  expect(
    rangeMarketForPair(
      "base",
      quote,
      asset.replace(/[a-f]/g, (char) => char.toUpperCase()),
      quote,
    ),
  ).toEqual(market);
  expect(rangeMarketForPair("base", weth, quote, quote)).toEqual(
    rangeMarket("base", weth, quote),
  );
  expect(rangeMarketForPair("base", asset, weth)).toEqual(
    rangeMarket("base", weth, asset),
  );
  expect(
    predictRangeAccount({
      ...key,
      market: rangeMarketForPair("base", quote, asset, quote),
    }),
  ).toBe(predictRangeAccount(key));
});

it("uses the product USD token for the default and explicit Range markets", () => {
  expect(defaultRangeMarket("base")).toEqual(rangeMarket("base", weth, quote));
  expect(parseRangeMarket("base", `${quote}:${asset}`)).toEqual(market);
  expect(parseRangeMarket("base", `${asset}:${quote}`)).toEqual(market);
});

describe("Range grids", () => {
  it("uses the spaced linked counterpart and supports funding both legs", () => {
    const sell = { side: RangeSide.Sell, priceTick: 3400 };
    const buy = { side: RangeSide.Buy, priceTick: 3300 };
    const a = rangeTick(market, sell);
    const b = rangeTick(market, buy);
    expect(a.pool.id).toBe(b.pool.id);
    expect(a.id).not.toBe(b.id);
    expect(a.priceTick + b.priceTick).toBe(100);
    const plan = allocateRange(market, [sell, buy], {
      asset: 1_000_000n,
      quote: 23_000_000n,
    });
    expect(plan.allocations.map(({ amount }) => amount)).toEqual([
      23_000_000n,
      1_000_000n,
    ]);
  });

  it("deduplicates directional ticks and assigns remainder units deterministically", () => {
    const picks = [300, -600, 1100, 300].map((priceTick) => ({
      side: RangeSide.Buy,
      priceTick,
    }));
    const amounts = { asset: 0n, quote: 8n };
    const first = allocateRange(market, picks, amounts);
    expect(first).toEqual(allocateRange(market, [...picks].reverse(), amounts));
    expect(
      first.allocations.map(({ priceTick, amount }) => [priceTick, amount]),
    ).toEqual([
      [-1100, 3n],
      [-300, 3n],
      [600, 2n],
    ]);
    expect(first.initialValue).toBe(8n);
  });

  it("rejects zero allocations, mismatched sides, invalid counterparts and oversized grids", () => {
    const buy = (priceTick: number) => ({ side: RangeSide.Buy, priceTick });
    expect(() =>
      allocateRange(market, [buy(0), buy(100)], { asset: 0n, quote: 1n }),
    ).toThrow();
    expect(() =>
      allocateRange(market, [buy(0)], { asset: 1n, quote: 0n }),
    ).toThrow();
    expect(() =>
      allocateRange(market, [buy(0)], { asset: 0n, quote: -1n }),
    ).toThrow();
    expect(() =>
      rangeTick(market, buy(Math.floor(MAX_TICK / 100) * 100)),
    ).toThrow();
    const picks = Array.from({ length: MAX_RANGE_TICKS + 1 }, (_, index) =>
      buy(index * 100),
    );
    expect(() =>
      allocateRange(market, picks, { asset: 0n, quote: 129n }),
    ).toThrow();
    expect(
      allocateRange(market, picks.slice(0, -1), { asset: 0n, quote: 128n })
        .allocations,
    ).toHaveLength(MAX_RANGE_TICKS);
  });

  it("values X36 current principal with the same midpoint as opening and preserves signed growth", () => {
    const selection = { side: RangeSide.Sell, priceTick: 200 };
    const pool = rangeTick(market, selection).pool;
    const initial = allocateRange(market, [selection], {
      asset: 1_000_000n,
      quote: 0n,
    });
    const valuations = (quoteX36: bigint) =>
      rangeGrowth(
        market,
        [
          {
            priceTick: pool.priceTick,
            principalX36: { asset: 1_000_000n * UNIT, quote: quoteX36 },
          },
        ],
        initial.initialValue,
      );
    expect(rangeMidpoint(market, pool.priceTick)).toBeGreaterThan(0n);
    expect(valuations(0n)).toEqual({ asset: 0n, quote: 0n });
    expect(valuations(800n * UNIT)?.quote).toBe(800n);
    expect(valuations(800n * UNIT)?.asset).toBeGreaterThan(0n);
    expect(
      rangeGrowth(
        market,
        [{ priceTick: pool.priceTick, principalX36: { asset: 0n, quote: 0n } }],
        initial.initialValue,
      )?.asset,
    ).toBeLessThan(0n);
    expect(rangeGrowth(market, [], 0n)).toBeNull();
  });
});
