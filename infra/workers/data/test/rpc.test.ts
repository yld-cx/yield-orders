import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { indexingNetwork, supportedNetworks } from "../src/networks.ts";
import { rpcFor, synchronize } from "../src/sync.ts";
import { RPC_BATCH_WAIT_MS } from "@yld-cx/sdk/ethereum/rpc";
import {
  decodeFunctionData,
  encodeFunctionResult,
  multicall3Abi,
  toHex,
  type Hex,
} from "viem";
import { abi } from "../src/events.ts";
import {
  eventKeyPrefix,
  environment,
  hash,
  supplied,
  TestDatabase,
  tickState,
} from "./helpers.ts";

const primary = "https://primary.test/rpc";
const secondary = "https://secondary.test/rpc";
const base = supportedNetworks.find((n) => n.name === "base")!;
const network = () =>
  indexingNetwork(
    {
      ...environment(),
      RPC_URLS: JSON.stringify({ base: [primary, secondary] }),
    },
    base,
  );

function reply(init: RequestInit | undefined, result: unknown) {
  const requests = JSON.parse(String(init?.body));
  return Response.json(
    requests.map(({ id }: { id: number }) => ({ jsonrpc: "2.0", id, result })),
  );
}

test("RPC overrides accept ordered URL arrays by name or chain ID", () => {
  const env = environment();
  for (const n of supportedNetworks) {
    for (const key of [n.name, String(n.chainId)]) {
      for (const value of [[primary, secondary], [primary]]) {
        assert.deepEqual(
          indexingNetwork(
            { ...env, RPC_URLS: JSON.stringify({ [key]: value }) },
            n,
          ).rpcUrls,
          value,
        );
      }
    }
    assert.deepEqual(
      indexingNetwork(
        {
          ...env,
          RPC_URLS: JSON.stringify({
            [n.name]: [secondary],
            [n.chainId]: [primary],
          }),
        },
        n,
      ).rpcUrls,
      [primary],
    );
  }
});

test("invalid RPC lists fail configuration without exposing endpoint credentials", () => {
  const env = environment();
  for (const value of [
    [],
    "",
    primary,
    42,
    {},
    [primary, 42],
    ["ftp://secret.test/key"],
    ["http://secret.test/key"],
    ["secret-key"],
  ]) {
    assert.throws(
      () =>
        indexingNetwork(
          { ...env, RPC_URLS: JSON.stringify({ base: value }) },
          base,
        ),
      /^Error: Invalid RPC URLs?$/,
    );
  }
});

test("a healthy primary handles head, logs and block reads without contacting the fallback", async (t) => {
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      const [{ method, params }] = JSON.parse(String(init?.body));
      if (method === "eth_blockNumber") return reply(init, "0x1f");
      if (method === "eth_getLogs") {
        assert.equal(params[0].address, base.address);
        return reply(init, []);
      }
      assert.equal(method, "eth_getBlockByNumber");
      return reply(init, { number: "0xa", timestamp: "0x78", hash: hash(10) });
    },
  );
  const rpc = rpcFor(network());
  assert.equal(await rpc.head(), 31n);
  assert.deepEqual(await rpc.logs(10n, 20n), []);
  const block = await rpc.block(10n);
  assert.equal(block.timestamp, 120n);
  assert.equal(block.hash, hash(10));
  assert.deepEqual(calls, [primary, primary, primary]);
});

for (const failPrimary of [false, true]) {
  test(`concurrent block reads share one HTTP batch per provider; fallback=${failPrimary}`, async (t) => {
    const calls: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(url);
        const requests = JSON.parse(String(init?.body));
        assert.equal(requests.length, 3);
        if (failPrimary && url === primary)
          return new Response("Unavailable", { status: 503 });
        return Response.json(
          requests.map(
            ({
              id,
              method,
              params,
            }: {
              id: number;
              method: string;
              params: [string];
            }) => {
              assert.equal(method, "eth_getBlockByNumber");
              const number = Number(BigInt(params[0]));
              return {
                jsonrpc: "2.0",
                id,
                result: {
                  number: params[0],
                  timestamp: `0x${(number * 12).toString(16)}`,
                  hash: hash(number),
                },
              };
            },
          ),
        );
      },
    );
    const rpc = rpcFor(network());
    const blocks = await Promise.all(
      [10n, 11n, 12n].map((number) => rpc.block(number)),
    );
    assert.deepEqual(
      blocks.map((block) => block.timestamp),
      [120n, 132n, 144n],
    );
    assert.deepEqual(
      blocks.map((block) => block.hash),
      [hash(10), hash(11), hash(12)],
    );
    assert.deepEqual(calls, failPrimary ? [primary, secondary] : [primary]);
  });
}

test("head, logs and block reads fail over in order and return to a recovered primary", async (t) => {
  const calls: string[] = [];
  let primaryFailed = true;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url === primary && primaryFailed)
        return new Response("Unavailable", { status: 503 });
      const [{ method }] = JSON.parse(String(init?.body));
      if (method === "eth_blockNumber") return reply(init, "0x1f");
      if (method === "eth_getLogs") return reply(init, []);
      return reply(init, { number: "0xa", timestamp: "0x78", hash: hash(10) });
    },
  );
  const rpc = rpcFor(network());
  assert.equal(await rpc.head(), 31n);
  assert.deepEqual(await rpc.logs(10n, 20n), []);
  const block = await rpc.block(10n);
  assert.equal(block.timestamp, 120n);
  assert.equal(block.hash, hash(10));
  primaryFailed = false;
  assert.equal(await rpc.head(), 31n);
  assert.deepEqual(calls, [
    primary,
    secondary,
    primary,
    secondary,
    primary,
    secondary,
    primary,
  ]);
});

test("rate limits, RPC errors, network errors and timeouts reach the fallback", async (t) => {
  for (const failure of [
    "rate-limit",
    "rpc-error",
    "network",
    "timeout",
  ] as const) {
    await t.test(failure, { timeout: 5_000 }, async (t) => {
      const calls: string[] = [];
      t.mock.method(
        globalThis,
        "fetch",
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          calls.push(url);
          if (url === secondary) return reply(init, "0x1f");
          if (failure === "rate-limit")
            return new Response("Too many requests", { status: 429 });
          if (failure === "rpc-error") {
            const requests = JSON.parse(String(init?.body));
            return Response.json(
              requests.map(({ id }: { id: number }) => ({
                jsonrpc: "2.0",
                id,
                error: { code: -32005, message: "Limit exceeded" },
              })),
            );
          }
          if (failure === "network") throw new TypeError("Network unavailable");
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal!.reason),
              { once: true },
            );
          });
        },
      );
      if (failure === "timeout") {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const head = rpcFor(network()).head();
        t.mock.timers.tick(RPC_BATCH_WAIT_MS);
        await new Promise<void>((resolve) => setImmediate(resolve));
        t.mock.timers.tick(10_000);
        await new Promise<void>((resolve) => setImmediate(resolve));
        t.mock.timers.tick(RPC_BATCH_WAIT_MS);
        assert.equal(await head, 31n);
      } else {
        assert.equal(await rpcFor(network()).head(), 31n);
      }
      assert.deepEqual(calls, [primary, secondary]);
    });
  }
});

test("response-size limits apply to each endpoint and oversized responses fail over", async (t) => {
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      return url === primary
        ? new Response("x".repeat(4 * 1024 * 1024 + 1))
        : reply(init, "0x1f");
    },
  );
  assert.equal(await rpcFor(network()).head(), 31n);
  assert.deepEqual(calls, [primary, secondary]);
});

test("failure of every endpoint exhausts only the bounded retry rounds", async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response("Unavailable", { status: 503 });
  });
  await assert.rejects(rpcFor(network()).head());
  assert.deepEqual(calls, [primary, secondary, primary, secondary]);
});

test("optional private endpoint precedes public endpoints and falls back in order", async (t) => {
  const url = "https://private.test/credential";
  const n = indexingNetwork(
    {
      ...environment(),
      RPC_URLS: JSON.stringify({ base: [primary, secondary] }),
      PRIVATE_RPC_BASE: url,
    },
    base,
  );
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      return String(input) !== secondary
        ? new Response("Unavailable", { status: 503 })
        : reply(init, "0x1f");
    },
  );
  assert.equal(await rpcFor(n).head(), 31n);
  assert.deepEqual(calls, [url, primary, secondary]);
  assert.throws(
    () =>
      indexingNetwork(
        { ...environment(), PRIVATE_RPC_BASE: "secret-token!" },
        base,
      ),
    /^Error: Invalid RPC URL$/,
  );
});

test("log fallback failure stops at the last committed range and resumes at the same size", async (t) => {
  const db = new TestDatabase();
  const privateUrl =
    "https://user:password@private.test/path-secret?key=query-secret";
  const logs: Array<Record<string, unknown>> = [];
  t.mock.method(console, "log", (message: string) =>
    logs.push(JSON.parse(message)),
  );
  const attempts: [string, bigint, bigint][] = [];
  let unavailable = true;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const host = new URL(String(input)).hostname;
      const [{ method, params }] = JSON.parse(String(init?.body));
      if (method === "eth_blockNumber") return reply(init, toHex(2_041));
      assert.equal(method, "eth_getLogs");
      const from = BigInt(params[0].fromBlock);
      attempts.push([host, from, BigInt(params[0].toBlock)]);
      if (unavailable && from === 1_010n) {
        throw new TypeError("Provider echoed path-secret and a bare-secret", {
          cause: Object.assign(new Error("query-secret"), {
            code: "ECONNRESET",
          }),
        });
      }
      return reply(init, []);
    },
  );
  const env = {
    ...environment(db),
    SYNC_CHUNK_SIZE: "1000",
    SYNC_CHUNK_DELAY_MS: "0",
    RPC_URLS: JSON.stringify({ base: [secondary] }),
    PRIVATE_RPC_BASE: privateUrl,
  };
  const saved = () =>
    JSON.parse(
      String(
        db.rows(
          `SELECT meta FROM state WHERE key = '${eventKeyPrefix}8453'`,
        )[0]!.meta,
      ),
    );
  await synchronize(env, 60_000);
  assert.equal(saved().lastBlock, 1_009);
  assert.equal(saved().chunkSize, undefined);
  assert.deepEqual(attempts, [
    ["private.test", 10n, 1_009n],
    ["private.test", 1_010n, 2_009n],
    ["secondary.test", 1_010n, 2_009n],
  ]);
  const diagnostic = logs.find((entry) => entry.type === "sync_error");
  assert.ok(diagnostic);
  assert.deepEqual(
    [
      diagnostic.network,
      diagnostic.phase,
      diagnostic.method,
      diagnostic.fromBlock,
      diagnostic.toBlock,
    ],
    ["base", "logs", "eth_getLogs", "1010", "2009"],
  );
  assert.equal(diagnostic.name, "HttpRequestError");
  assert.equal(diagnostic.message, "RPC HTTP request failed");
  assert.equal((diagnostic.cause as { name: string }).name, "TypeError");
  assert.match(JSON.stringify(diagnostic), /ECONNRESET/);
  const summary = logs.find((entry) => entry.type === "sync_result");
  assert.ok(summary);
  assert.deepEqual(
    {
      startingCheckpoint: summary.startingCheckpoint,
      checkpoint: summary.checkpoint,
      safeBlock: summary.safeBlock,
      chunks: summary.chunks,
      indexedEvents: summary.indexedEvents,
      synchronizedTicks: summary.synchronizedTicks,
      rpcRequests: summary.rpcRequests,
      processedBlocks: summary.processedBlocks,
      lagBlocks: summary.lagBlocks,
      status: summary.status,
    },
    {
      startingCheckpoint: "9",
      checkpoint: "1009",
      safeBlock: "2039",
      chunks: 1,
      indexedEvents: 0,
      synchronizedTicks: 0,
      rpcRequests: 4,
      processedBlocks: "1000",
      lagBlocks: "1030",
      status: "failed",
    },
  );
  for (const secret of [
    privateUrl,
    "path-secret",
    "query-secret",
    "bare-secret",
    "user:password",
  ])
    assert.ok(!JSON.stringify(logs).includes(secret));

  unavailable = false;
  attempts.length = 0;
  await synchronize(env, 240_000);
  assert.equal(saved().lastBlock, 2_039);
  assert.deepEqual(attempts, [
    ["private.test", 1_010n, 2_009n],
    ["private.test", 2_010n, 2_039n],
  ]);
});

test("getTick uses one multicall at the confirmed block and rejects any reverted read", async (t) => {
  let fail = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const [{ method, params }] = JSON.parse(String(init?.body));
      assert.equal(method, "eth_call");
      assert.equal(params[1], "0x2000");
      const data = decodeFunctionData({
        abi: multicall3Abi,
        data: params[0].data,
      });
      assert.equal(data.functionName, "aggregate3");
      if (data.functionName !== "aggregate3")
        throw new Error("Unexpected call");
      assert.deepEqual(
        data.args[0].map(({ target, callData }) => {
          assert.equal(target.toLowerCase(), base.address);
          return decodeFunctionData({ abi, data: callData }).args?.[0];
        }),
        [1n, 2n],
      );
      const result = encodeFunctionResult({
        abi,
        functionName: "getTick",
        result: tickState(),
      });
      return reply(
        init,
        encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: [
            { success: true, returnData: result },
            { success: !fail, returnData: fail ? "0x" : result },
          ],
        }),
      );
    },
  );
  const rpc = rpcFor(network());
  const states = await rpc.ticks([1n, 2n], 8192n);
  assert.deepEqual(
    states.map((tick) => tick.availableSupply),
    [tickState().availableSupply, tickState().availableSupply],
  );
  fail = true;
  await assert.rejects(rpc.ticks([1n, 2n], 8192n));
});

test(
  "the execution deadline bounds Viem's Retry-After delay",
  { timeout: 2000 },
  async (t) => {
    const controller = new AbortController();
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      calls.push(String(input));
      if (String(input) === secondary) setTimeout(() => controller.abort(), 20);
      return new Response("Rate limited", {
        status: 429,
        headers: { "Retry-After": "3600" },
      });
    });
    await assert.rejects(
      rpcFor(network(), { signal: controller.signal }).head(),
      {
        name: "AbortError",
      },
    );
    assert.deepEqual(calls, [primary, secondary]);
  },
);

for (const scenario of ["healthy", "transient failure", "outage"] as const) {
  test(`sync batches confirmed block and tick reads (${scenario})`, (t) =>
    verifyTickSync(t, scenario));
}

test("the Free-plan budget counts fallback fetches and resumes an unfinished chunk next turn", async (t) => {
  const db = new TestDatabase();
  const start = 8200;
  const eventBlock = start + 19_000;
  const end = eventBlock + 999;
  const log = {
    ...supplied(eventBlock),
    blockNumber: toHex(eventBlock),
    transactionIndex: "0x0",
    logIndex: "0x0",
  };
  const tick = encodeFunctionResult({
    abi,
    functionName: "getTick",
    result: tickState(),
  });
  const ranges: number[] = [];
  const tickAttempts: string[] = [];
  let httpRequests = 0;
  let unavailable = true;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      httpRequests++;
      const calls = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params: [Hex | { fromBlock: Hex }, Hex];
      }[];
      if (calls[0]?.method === "eth_call") {
        tickAttempts.push(String(input));
        if (unavailable) return new Response("Unavailable", { status: 503 });
      }
      return Response.json(
        calls.map(({ id, method, params }) => {
          let result: unknown;
          switch (method) {
            case "eth_blockNumber":
              result = toHex(end + 2);
              break;
            case "eth_getLogs": {
              const from = Number(
                BigInt((params[0] as { fromBlock: Hex }).fromBlock),
              );
              ranges.push(from);
              result = from === eventBlock ? [log] : [];
              break;
            }
            case "eth_getBlockByNumber": {
              const number = Number(BigInt(params[0] as Hex));
              result = {
                number: params[0],
                timestamp: toHex(number * 12),
                hash: hash(number),
              };
              break;
            }
            case "eth_call":
              assert.equal(params[1], toHex(end));
              result = encodeFunctionResult({
                abi: multicall3Abi,
                functionName: "aggregate3",
                result: [{ success: true, returnData: tick }],
              });
              break;
            default:
              throw new Error(`Unexpected RPC method ${method}`);
          }
          return { jsonrpc: "2.0", id, result };
        }),
      );
    },
  );
  const env = {
    ...environment(db),
    SYNC_CHUNK_SIZE: "1000",
    SYNC_CHUNK_DELAY_MS: "0",
    EVENT_RETENTION_MONTHS: "2",
    RPC_URLS: JSON.stringify({ base: [primary, secondary] }),
    NETWORK_CONFIG: JSON.stringify({
      [base.chainId]: { startBlock: start, confirmations: 2 },
    }),
  };
  const checkpoint = () =>
    db.rows(
      `SELECT json_extract(meta, '$.lastBlock') AS block FROM state WHERE key = '${eventKeyPrefix}8453'`,
    )[0]?.block;
  await synchronize(env, 60_000, { now: () => 60_000 });
  assert.deepEqual(tickAttempts, [primary, secondary, primary]);
  assert.equal(httpRequests, 25);
  assert.equal(db.requests, 24); // Includes cleanup and lease release.
  assert.equal(checkpoint(), eventBlock - 1);
  assert.equal(db.rows("SELECT id FROM events").length, 0);
  assert.equal(db.rows("SELECT id FROM ticks").length, 0);
  assert.deepEqual(
    db.rows("SELECT key FROM state WHERE key LIKE 'sync:lease:%'"),
    [],
  );

  unavailable = false;
  await synchronize(env, 240_000, { now: () => 240_000 });
  assert.deepEqual(ranges, [
    ...Array.from({ length: 20 }, (_, i) => start + i * 1_000),
    eventBlock,
  ]);
  assert.equal(checkpoint(), end);
  assert.equal(db.rows("SELECT id FROM events").length, 1);
  assert.equal(db.rows("SELECT id FROM ticks").length, 1);
});

async function verifyTickSync(
  t: TestContext,
  scenario: "healthy" | "transient failure" | "outage",
) {
  const db = new TestDatabase();
  const start = 8200;
  const end = start + 9;
  const entries = Array.from({ length: 65 }, (_, i) => {
    const entry = supplied(start + (i % 2), i, 1n, base.chainId, BigInt(i + 1));
    return {
      ...entry,
      blockNumber: toHex(entry.blockNumber!),
      transactionIndex: toHex(entry.transactionIndex!),
      logIndex: toHex(entry.logIndex!),
    };
  });
  const tickData = encodeFunctionResult({
    abi,
    functionName: "getTick",
    result: tickState(),
  });
  const batches: string[][] = [];
  const heights: bigint[] = [];
  const groupSizes: number[] = [];
  const attempts = new Map<Hex, { url: string; time: number }[]>();
  let outage = scenario === "outage";
  const checkpoint = () =>
    db.rows(
      `SELECT json_extract(meta, '$.lastBlock') AS block FROM state WHERE key = '${eventKeyPrefix}8453'`,
    )[0]?.block;
  const countRows = (table: "events" | "ticks") =>
    db.rows(`SELECT count(*) AS count FROM ${table}`)[0]?.count;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const calls: {
        id: number;
        method: string;
        params: [Hex | { data: Hex }, Hex];
      }[] = JSON.parse(String(init?.body));
      batches.push(calls.map(({ method }) => method));
      const failed = new Set<number>();
      if (calls[0]?.method === "eth_call") {
        assert.equal(checkpoint(), start - 1);
        assert.equal(countRows("events"), 0);
        assert.equal(countRows("ticks"), 0);
        // Viem retries individual calls. Separate retry timers can produce separate HTTP batches.
        const time = performance.now();
        for (const { id, params } of calls) {
          const { data } = params[0] as { data: Hex };
          const history = attempts.get(data) ?? [];
          history.push({ url, time });
          attempts.set(data, history);
          if (
            outage ||
            (scenario === "transient failure" && history.length <= 2)
          )
            failed.add(id);
        }
        if (failed.size === calls.length) {
          if (url === primary) throw new TypeError("Temporary network failure");
          return new Response("Rate limited", { status: 429 });
        }
      } else {
        assert.equal(url, primary);
      }
      return Response.json(
        calls.map(({ id, method, params }) => {
          if (failed.has(id))
            return {
              jsonrpc: "2.0",
              id,
              error: { code: 429, message: "Rate limited" },
            };
          let result: unknown;
          switch (method) {
            case "eth_blockNumber":
              result = toHex(end + 2);
              break;
            case "eth_getLogs":
              result = entries;
              break;
            case "eth_getBlockByNumber": {
              const number = BigInt(params[0] as Hex);
              heights.push(number);
              result = {
                number: params[0],
                timestamp: toHex(number * 12n),
                hash: hash(Number(number)),
              };
              break;
            }
            case "eth_call": {
              assert.equal(params[1], toHex(end));
              assert.equal(typeof params[0], "object");
              const call = decodeFunctionData({
                abi: multicall3Abi,
                data: (params[0] as { data: Hex }).data,
              });
              assert.equal(call.functionName, "aggregate3");
              if (call.functionName !== "aggregate3")
                throw new Error("Unexpected call");
              groupSizes.push(call.args[0].length);
              result = encodeFunctionResult({
                abi: multicall3Abi,
                functionName: "aggregate3",
                result: call.args[0].map(() => ({
                  success: true,
                  returnData: tickData,
                })),
              });
              break;
            }
            default:
              throw new Error(`Unexpected RPC method ${method}`);
          }
          return { jsonrpc: "2.0", id, result };
        }),
      );
    },
  );
  const env = {
    ...environment(db),
    RPC_URLS: JSON.stringify({ base: [primary, secondary] }),
    NETWORK_CONFIG: JSON.stringify({
      [base.chainId]: { startBlock: start, confirmations: 2 },
    }),
  };
  await synchronize(env, 60_000);
  const expectedAttempts =
    scenario === "healthy"
      ? [primary]
      : scenario === "transient failure"
        ? [primary, secondary, primary]
        : [primary, secondary, primary, secondary];
  assert.equal(attempts.size, 3);
  for (const history of attempts.values()) {
    assert.deepEqual(
      history.map(({ url }) => url),
      expectedAttempts,
    );
    if (scenario !== "healthy")
      assert.ok(
        history[2]!.time - history[1]!.time >= 125,
        "Viem waits before repeating the fallback round",
      );
  }
  assert.deepEqual(batches.slice(0, 3), [
    ["eth_blockNumber"],
    ["eth_getLogs"],
    Array(3).fill("eth_getBlockByNumber"),
  ]);
  if (scenario === "healthy")
    assert.deepEqual(batches.slice(3), [Array(3).fill("eth_call")]);
  assert.deepEqual(heights, [BigInt(start), BigInt(start + 1), BigInt(end)]);

  if (outage) {
    assert.equal(checkpoint(), start - 1);
    assert.equal(countRows("events"), 0);
    assert.equal(countRows("ticks"), 0);
    outage = false;
    await synchronize(env, 240_000);
    assert.equal(attempts.size, 3);
    for (const history of attempts.values())
      assert.deepEqual(
        history.map(({ url }) => url),
        [...expectedAttempts, primary],
      );
  }
  assert.equal(checkpoint(), end);
  assert.equal(countRows("events"), 65);
  assert.deepEqual(
    groupSizes.sort((a, b) => a - b),
    [1, 32, 32],
  );
  const [count] = db.rows(
    "SELECT count(*) AS count, min(timestamp) AS timestamp FROM ticks",
  );
  assert.equal(count?.count, 65);
  assert.equal(count?.timestamp, end * 12);
}
