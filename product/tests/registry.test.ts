import { describe, it, expect } from "vitest";
import { Category, PRODUCT_MARKET, type NetworkId } from "@yld-cx/sdk";
import {
  Registry,
  canonicalPair,
  pairKey,
  normalizeAddress,
  networkSchema,
  yieldListSchema,
  marketMetadataSchema,
  decodeBase58,
} from "@yld-cx/sdk/registry";
import list from "../public/yieldlist.json";
const network = "eip155:8453",
  a = "0x4200000000000000000000000000000000000006",
  b = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
describe("YieldList", () => {
  it("validates registry entries and defaults", () => {
    const registry = new Registry(list);
    for (const [id, markets] of Object.entries(list.markets)) {
      expect(
        registry.getMarkets(id as NetworkId).map(({ key }) => key),
      ).toEqual(Object.keys(markets));
    }
    expect(marketMetadataSchema.parse({})).toEqual({
      tags: [],
    });
  });
  it.each([
    "eip155:1",
    "eip155:8453",
    "eip155:4663",
    "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  ])("accepts CAIP-2 %s", (v) =>
    expect(networkSchema.safeParse(v).success).toBe(true),
  );
  it.each([
    "base",
    "eip155:0",
    "eip155:01",
    "eip155:-1",
    "solana:invalid",
    "eip155:1:2",
  ])("rejects network %s", (v) =>
    expect(networkSchema.safeParse(v).success).toBe(false),
  );
  it("normalizes EVM case and orders by address bytes", () => {
    expect(normalizeAddress(network, b.toUpperCase().replace("0X", "0x"))).toBe(
      b,
    );
    expect(canonicalPair(network, b, a)).toEqual([a, b]);
    expect(pairKey(network, b, a)).toBe(`${a}:${b}`);
    expect(() => canonicalPair(network, a, a)).toThrow();
    expect(() => normalizeAddress(network, "0x0")).toThrow();
  });
  it("preserves Solana case and compares decoded bytes", () => {
    const n = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      first = "11111111111111111111111111111111",
      second = "So11111111111111111111111111111111111111112";
    expect(decodeBase58(second)).toHaveLength(32);
    expect(canonicalPair(n, second, first)).toEqual([first, second]);
    expect(normalizeAddress(n, second)).toBe(second);
    expect(normalizeAddress(n, second.toLowerCase())).not.toBe(second);
  });
  it("indexes token identity, reverse market lookup, tags, pair and address searches", () => {
    const r = new Registry(list);
    const entries: [string, { tags?: string[] }][] = Object.entries(
      list.markets[network] ?? {},
    );
    const keys = entries.map(([key]) => key);
    const addresses = [...new Set(keys.flatMap((key) => key.split(":")))];
    expect(r.getTokens(network)).toEqual(
      addresses.map((address) => ({ network, address })),
    );
    expect(r.data).not.toHaveProperty("tokens");
    for (const address of addresses) {
      const expected = keys.filter((key) => key.split(":").includes(address));
      expect(r.getToken(network, address)).toEqual({ network, address });
      expect(
        r.getMarketsByToken(network, address).map(({ key }) => key),
      ).toEqual(expected);
      expect(r.searchMarkets(network, address).map(({ key }) => key)).toEqual(
        expected,
      );
    }
    for (const key of keys) {
      const [token0, token1] = key.split(":");
      expect(r.getMarket(network, token1, token0)?.key).toBe(key);
      const metadata = [
        { address: token0, symbol: "FIRST", name: "First Test Token" },
        { address: token1, symbol: "SECOND", name: "Second Test Token" },
      ];
      expect(
        r
          .searchMarkets(network, "first test token", metadata)
          .map(({ key }) => key),
      ).toEqual(keys.filter((pair) => pair.split(":").includes(token0)));
      expect(
        r
          .searchMarkets(network, "SECOND / FIRST", metadata)
          .map(({ key }) => key),
      ).toEqual([key]);
    }
    expect(
      r.getMarketsByTag(network, Category.BlueChip).map(({ key }) => key),
    ).toEqual(
      entries
        .filter(([, entry]) => entry.tags?.includes(Category.BlueChip))
        .map(([key]) => key),
    );
  });
  it.each([
    { stepTicks: 0 },
    { stepTicks: -10 },
    { stepTicks: 0.1 },
    { stepTicks: 1000, baseTick: 1 },
    { baseTick: 887273 },
    { defaultDuration: 14 },
    { telegramPost: "javascript:alert(1)" },
    { featured: true },
  ])("rejects invalid market metadata %j", (v) =>
    expect(marketMetadataSchema.safeParse(v).success).toBe(false),
  );
  it("accepts optional metadata without redundant fields", () => {
    expect(
      marketMetadataSchema.parse({
        baseTick: -196001,
        telegramPost: "https://t.me/yld_cx/123",
      }),
    ).toEqual({
      tags: [],
      baseTick: -196001,
      telegramPost: "https://t.me/yld_cx/123",
    });
    for (const market of new Registry(list).getMarkets(network)) {
      expect(market.stepTicks).toBe(PRODUCT_MARKET.stepTicks);
      expect(market.defaultDuration).toBe(PRODUCT_MARKET.duration);
    }
    expect(marketMetadataSchema.safeParse({ stepTicks: 1000 }).success).toBe(
      false,
    );
    expect(
      marketMetadataSchema.safeParse({ defaultDuration: 30 }).success,
    ).toBe(false);
  });
  it("validates pairs independently and rejects static token metadata", () => {
    const reversed = {
      ...list,
      markets: {
        ...list.markets,
        [network]: { ...list.markets[network], [`${b}:${a}`]: {} },
      },
    };
    expect(yieldListSchema.safeParse(reversed).success).toBe(false);
    const arbitrary = "0x1111111111111111111111111111111111111111";
    expect(
      yieldListSchema.safeParse({
        version: 1,
        markets: { [network]: { [`${arbitrary}:${b}`]: {} } },
      }).success,
    ).toBe(true);
    expect(yieldListSchema.safeParse({ ...list, tokens: {} }).success).toBe(
      false,
    );
    expect(
      marketMetadataSchema.safeParse({ tags: ["stable", "stable"] }).success,
    ).toBe(false);
    expect(marketMetadataSchema.safeParse({ tags: ["verified"] }).success).toBe(
      false,
    );
  });
});
