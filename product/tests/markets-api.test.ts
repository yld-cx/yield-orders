import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/markets/route";
import { registry } from "@/lib/registry";
import { getTrendingMarkets } from "@/server/markets";
import { USD_ADDRESSES } from "@/lib/trending-markets";
const baseNetwork = "eip155:8453";
const quote = USD_ADDRESSES[baseNetwork];
const mocks = vi.hoisted(() => ({
  sdk: vi.fn(),
  discovery: vi.fn(),
  metadata: vi.fn(),
  liability: vi.fn(),
}));
vi.mock("@/lib/rpc", () => ({ getSdk: mocks.sdk }));
vi.mock("@/lib/token-metadata", () => ({
  fetchTokenMetadata: mocks.metadata,
}));
vi.mock("@/server/token-discovery", () => ({
  discoverTokens: mocks.discovery,
}));
const configs = registry.getMarkets(baseNetwork);
const assetOf = (market: (typeof configs)[number]) =>
  market.token0.address === quote
    ? market.token1.address
    : market.token0.address;
const assets = [...new Set(configs.map(assetOf))];
const fundedAmounts = new Map(
  assets.slice(1, 3).map((asset, index) => [asset, [1n, 1000n][index]]),
);
const metadata = registry.getTokens(baseNetwork).map((token) => ({
  ...token,
  status: "available",
  symbol: token.address === quote ? "USDC" : "ASSET",
  name: "Token",
}));
const request = (query = "chainId=8453") =>
  new Request(`https://yld.cx/api/markets?${query}`);
beforeEach(() => {
  mocks.sdk.mockReset().mockReturnValue({ tokenLiability: mocks.liability });
  mocks.liability.mockReset().mockResolvedValue(0n);
  mocks.metadata.mockReset().mockResolvedValue(metadata);
  mocks.discovery
    .mockReset()
    .mockResolvedValue([
      { address: "0xffffffffffffffffffffffffffffffffffffffff" },
      { address: "0x1111111111111111111111111111111111111111" },
    ]);
});
describe("lightweight market explorer", () => {
  it
    .skipIf(fundedAmounts.size === 0)
    .each([
      "chainId=8453",
      "chainId=8453&tag=all",
      "chainId=8453&search=ignored&page=999",
    ])(
    "returns funded markets first in a cacheable response: %s",
    async (query) => {
      mocks.liability.mockImplementation(
        async (asset) => fundedAmounts.get(asset) ?? 0n,
      );
      const response = await GET(request(query));
      expect(await response.json()).toEqual({
        markets: [
          ...configs.flatMap((market) => {
            const amount = fundedAmounts.get(assetOf(market));
            return amount === undefined
              ? []
              : [{ ...market, assetTVL: amount.toString() }];
          }),
          ...configs.filter((market) => !fundedAmounts.has(assetOf(market))),
        ],
      });
      expect(response.headers.get("cache-control")).toBe(
        "public, max-age=0, s-maxage=86400",
      );
      expect(mocks.sdk).toHaveBeenCalledExactlyOnceWith("base");
      expect(mocks.liability).toHaveBeenCalledTimes(assets.length);
      expect(mocks.liability).not.toHaveBeenCalledWith(quote);
      expect(mocks.discovery).not.toHaveBeenCalled();
    },
  );
  it("preserves YieldList order and omits assetTVL when all asset TVLs are zero", async () => {
    const response = await GET(request());
    expect(await response.json()).toEqual({ markets: configs });
  });
  it.skipIf(!configs.length)(
    "preserves raw asset TVL precision without adding liability reads",
    async () => {
      const amount = (1n << 200n) + 123n;
      mocks.liability.mockImplementation(async (asset) =>
        asset === assetOf(configs[0]) ? amount : 0n,
      );
      const body = await (await GET(request())).json();
      expect(
        body.markets.find(
          (market: { key: string }) => market.key === configs[0].key,
        ).assetTVL,
      ).toBe(amount.toString());
      expect(mocks.liability).toHaveBeenCalledTimes(assets.length);
      expect(configs[0]).not.toHaveProperty("assetTVL");
    },
  );
  it.skipIf(!configs.length)(
    "coalesces concurrent YieldList sorting checks",
    async () => {
      await Promise.all([GET(request()), GET(request())]);
      expect(mocks.metadata).toHaveBeenCalledTimes(1);
      expect(mocks.liability).toHaveBeenCalledTimes(assets.length);
    },
  );
  it.skipIf(!configs.length)(
    "falls back to the default YieldList on an RPC failure and retries on the next request",
    async () => {
      mocks.liability.mockRejectedValueOnce(new Error("RPC unavailable"));
      const response = await GET(request());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ markets: configs });
      expect(response.headers.get("cache-control")).toBe("no-store");
      mocks.liability.mockResolvedValue(1n);
      expect((await GET(request())).headers.get("cache-control")).toBe(
        "public, max-age=0, s-maxage=86400",
      );
      expect(mocks.metadata).toHaveBeenCalledTimes(2);
    },
  );
  it.skipIf(!configs.length)(
    "falls back to the default YieldList when asset metadata is unavailable",
    async () => {
      mocks.metadata.mockResolvedValueOnce(
        metadata.map((token) => ({ ...token, status: "unavailable" })),
      );
      const response = await GET(request());
      expect(await response.json()).toEqual({ markets: configs });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(mocks.sdk).not.toHaveBeenCalled();
    },
  );
  it("discovers trending tokens without tick scans and caches for one day", async () => {
    const response = await GET(request("chainId=8453&tag=trending"));
    const body = await response.json();
    expect(body.markets).toHaveLength(2);
    expect(body.markets[0].key).toContain(
      "0xffffffffffffffffffffffffffffffffffffffff",
    );
    expect(
      body.markets.every(
        (market: { assetTVL?: string }) => !Object.hasOwn(market, "assetTVL"),
      ),
    ).toBe(true);
    expect(mocks.sdk).not.toHaveBeenCalled();
    expect(mocks.metadata).not.toHaveBeenCalled();
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=0, s-maxage=86400",
    );
  });
  it("retries empty discovery instead of caching an empty list for a day", async () => {
    mocks.discovery.mockResolvedValueOnce([]);
    const response = await GET(request("chainId=8453&tag=trending"));
    expect(await response.json()).toEqual({ markets: [] });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(
      (await (await GET(request("chainId=8453&tag=trending"))).json()).markets,
    ).toHaveLength(2);
    expect(mocks.discovery).toHaveBeenCalledTimes(2);
  });
  it("coalesces concurrent trending misses", async () => {
    await Promise.all([getTrendingMarkets("base"), getTrendingMarkets("base")]);
    expect(mocks.discovery).toHaveBeenCalledTimes(1);
    await getTrendingMarkets("base");
    expect(mocks.discovery).toHaveBeenCalledTimes(2);
  });
  it("keeps listed markets accessible after discovery failure", async () => {
    mocks.discovery.mockRejectedValueOnce(new Error("private upstream error"));
    const response = await GET(request("chainId=8453&tag=trending"));
    expect(await response.json()).toEqual({ markets: configs });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.sdk).not.toHaveBeenCalled();
  });
  it.each([
    "",
    "chainId=10",
    "chainId=8453&chainId=1",
    "chainId=8453&duration=14",
    "chainId=8453&duration=7",
    "chainId=8453&duration=30",
    "chainId=8453&duration=7&duration=30",
    "chainId=8453&tag=invalid",
    "chainId=8453&tag=all&tag=trending",
  ])("preserves request validation: %s", async (query) => {
    const response = await GET(request(query));
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.sdk).not.toHaveBeenCalled();
  });
});
