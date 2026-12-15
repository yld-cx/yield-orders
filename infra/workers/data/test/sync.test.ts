import { linkedCounterpart } from "@yld-cx/sdk/ethereum";
import { encodeAbiParameters } from "viem";
import { test } from "node:test";
import assert from "node:assert/strict";
import manifest from "../../../../protocol/ethereum/deployments/config.json" with { type: "json" };
import { encodeEventTopics, type Hex } from "viem";
import {
  indexingNetwork,
  supportedNetworks,
  type SupportedNetwork,
} from "../src/networks.ts";
import { scheduledNetwork, synchronize } from "../src/sync.ts";
import { abi, type RpcLog } from "../src/events.ts";
import {
  eventKeyPrefix,
  A,
  B,
  TestDatabase,
  environment,
  fakeRpc,
  supplied,
  tickState,
} from "./helpers.ts";

function progress(db: TestDatabase) {
  return Object.fromEntries(
    db
      .rows(
        "SELECT key, json_extract(meta, '$.lastBlock') AS lastBlock FROM state WHERE key LIKE 'events:%'",
      )
      .map((r) => [String(r.key), r.lastBlock]),
  );
}

function deployedAt(n: SupportedNetwork): bigint {
  const block = manifest.chains[n.chainId].deploymentBlock;
  assert.ok(block != null);
  return BigInt(block);
}

test("every manifest network is configured, uses manifest address and permits an optional start block", () => {
  assert.deepEqual(
    new Set(supportedNetworks.map((n) => n.chainId)),
    new Set(Object.keys(manifest.chains).map(Number)),
  );
  const env = environment();
  for (const n of supportedNetworks) {
    const configured = indexingNetwork(env, n);
    assert.equal(configured.address, manifest.address.toLowerCase());
    assert.equal(configured.startBlock, 10n);
    assert.equal(configured.rpcUrls.length, 2);
    assert.ok(configured.rpcUrls.every((url) => url.startsWith("https://")));
    assert.equal(
      indexingNetwork({ ...env, NETWORK_CONFIG: "{}" }, n).startBlock,
      deployedAt(n),
    );
    assert.deepEqual(
      indexingNetwork(
        {
          ...env,
          RPC_URLS: JSON.stringify({
            [n.chainId]: ["https://custom.test/secret"],
          }),
        },
        n,
      ).rpcUrls,
      ["https://custom.test/secret"],
    );
  }
});

test("one invocation selects one chain in SDK network order", async () => {
  const db = new TestDatabase();
  const env = environment(db);
  const visited: number[] = [];
  for (const [index, network] of supportedNetworks.entries()) {
    await synchronize(env, index * 60_000 + 1000, {
      rpc: (n) => {
        visited.push(n.chainId);
        return fakeRpc(31n, [supplied(10, 0, 42n, n.chainId)]);
      },
    });
    assert.equal(visited.length, index + 1);
    assert.equal(visited[index], network.chainId);
    assert.equal(Object.keys(progress(db)).length, index + 1);
    assert.equal(progress(db)[`${eventKeyPrefix}${network.chainId}`], 29);
  }
  assert.equal(
    scheduledNetwork(supportedNetworks.length * 60_000),
    supportedNetworks[0],
  );
  assert.equal(
    db.rows("SELECT * FROM events").length,
    supportedNetworks.length,
  );
});

test("round-robin cadence follows the length of an expanded manifest", () => {
  const added = { ...supportedNetworks[0]!, chainId: 4663 as const };
  const networks = [...supportedNetworks, added];
  for (let minute = 0; minute < 2 * networks.length; minute++) {
    assert.equal(
      scheduledNetwork(minute * 60_000 + 59_999, networks),
      networks[minute % networks.length],
    );
  }
});

test("one network RPC failure does not block later cron slots or advance its checkpoint", async () => {
  const db = new TestDatabase();
  const env = environment(db);
  for (const minute of [0, 1, 2]) {
    await synchronize(env, minute * 60_000, {
      rpc: (n) =>
        n.name === "base"
          ? {
              ...fakeRpc(),
              logs: async () => {
                throw new Error("RPC timeout");
              },
            }
          : fakeRpc(),
    });
  }
  assert.deepEqual(progress(db), {
    [`${eventKeyPrefix}1`]: 29,
    [`${eventKeyPrefix}8453`]: 9,
    [`${eventKeyPrefix}4663`]: 29,
  });
});

test("invalid configuration on one chain does not disable configured chains", async () => {
  const db = new TestDatabase();
  const env = environment(db);
  const config = JSON.parse(env.NETWORK_CONFIG!);
  config["8453"].startBlock = "invalid";
  env.NETWORK_CONFIG = JSON.stringify(config);
  for (const minute of [0, 1, 2])
    await synchronize(env, minute * 60_000, { rpc: () => fakeRpc() });
  assert.deepEqual(progress(db), {
    [`${eventKeyPrefix}1`]: 29,
    [`${eventKeyPrefix}4663`]: 29,
  });
});

test(
  "the default range and delay apply between commits from a legacy checkpoint",
  { timeout: 1_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const db = new TestDatabase();
    const env = {
      ...environment(db),
      NETWORK_CONFIG: JSON.stringify({
        8453: { startBlock: 10, confirmations: 2, chunkSize: 1, rangeLimit: 1 },
      }),
    };
    db.sqlite
      .prepare(`INSERT INTO state VALUES ('${eventKeyPrefix}8453', ?, 0)`)
      .run(JSON.stringify({ startBlock: 10, lastBlock: 19, chunkSize: 1 }));
    const ranges: [bigint, bigint][] = [];
    let headReads = 0;
    const run = synchronize(env, 60_000, {
      rpc: () => ({
        ...fakeRpc(),
        head: async () => {
          headReads++;
          return 10_054n;
        },
        logs: async (from, to) => {
          ranges.push([from, to]);
          assert.equal(
            progress(db)[`${eventKeyPrefix}8453`],
            Number(from - 1n),
          );
          return [];
        },
        block: async () => assert.fail("Empty ranges have no timestamp reads"),
        ticks: async () => assert.fail("Empty ranges have no tick reads"),
      }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(ranges, [[20n, 5_019n]]);
    t.mock.timers.tick(999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(ranges.length, 1);
    t.mock.timers.tick(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(ranges.length, 2);
    t.mock.timers.tick(1_000);
    await run;
    assert.equal(headReads, 1);
    assert.deepEqual(ranges, [
      [20n, 5_019n],
      [5_020n, 10_019n],
      [10_020n, 10_052n],
    ]);
    assert.equal(progress(db)[`${eventKeyPrefix}8453`], 10_052);
    const saved = JSON.parse(
      String(db.rows("SELECT meta FROM state")[0]!.meta),
    );
    assert.equal(saved.startBlock, 10);
    assert.equal(saved.chunkSize, undefined);
  },
);

test(
  "a zero delay allows configured ranges to resume from the last commit after the deadline",
  { timeout: 1_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const db = new TestDatabase();
    const env = {
      ...environment(db),
      SYNC_CHUNK_SIZE: "1000",
      SYNC_CHUNK_DELAY_MS: "0",
    };
    let clock = 0;
    const ranges: [bigint, bigint][] = [];
    const run = (scheduledTime: number) =>
      synchronize(env, scheduledTime, {
        now: () => clock,
        rpc: () => ({
          ...fakeRpc(2_050n),
          logs: async (from, to) => {
            ranges.push([from, to]);
            if (ranges.length === 2) clock = supportedNetworks.length * 60_000;
            return [];
          },
        }),
      });
    await run(0);
    assert.deepEqual(progress(db), { [`${eventKeyPrefix}1`]: 1_009 });
    assert.deepEqual(ranges, [
      [10n, 1_009n],
      [1_010n, 2_009n],
    ]);

    await run(clock);
    assert.equal(progress(db)[`${eventKeyPrefix}1`], 2_048);
    assert.deepEqual(ranges.slice(2), [
      [1_010n, 2_009n],
      [2_010n, 2_048n],
    ]);
  },
);

test(
  "the worker resumes next turn when the configured delay will not fit",
  { timeout: 1_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const db = new TestDatabase();
    const env = {
      ...environment(db),
      SYNC_CHUNK_SIZE: "10",
      SYNC_CHUNK_DELAY_MS: "900000",
    };
    const ranges: [bigint, bigint][] = [];
    const run = (scheduledTime: number) =>
      synchronize(env, scheduledTime, {
        rpc: () => ({
          ...fakeRpc(31n),
          logs: async (from, to) => {
            ranges.push([from, to]);
            return [];
          },
        }),
      });

    await run(0);
    assert.deepEqual(ranges, [[10n, 19n]]);
    assert.deepEqual(progress(db), { [`${eventKeyPrefix}1`]: 19 });
    await run(supportedNetworks.length * 60_000);
    assert.deepEqual(ranges, [
      [10n, 19n],
      [20n, 29n],
    ]);
    assert.deepEqual(progress(db), { [`${eventKeyPrefix}1`]: 29 });
  },
);

test("invalid chunk settings fail before any database or RPC requests", async () => {
  for (const settings of [
    { SYNC_CHUNK_SIZE: "0" },
    { SYNC_CHUNK_SIZE: "9007199254740992" },
    { SYNC_CHUNK_DELAY_MS: "-1" },
    { SYNC_CHUNK_DELAY_MS: "1.5" },
  ]) {
    const db = new TestDatabase();
    let rpcCalls = 0;
    await synchronize({ ...environment(db), ...settings }, 0, {
      rpc: () => {
        rpcCalls++;
        return fakeRpc();
      },
    });
    assert.equal(db.requests, 0);
    assert.equal(rpcCalls, 0);
  }
});

test("other chains finish during a stalled Base lease, while another Base run yields", async () => {
  const db = new TestDatabase();
  const env = environment(db);
  let reject!: (reason: Error) => void;
  const baseHead = new Promise<bigint>((_, fail) => {
    reject = fail;
  });
  const visited: string[] = [];
  const run = (scheduledTime: number) =>
    synchronize(env, scheduledTime, {
      rpc: (n) => {
        visited.push(n.name);
        return n.name === "base"
          ? { ...fakeRpc(), head: () => baseHead }
          : fakeRpc();
      },
    });
  const stalled = run(60_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await run(120_000);
  await run(180_000);
  await run(240_000);
  assert.deepEqual(visited, ["base", "robinhood", "ethereum"]);
  assert.deepEqual(progress(db), {
    [`${eventKeyPrefix}1`]: 29,
    [`${eventKeyPrefix}4663`]: 29,
  });
  assert.equal(
    db.rows("SELECT key FROM state WHERE key LIKE 'sync:lease:%'")[0]?.key,
    "sync:lease:8453",
  );
  reject(new TypeError("Network unavailable"));
  await stalled;
  assert.equal(
    db.rows("SELECT key FROM state WHERE key LIKE 'sync:lease:%'").length,
    0,
  );
});

test("overlapping runs for the same chain preserve checkpoints and unique events", async () => {
  const db = new TestDatabase();
  const env = environment(db);
  const heads: number[] = [];
  const run = () =>
    synchronize(env, 0, {
      rpc: (n) => {
        heads.push(n.chainId);
        return fakeRpc(31n, [supplied(10, 0, 42n, n.chainId)]);
      },
    });
  await Promise.all([run(), run()]);
  assert.deepEqual(heads, [1]);
  assert.deepEqual(progress(db), { [`${eventKeyPrefix}1`]: 29 });
  assert.equal(db.rows("SELECT * FROM events").length, 1);
});

test("an abandoned lease expires by the next turn for its chain", async () => {
  const db = new TestDatabase();
  const env = environment(db);
  let clock = 0;
  let finishHead!: (head: bigint) => void;
  const head = new Promise<bigint>((resolve) => {
    finishHead = resolve;
  });
  const stalled = synchronize(env, 0, {
    now: () => clock,
    rpc: () => ({ ...fakeRpc(), head: () => head }),
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(progress(db), {});
  clock = supportedNetworks.length * 60_000;
  await synchronize(env, clock, { now: () => clock, rpc: () => fakeRpc() });
  assert.deepEqual(progress(db), { [`${eventKeyPrefix}1`]: 29 });
  finishHead(200n);
  await stalled;
  assert.deepEqual(progress(db), { [`${eventKeyPrefix}1`]: 29 });
  assert.equal(
    db.rows("SELECT key FROM state WHERE key LIKE 'sync:lease:%'").length,
    0,
  );
});

test("inconsistent block hashes and malformed event data never advance checkpoints", async () => {
  for (const invalid of [
    { ...supplied(), blockHash: `0x${"f".repeat(64)}` },
    { ...supplied(), data: "0x" },
  ] as RpcLog[]) {
    const db = new TestDatabase(),
      env = environment(db);
    await synchronize(env, 0, {
      rpc: (n) => fakeRpc(31n, [{ ...invalid, address: n.address }]),
    });
    assert.deepEqual(progress(db), { [`${eventKeyPrefix}1`]: 9 });
    assert.equal(db.rows("SELECT * FROM events").length, 0);
  }
});

test("a dense 1,000-block range indexes all events and reuses the end block for ticks", async () => {
  const db = new TestDatabase();
  const env = environment(db);
  const blockReads: bigint[] = [];
  const tickReads: [bigint[], bigint][] = [];
  const ranges: [bigint, bigint][] = [];
  await synchronize(env, 60_000, {
    rpc: () => ({
      ...fakeRpc(1_011n),
      logs: async (from, to) => {
        ranges.push([from, to]);
        return Array.from({ length: 4_000 }, (_, i) =>
          supplied(10 + Math.floor(i / 4), i),
        );
      },
      block: async (block) => {
        blockReads.push(block);
        return fakeRpc().block(block);
      },
      ticks: async (ids, block) => {
        tickReads.push([ids, block]);
        return ids.map(() => tickState());
      },
    }),
  });
  assert.deepEqual(ranges, [[10n, 1_009n]]);
  assert.deepEqual(
    blockReads,
    Array.from({ length: 1_000 }, (_, i) => BigInt(10 + i)),
  );
  assert.deepEqual(tickReads, [[[123n], 1_009n]]);
  assert.deepEqual(progress(db), { [`${eventKeyPrefix}8453`]: 1_009 });
  assert.equal(db.rows("SELECT count(*) AS n FROM events")[0]!.n, 4_000);
  assert.equal(db.requests, 5); // Lease acquisition, checkpoint read and initialization, chunk batch, lease release.
});

test("Linked events refresh both directional ticks at the checkpoint block", async () => {
  const db = new TestDatabase();
  const linked = supplied(10, 0, 1n, 8453, 123n, true);
  const primary = tickState(30n);
  const opposite = linkedCounterpart(primary.pairId, 0, primary.priceTick);
  const requested: { ids: bigint[]; block: bigint }[] = [];
  await synchronize(environment(db), 60_000, {
    rpc: () => ({
      ...fakeRpc(31n, [linked]),
      ticks: async (ids, block) => {
        requested.push({ ids, block });
        return ids.map((id) =>
          id === 123n
            ? primary
            : {
                ...tickState(15n),
                direction: opposite.direction,
                priceTick: opposite.priceTick,
              },
        );
      },
    }),
  });
  assert.deepEqual(requested, [
    { ids: [123n], block: 29n },
    { ids: [opposite.id], block: 29n },
  ]);
  assert.equal(db.rows("SELECT id FROM ticks").length, 2);
});

test("logs without affected ticks keep their timestamps and skip Multicall", async () => {
  const db = new TestDatabase();
  const reads: bigint[] = [];
  const entry = {
    ...supplied(),
    data: encodeAbiParameters(
      [{ type: "uint16" }, { type: "uint64" }],
      [100, 7n],
    ),
    topics: encodeEventTopics({
      abi,
      eventName: "PairCreated",
      args: { pairId: 1n, token0: A, token1: B },
    }) as Hex[],
  };
  await synchronize(environment(db), 60_000, {
    rpc: () => ({
      ...fakeRpc(31n, [entry, { ...entry, logIndex: 1 }]),
      ticks: async () => assert.fail("No ticks affected"),
      block: async (block) => {
        reads.push(block);
        return fakeRpc().block(block);
      },
    }),
  });
  assert.deepEqual(reads, [10n]);
  assert.deepEqual(progress(db), { [`${eventKeyPrefix}8453`]: 29 });
  assert.deepEqual(
    db
      .rows("SELECT event_name, timestamp FROM events")
      .map((row) => [row.event_name, row.timestamp]),
    [
      ["PairCreated", 120],
      ["PairCreated", 120],
    ],
  );
});

test("first runs pin each deployment block and wait for confirmations", async () => {
  const db = new TestDatabase();
  const env = { ...environment(db), NETWORK_CONFIG: "{}" };
  const expected = Object.fromEntries(
    supportedNetworks.map((n) => [
      `${eventKeyPrefix}${n.chainId}`,
      Number(deployedAt(n) - 1n),
    ]),
  );
  for (let index = 0; index < supportedNetworks.length; index++)
    await synchronize(env, index * 60_000, {
      rpc: (n) => ({
        ...fakeRpc(deployedAt(n) + BigInt(n.confirmations) - 1n),
        logs: async () => assert.fail("Unconfirmed deployment block"),
      }),
    });
  assert.deepEqual(progress(db), expected);
  const ranges: bigint[] = [];
  for (let index = 0; index < supportedNetworks.length; index++)
    await synchronize(env, (supportedNetworks.length + index) * 60_000, {
      rpc: (n) => ({
        ...fakeRpc(deployedAt(n) + BigInt(n.confirmations) + 10n),
        logs: async (from) => {
          ranges.push(from);
          return [];
        },
      }),
    });
  assert.deepEqual(ranges, supportedNetworks.map(deployedAt));
  assert.deepEqual(
    progress(db),
    Object.fromEntries(
      supportedNetworks.map((n) => [
        `${eventKeyPrefix}${n.chainId}`,
        Number(deployedAt(n) + 10n),
      ]),
    ),
  );
});

test("concurrent first runs share the pinned deployment block", async () => {
  const db = new TestDatabase();
  const env = { ...environment(db), NETWORK_CONFIG: "{}" };
  await Promise.all(
    [100n, 110n].map((head) =>
      synchronize(env, 0, { rpc: () => fakeRpc(head) }),
    ),
  );
  const [saved] = db.rows(
    `SELECT meta FROM state WHERE key LIKE '${eventKeyPrefix}%'`,
  );
  assert.ok(saved);
  assert.equal(
    JSON.parse(String(saved.meta)).startBlock,
    Number(deployedAt(supportedNetworks[0]!)),
  );
});

test("failed initial head retrieval does not persist a guessed start block", async () => {
  const db = new TestDatabase(),
    env = { ...environment(db), NETWORK_CONFIG: "{}" };
  await synchronize(env, 0, {
    rpc: () => ({
      ...fakeRpc(),
      head: async () => {
        throw new Error("Unavailable");
      },
    }),
  });
  assert.deepEqual(progress(db), {});
});

test("changed ticks are deduplicated at the confirmed end block and upserted without rescanning", async () => {
  const db = new TestDatabase();
  const env = environment(db);
  const id = (1n << 256n) - 1n;
  const supply = 1n << 250n;
  const reads: [bigint[], bigint][] = [];
  const ranges: [bigint, bigint][] = [];
  const run = (head: bigint, availableSupply: bigint, entries: RpcLog[]) =>
    synchronize(env, 60_000, {
      rpc: (n) => {
        if (n.chainId !== 8453) return fakeRpc(head);
        const rpc = fakeRpc(head, entries);
        return {
          ...rpc,
          logs: async (from, to) => {
            ranges.push([from, to]);
            return rpc.logs(from, to);
          },
          ticks: async (ids, block) => {
            reads.push([ids, block]);
            return ids.map(() => tickState(availableSupply));
          },
        };
      },
    });
  await run(21n, supply, [
    supplied(10, 0, 1n, 8453, id),
    supplied(10, 0, 1n, 8453, id),
    supplied(11, 1, 1n, 8453, id),
  ]);
  assert.deepEqual(reads, [[[id], 19n]]);
  assert.equal(db.rows("SELECT count(*) AS n FROM events")[0]!.n, 2);
  const [row] = db.rows("SELECT * FROM ticks");
  assert.equal(row!.id, `8453:${id}`);
  assert.equal(row!.chain_id, 8453);
  assert.equal(row!.timestamp, 19 * 12);
  assert.deepEqual(
    JSON.parse(String(row!.meta)),
    JSON.parse(
      JSON.stringify(
        { ...tickState(supply), tickId: id, active: true },
        (_, value) => (typeof value === "bigint" ? value.toString() : value),
      ),
    ),
  );
  await run(24n, 0n, [
    supplied(18, 2, 1n, 8453, id),
    supplied(20, 3, 1n, 8453, id),
  ]);
  assert.deepEqual(ranges, [
    [10n, 19n],
    [20n, 22n],
  ]);
  assert.deepEqual(reads, [
    [[id], 19n],
    [[id], 22n],
  ]);
  const [updated] = db.rows("SELECT * FROM ticks");
  assert.equal(updated!.timestamp, 22 * 12);
  assert.equal(JSON.parse(String(updated!.meta)).availableSupply, "0");
  assert.equal(JSON.parse(String(updated!.meta)).active, false);
});

test("failed tick batches and failed D1 commits both preserve all data and retry the same blocks", async () => {
  const db = new TestDatabase();
  const env = {
    ...environment(db),
    SYNC_CHUNK_SIZE: "1000",
    SYNC_CHUNK_DELAY_MS: "0",
  };
  const ids = Array.from({ length: 65 }, (_, i) => BigInt(i + 1));
  const entries = ids.map((id, i) => supplied(1_010, i, 1n, 8453, id));
  let failRead = true;
  const reads: number[] = [];
  const run = () =>
    synchronize(env, 60_000, {
      rpc: (n) => ({
        ...fakeRpc(1_021n, n.chainId === 8453 ? entries : []),
        ticks: async (ids, block) => {
          assert.equal(block, 1_019n);
          reads.push(ids.length);
          if (failRead && ids[0] === 33n) throw new Error("multicall reverted");
          return ids.map(() => tickState());
        },
      }),
    });
  for (const failure of ["read", "write"]) {
    failRead = failure === "read";
    db.failBatchAt = failRead ? undefined : 2;
    await run();
    assert.equal(progress(db)[`${eventKeyPrefix}8453`], 1_009);
    assert.equal(db.rows("SELECT * FROM events").length, 0);
    assert.equal(db.rows("SELECT * FROM ticks").length, 0);
  }
  db.failBatchAt = undefined;
  await run();
  assert.deepEqual(reads, [32, 32, 1, 32, 32, 1, 32, 32, 1]);
  assert.equal(progress(db)[`${eventKeyPrefix}8453`], 1_019);
  assert.equal(db.rows("SELECT * FROM events").length, 65);
  assert.equal(db.rows("SELECT * FROM ticks").length, 65);
});
