import assert from "node:assert/strict";
import { PROTOCOL_VERSION } from "@yld-cx/sdk";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  multicall3Abi,
  type Hex,
} from "viem";
import { abi, type EventRow, type RpcLog } from "../src/events.ts";
import { supportedNetworks } from "../src/networks.ts";
import type { Env } from "../src/shared.ts";
import type { Rpc } from "../src/sync.ts";

export const eventKeyPrefix = `events:v${PROTOCOL_VERSION}:`;

export class TestDatabase {
  sqlite = new DatabaseSync(":memory:");
  failBatchAt: number | undefined;
  queries = 0;
  requests = 0;
  constructor() {
    for (const file of ["0001_init.sql", "0002_ticks.sql"])
      this.sqlite.exec(
        readFileSync(
          new NodeURL(`../migrations/${file}`, import.meta.url),
          "utf8",
        ),
      );
  }
  prepare(sql: string) {
    return new Statement(this, sql, []);
  }
  async batch(statements: Statement[]) {
    this.requests++;
    this.sqlite.exec("BEGIN");
    try {
      const result = statements.map((stmt, i) => {
        if (i === this.failBatchAt)
          throw new Error("Injected database failure");
        return stmt.execute();
      });
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  get db() {
    return this as unknown as D1Database;
  }
  rows(sql: string) {
    return this.sqlite.prepare(sql).all();
  }
}

class Statement {
  database: TestDatabase;
  sql: string;
  bindings: SQLInputValue[];
  constructor(database: TestDatabase, sql: string, bindings: SQLInputValue[]) {
    this.database = database;
    this.sql = sql;
    this.bindings = bindings;
  }
  bind(...values: SQLInputValue[]) {
    return new Statement(this.database, this.sql, values);
  }
  execute() {
    assert.ok(this.bindings.length <= 100, "D1 parameter limit");
    assert.ok(this.sql.length <= 100000, "D1 SQL length limit");
    for (const binding of this.bindings) {
      if (typeof binding === "string")
        assert.ok(
          Buffer.byteLength(binding) <= 2_000_000,
          "D1 string size limit",
        );
    }
    this.database.queries++;
    const results = this.database.sqlite
      .prepare(this.sql)
      .all(...this.bindings);
    const changes = this.database.sqlite.prepare("SELECT changes() AS n").get()!
      .n;
    return { results, success: true, meta: { changes } };
  }
  async all() {
    this.database.requests++;
    return this.execute();
  }
  async run() {
    this.database.requests++;
    return this.execute();
  }
  async first() {
    this.database.requests++;
    return this.execute().results[0] ?? null;
  }
}

export const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
export const C = "0xcccccccccccccccccccccccccccccccccccccccc";
export const hash = (n: number) =>
  `0x${n.toString(16).padStart(64, "0")}` as Hex;
export function supplied(
  block = 10,
  index = 0,
  amount = 10n,
  chainId = 8453,
  tickId = 123n,
  linked = false,
): RpcLog {
  return {
    address: supportedNetworks.find((n) => n.chainId === chainId)!.address,
    topics: encodeEventTopics({
      abi,
      eventName: "Supplied",
      args: { tickId, owner: A },
    }) as Hex[],
    data: encodeAbiParameters(
      [
        { type: "bool" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "address" },
      ],
      [linked, amount, amount * 10n ** 36n, B],
    ),
    blockNumber: BigInt(block),
    blockHash: hash(block),
    transactionHash: hash(index + 500),
    transactionIndex: 0,
    logIndex: index,
    removed: false,
  };
}
export function row(
  id: number,
  event_name = "Supplied",
  timestamp = 100,
  meta = {},
): EventRow {
  return {
    id: `8453:${hash(id)}:0`,
    chain_id: 8453,
    block_number: id,
    timestamp,
    event_name,
    meta: JSON.stringify({ tickId: "123", owner: A, referrer: B, ...meta }),
  };
}
export function insertRow(db: TestDatabase, row: EventRow) {
  db.sqlite
    .prepare(
      "INSERT INTO events(id,chain_id,block_number,event_name,meta,timestamp) VALUES(?,?,?,?,?,?)",
    )
    .run(
      row.id,
      row.chain_id,
      row.block_number,
      row.event_name,
      row.meta,
      row.timestamp,
    );
}
export function environment(db = new TestDatabase()): Env {
  const unexpectedImageOperation = () => {
    throw new Error("Unexpected image binding operation");
  };
  // These fixtures use synthetic 1970 block times; retention is exercised separately.
  return {
    DB: db.db,
    CDN: {
      head: unexpectedImageOperation,
      put: unexpectedImageOperation,
    } as unknown as R2Bucket,
    IMAGES: { input: unexpectedImageOperation } as unknown as ImagesBinding,
    EVENT_RETENTION_MONTHS: "0",
    RPC_URLS: JSON.stringify(
      Object.fromEntries(
        supportedNetworks.map(({ name }) => [
          name,
          ["https://primary.rpc.test", "https://secondary.rpc.test"],
        ]),
      ),
    ),
    NETWORK_CONFIG: JSON.stringify(
      Object.fromEntries(
        supportedNetworks.map((n) => [
          n.chainId,
          { startBlock: 10, confirmations: 2 },
        ]),
      ),
    ),
  };
}
export function tickState(availableSupply = 10n ** 18n) {
  return {
    asset: A as typeof A,
    quote: B as typeof B,
    durationDays: 7n,
    priceX128: 2n << 128n,
    availableSupply,
    workingSupply: 30n,
    pairId: 81n,
    direction: 0,
    priceTick: 0,
    availableX36: availableSupply * 10n ** 36n,
    exitWorkingX36: 10n ** 37n,
    regularPrincipalX36: (availableSupply + 20n) * 10n ** 36n,
    linkedPrincipalX36: 0n,
    totalShares: 0n,
    settleCursor: 40n,
  };
}
export function fakeRpc(head = 31n, entries: RpcLog[] = []): Rpc {
  return {
    head: async () => head,
    ticks: async (ids) => ids.map(() => tickState()),
    logs: async (from, to) =>
      entries.filter((e) => e.blockNumber! >= from && e.blockNumber! <= to),
    block: async (block) => ({
      timestamp: block * 12n,
      hash: hash(Number(block)),
    }),
  };
}
export function gecko(addresses = [A], extra: Record<string, unknown> = {}) {
  return {
    data: addresses.map((address) => ({
      id: `base_${address}`,
      type: "token",
      attributes: {
        address,
        name: "Example",
        symbol: "EX",
        image_url: "https://example.com/token.png",
        decimals: 18,
        coingecko_coin_id: "example",
        price_usd: "1.234567890123456789",
        total_supply: "1000000000000000000000.0",
        normalized_total_supply: "1000",
        fdv_usd: "1234.56",
        volume_usd: { h24: "123" },
        ...extra,
      },
      relationships: {
        top_pools: { data: [{ id: "base_pool", type: "pool" }] },
      },
    })),
  };
}
export function fetchJson(value: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(value), {
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

export function tokenRpcResponse(
  init: RequestInit | undefined,
  results: (
    calls: readonly { target: string; allowFailure: boolean; callData: Hex }[],
  ) => readonly (string | undefined)[] | Response = (calls) =>
    calls.map(() => undefined),
) {
  const { id, method, params } = JSON.parse(String(init?.body));
  assert.equal(method, "eth_call");
  assert.equal(
    params[0].to.toLowerCase(),
    "0xca11bde05977b3631167028862be2a173976ca11",
  );
  const decoded = decodeFunctionData({
    abi: multicall3Abi,
    data: params[0].data as Hex,
  });
  assert.equal(decoded.functionName, "aggregate3");
  if (decoded.functionName !== "aggregate3")
    throw new Error("Expected aggregate3");
  const values = results(decoded.args[0]);
  if (values instanceof Response) return values;
  assert.equal(values.length, decoded.args[0].length);
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: encodeFunctionResult({
      abi: multicall3Abi,
      functionName: "aggregate3",
      result: values.map((uri) => ({
        success: uri !== undefined,
        returnData:
          uri === undefined
            ? "0x"
            : encodeAbiParameters([{ type: "string" }], [uri]),
      })),
    }),
  });
}
