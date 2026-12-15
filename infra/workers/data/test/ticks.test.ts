import { PROTOCOL_DATA_PATH } from "@yld-cx/sdk/endpoints";
import { pairIdFor } from "@yld-cx/sdk/ethereum";
import test from "node:test";
import assert from "node:assert/strict";
import { dataQuery } from "@yld-cx/skills/data-query";
import worker from "../src/index.ts";
import { getTicks, tickQuery } from "../src/ticks.ts";
import { environment, TestDatabase } from "./helpers.ts";

const A = "0x1111111111111111111111111111111111111111" as const;
const Q = "0x2222222222222222222222222222222222222222" as const;
const B = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd" as const;
const Q128 = 1n << 128n;
const tick: {
  id: bigint;
  asset: `0x${string}`;
  quote: `0x${string}`;
  priceX128: bigint;
  availableSupply: bigint;
} = {
  id: 1n,
  asset: A,
  quote: Q,
  priceX128: 2n * Q128,
  availableSupply: 10n ** 40n,
};

function testDatabase() {
  const db = new TestDatabase();
  const putTick = (
    chainId: number,
    { id, ...state }: typeof tick,
    active = state.availableSupply > 0n,
    timestamp = 0,
  ) =>
    db.sqlite
      .prepare(
        "INSERT INTO ticks(id, chain_id, meta, timestamp) VALUES (?, ?, ?, ?)",
      )
      .run(
        `${chainId}:${id}`,
        chainId,
        JSON.stringify(
          {
            ...state,
            tickId: id,
            active,
            pairId: pairIdFor(state.asset, state.quote),
            direction:
              state.asset.toLowerCase() < state.quote.toLowerCase() ? 0 : 1,
          },
          (_, value) => (typeof value === "bigint" ? value.toString() : value),
        ),
        timestamp,
      );
  return { db, putTick };
}

async function pageTicks(db: TestDatabase, chainIds: number[], page: number) {
  if (!chainIds.length) return [];
  const found = await getTicks(
    tickQuery(dataQuery({ chainIds, page, groupBy: "market", limit: 8 })),
    environment(db),
  );
  return found.ticks.map((row) => ({
    chainId: row.chainId,
    tick: {
      id: BigInt(row.tickId),
      asset: row.asset.toLowerCase(),
      quote: row.quote.toLowerCase(),
      priceX128: BigInt(row.priceX128),
      availableSupply: BigInt(row.availableSupply),
    },
  }));
}

test("D1 ranks active, funded ticks independently in both directions and one-sided markets", async () => {
  const { db, putTick } = testDatabase();
  const ask = { ...tick, priceX128: 9n };
  const bid = { ...tick, id: 2n, asset: Q, quote: A, priceX128: 10n };
  const oneSided = { ...tick, id: 3n, asset: B, priceX128: 5n };
  for (const best of [ask, bid, oneSided]) putTick(8453, best);
  putTick(8453, { ...ask, id: 4n, priceX128: 1n }, false);
  putTick(8453, { ...ask, id: 5n, priceX128: 1n, availableSupply: 0n }, true);
  const deeperBid = { ...bid, id: 6n, priceX128: 11n };
  const deeperOneSided = { ...oneSided, id: 7n, priceX128: 6n };
  putTick(8453, deeperBid);
  putTick(8453, { ...deeperOneSided, asset: `0x${B.slice(2).toUpperCase()}` });
  const deeperAsks = Array.from({ length: 260 }, (_, i) => ({
    ...ask,
    id: BigInt(100 + i),
    priceX128: 10n,
  }));
  for (const [i, deeperAsk] of deeperAsks.entries())
    putTick(8453, deeperAsk, true, i + 1);
  assert.deepEqual(
    await pageTicks(db, [8453], 0),
    [
      ask,
      bid,
      oneSided,
      deeperAsks[0],
      deeperBid,
      deeperOneSided,
      ...deeperAsks.slice(1),
    ]
      .slice(0, 8)
      .map((tick) => ({ chainId: 8453, tick })),
  );
});

test("D1 compares uint256 decimal strings exactly and breaks ties by row ID", async () => {
  const { db, putTick } = testDatabase();
  const max = (1n << 256n) - 1n;
  const best = { ...tick, id: 10n, priceX128: max - 1n };
  const tied = { ...best, id: 2n };
  const worst = { ...tick, priceX128: max };
  putTick(8453, worst);
  putTick(8453, tied, true, 1000);
  putTick(8453, best);
  assert.deepEqual(
    await pageTicks(db, [8453], 0),
    [best, tied, worst].map((tick) => ({ chainId: 8453, tick })),
  );
});

test("D1 rotates global pages across price ranks and chains even when rank one is dust", async () => {
  const { db, putTick } = testDatabase();
  assert.deepEqual(await pageTicks(db, [1, 8453], 20), []);
  const directions = Array.from({ length: 23 }, (_, i) => ({
    chainId: i < 6 ? 1 : 8453,
    tick: {
      ...tick,
      id: BigInt(23 - i),
      asset: `0x${(i + 1).toString(16).padStart(40, "0")}` as const,
      priceX128: i === 0 ? Q128 / 2n : tick.priceX128,
      availableSupply: i === 0 ? 1n : tick.availableSupply,
    },
  }));
  for (const { chainId, tick } of directions.toReversed())
    putTick(chainId, tick);
  const dust = directions[0]!.tick;
  const deeper = { ...dust, id: 101n, priceX128: Q128, availableSupply: 1000n };
  const deepest = { ...deeper, id: 103n, priceX128: Q128 + 1n };
  const deeperOnBase = {
    ...directions[22]!.tick,
    id: 102n,
    priceX128: 3n * Q128,
  };
  putTick(1, deepest);
  putTick(1, deeper);
  putTick(8453, deeperOnBase);
  putTick(4663, tick);
  const page = (slot: number) => pageTicks(db, [8453, 1], slot);
  const pageSize = 8;
  assert.deepEqual(await page(0), directions.slice(0, pageSize));
  assert.deepEqual(await page(1), directions.slice(pageSize, 2 * pageSize));
  assert.deepEqual(await page(2), [
    ...directions.slice(2 * pageSize),
    { chainId: 1, tick: deeper },
  ]);
  assert.deepEqual(await page(3), [
    { chainId: 8453, tick: deeperOnBase },
    { chainId: 1, tick: deepest },
  ]);
  assert.deepEqual(await page(4), await page(0));
  assert.deepEqual(await pageTicks(db, [1], 0), [
    ...directions.slice(0, 6),
    { chainId: 1, tick: deeper },
    { chainId: 1, tick: deepest },
  ]);
  assert.deepEqual(await pageTicks(db, [], 0), []);

  const previous = directions[pageSize]!;
  const next = {
    ...previous.tick,
    id: 999n,
    priceX128: previous.tick.priceX128 - 1n,
  };
  putTick(previous.chainId, next, true, 2000);
  assert.deepEqual(await page(5), [
    { chainId: previous.chainId, tick: next },
    ...directions.slice(pageSize + 1, 2 * pageSize),
  ]);
  assert.deepEqual(await page(7), [
    previous,
    { chainId: 8453, tick: deeperOnBase },
    { chainId: 1, tick: deepest },
  ]);
});

test("/ticks canonicalizes valid queries, caches results and preserves uint256 strings", async () => {
  const { db, putTick } = testDatabase();
  const max = (1n << 256n) - 1n;
  putTick(8453, { ...tick, asset: B, availableSupply: max }, true, 7);
  putTick(8453, { ...tick, asset: B, id: 2n, availableSupply: 9n }, true, 8);
  putTick(8453, { ...tick, id: 3n });
  putTick(1, { ...tick, asset: B, id: 4n, availableSupply: 100n }, true, 10);
  const raw = new URL(`https://data.test${PROTOCOL_DATA_PATH}/ticks`);
  raw.search = new URLSearchParams({
    quote: Q,
    asset: B.toUpperCase().replace("0X", "0x"),
    order: "desc",
    sort: "availableSupply",
    page: "2",
    limit: "1",
    chainIds: "8453,1",
  }).toString();
  const request = (url: string | URL) =>
    worker.fetch(new Request(url), environment(db));
  const redirect = await request(raw);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("cache-control"), "no-store");
  const location = redirect.headers.get("location")!;
  assert.equal(
    location,
    `${PROTOCOL_DATA_PATH}/ticks?asset=${B}&chainIds=1%2C8453&limit=1&order=desc&page=2&quote=${Q}&sort=availableSupply`,
  );
  const before = db.queries;
  const selected = await request(new URL(location, raw));
  assert.equal(selected.status, 200);
  assert.equal(
    selected.headers.get("cache-control"),
    "public, max-age=300, s-maxage=300",
  );
  const payload = (await selected.json()) as {
    page: number;
    total: number;
    totalPages: number;
    ticks: { tickId: string }[];
  };
  assert.deepEqual(
    {
      page: payload.page,
      total: payload.total,
      totalPages: payload.totalPages,
      tickId: payload.ticks[0]?.tickId,
    },
    { page: 2, total: 3, totalPages: 3, tickId: "2" },
  );
  assert.equal(
    db.queries - before,
    1,
    "one query supplies both the page and its metadata",
  );
  const wrapped = await request(
    new URL(location.replace("page=2", "page=3"), raw),
  );
  assert.deepEqual(await wrapped.json(), {
    page: 0,
    limit: 1,
    total: 3,
    totalPages: 3,
    ticks: [
      {
        chainId: 8453,
        tickId: "1",
        pairId: pairIdFor(B, Q).toString(),
        direction: 1,
        asset: B,
        quote: Q,
        priceX128: tick.priceX128.toString(),
        availableSupply: max.toString(),
        active: true,
        timestamp: 7,
      },
    ],
  });
  const empty = await request(
    new URL(
      location.replace(B, "0x9999999999999999999999999999999999999999"),
      raw,
    ),
  );
  assert.deepEqual(await empty.json(), {
    ticks: [],
    page: 0,
    limit: 1,
    total: 0,
    totalPages: 0,
  });
  for (const query of [
    "chainIds=0",
    "chainIds=",
    "limit=101",
    "page=-1",
    "page=9007199254740992",
    "order=sideways",
    "groupBy=pair",
    "sort=priceX128%3Bdrop",
    "asset=0x1234",
    "page=0&page=1",
    "where=anything",
  ]) {
    const invalid = await request(
      new URL(`${PROTOCOL_DATA_PATH}/ticks?${query}`, raw),
    );
    assert.equal(invalid.status, 400, query);
    assert.equal(invalid.headers.get("cache-control"), "no-store");
  }
});
