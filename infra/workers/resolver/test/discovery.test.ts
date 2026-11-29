import test from "node:test";
import assert from "node:assert/strict";
import { Q128 } from "@yld-cx/sdk/ethereum";
import { discoverTicks, estimatedSurplus } from "../src/ticks.ts";
import { Subrequests } from "../src/subrequests.ts";

const A = "0x1111111111111111111111111111111111111111" as const;
const Q = "0x2222222222222222222222222222222222222222" as const;
const tick = {
  id: 1n,
  asset: A,
  quote: Q,
  priceX128: 2n * Q128,
  availableSupply: 10n ** 40n,
};

test("each tick compares its book cost with actual AMM proceeds in its own selling direction", () => {
  const forward = {
    tokenIn: A,
    tokenOut: Q,
    amountIn: "10",
    estimatedAmountOut: "30",
    minimumAmountOut: "29",
    quotedAt: Date.now(),
  };
  const reverse = {
    ...forward,
    tokenIn: Q,
    tokenOut: A,
    amountIn: "100",
    estimatedAmountOut: "31",
  };
  const reversed = { ...tick, asset: Q, quote: A, priceX128: Q128 / 4n };
  assert.equal(estimatedSurplus(tick, forward, 10n), 10n);
  assert.equal(estimatedSurplus(reversed, reverse, 100n), 6n);
  assert.equal(estimatedSurplus(reversed, forward, 100n), 0n);
  assert.equal(
    estimatedSurplus(tick, { ...forward, estimatedAmountOut: "19" }, 10n),
    -1n,
  );
  assert.equal(estimatedSurplus(tick, { ...forward, quotedAt: 0 }, 10n), 0n);
});

test("discovery discards unsupported tokens and consumes one service binding request", async () => {
  const subrequests = new Subrequests(2);
  const row = {
    ...tick,
    tickId: "1",
    priceX128: tick.priceX128.toString(),
    availableSupply: tick.availableSupply.toString(),
    active: true,
  };
  const env = {
    DATA_ORIGIN: "https://data.test",
    DATA: {
      fetch: async (request: Request) => {
        assert.equal(
          new URL(request.url).search,
          "?chainIds=1%2C8453&groupBy=market&limit=8&order=asc&page=21&sort=priceX128",
        );
        return Response.json({
          ticks: [
            {
              ...row,
              id: undefined,
              chainId: 1,
              quote: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            },
            { ...row, id: undefined, chainId: 8453 },
          ],
        });
      },
    } as Fetcher,
  };
  assert.deepEqual(
    await discoverTicks(
      env,
      subrequests,
      [1, 8453],
      21,
      new AbortController().signal,
    ),
    [{ chainId: 8453, tick }],
  );
  assert.equal(subrequests.remaining, 1);
});
