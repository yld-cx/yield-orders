import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PositionStrategy, type Token } from "@yld-cx/sdk";
import { defaultRangeMarket } from "@/lib/range-route";
import { RangeStatus } from "@yld-cx/sdk/ethereum";
import { RangeScreen } from "@/components/range/range-screen";

const token0: Token = {
  network: "eip155:8453",
  address: "0x4200000000000000000000000000000000000006",
  symbol: "WETH",
  name: "Wrapped Ether",
  decimals: 18,
  listed: true,
};
const token1: Token = {
  network: token0.network,
  address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  symbol: "USDC",
  name: "USDC",
  decimals: 6,
  listed: true,
};
const market = defaultRangeMarket("base");
const owner = "0x00000000000000000000000000000000000000a1";

vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: readonly string[] }) =>
    queryKey[0] === PositionStrategy.Range
      ? {
          data: {
            key: { market, owner, positionIndex: 0n },
            state: RangeStatus.Active,
            ordered: [],
            active: [],
            principalX36: { asset: 0n, quote: 0n },
            rangeYield: { asset: 10n ** 18n, quote: 2_000_000n },
            collectible: { asset: 0n, quote: 3_000_000n },
          },
        }
      : {},
}));

vi.mock("wagmi", () => ({ useConnection: () => ({ address: owner }) }));
vi.mock("@/hooks/use-market", () => ({
  useMarket: () => ({
    market: { token0, token1 },
    pair: { data: [0, 0, 0, true] },
  }),
}));
vi.mock("@/lib/rpc", () => ({ getSdk: () => ({}) }));
vi.mock("@/components/markets/market-pair-form", () => ({
  MarketPairForm: () => null,
}));
vi.mock("@/components/transactions/transaction-flow", () => ({
  TransactionFlow: ({ label }: { label: string }) => <button>{label}</button>,
}));
vi.mock("@/components/wallet/wallet-connect", () => ({
  NetworkGuard: () => null,
}));

it("keeps the active range tick book and position details in separate panels", () => {
  const html = renderToStaticMarkup(<RangeScreen market={market} />);
  expect(html).toMatch(/data-slot="range-panels"[^>]*lg:grid-cols-2/);
  const [, ticks, details] = html.split(
    /<section aria-label="(?:Range ticks|Position details)"/,
  );
  expect(ticks).toContain('aria-label="Select Yield Market"');
  expect(ticks).toContain('aria-label="Yield Book"');
  expect(details).toContain("Range Yield");
  expect(details).toContain(">Collect</button>");
  expect(details).toContain(">Close Range</button>");
});

it("signs positive Range and Rent Yield and explains the two Range Yield denominations", () => {
  const html = renderToStaticMarkup(<RangeScreen market={market} />);
  expect(html).toContain(
    "Both amounts express the same estimated gain from linked grid trading in different token denominations.",
  );
  expect(html).toMatch(/Range Yield.*>\+1 WETH<.*>\+2 USDC</s);
  expect(html).toMatch(/Rent Yield.*>0 WETH<.*>\+3 USDC</s);
});
