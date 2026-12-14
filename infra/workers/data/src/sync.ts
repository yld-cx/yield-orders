import { linkedCounterpart } from "@yld-cx/sdk/ethereum";
import {
  PROTOCOL_VERSION,
  type Direction,
  type TickState as ProtocolTick,
} from "@yld-cx/sdk";
import { rpcErrorDetails } from "../../rpc.ts";
import {
  abi,
  affectedTick,
  affectsLinkedCounterpart,
  decodeLog,
  isTickLog,
  type EventRow,
  type RpcLog,
} from "./events.ts";
import {
  indexingNetwork,
  rpcClientFor,
  supportedNetworks,
  type Network,
  type SupportedNetwork,
} from "./networks.ts";
import { errorKind, integer, json, log, setting, type Env } from "./shared.ts";
import { cleanupEvents, retentionCutoff } from "./retention.ts";

const CRON_INTERVAL_MS = 60_000;
const CRON_LIMIT_MS = 15 * CRON_INTERVAL_MS;
const FREE_SUBREQUESTS = 50;
const RPC_BATCH_SIZE = 32;
const TICK_BATCH_SIZE = 32;
const MAX_D1_VALUE_BYTES = 2_000_000;

export interface Rpc {
  head(): Promise<bigint>;
  logs(from: bigint, to: bigint): Promise<RpcLog[]>;
  ticks(ids: bigint[], blockNumber: bigint): Promise<TickState[]>;
  block(number: bigint): Promise<{ timestamp: bigint; hash: string | null }>;
}

type TickState = Pick<ProtocolTick, "availableSupply"> &
  Partial<Pick<ProtocolTick, "pairId" | "direction" | "priceTick">>;

interface TickRow {
  id: string;
  chain_id: number;
  meta: string;
  timestamp: number;
}

export function rpcFor(
  n: Network,
  options: {
    signal?: AbortSignal;
    beforeRequest?: () => void;
  } = {},
): Rpc {
  const client = rpcClientFor(n, {
    ...options,
    noRetryMethods: ["eth_getLogs"],
  });
  return {
    head: () => client.getBlockNumber({ cacheTime: 0 }),
    logs: (fromBlock, toBlock) =>
      client.getLogs({ address: n.address, fromBlock, toBlock }),
    block: async (number) => {
      const { timestamp, hash } = await client.getBlock({
        blockNumber: number,
      });
      return { timestamp, hash };
    },
    ticks: async (ids, blockNumber) =>
      (await client.multicall({
        blockNumber,
        allowFailure: false,
        batchSize: 0,
        contracts: ids.map((id) => ({
          address: n.address,
          abi,
          functionName: "getTick" as const,
          args: [id] as const,
        })),
      })) as TickState[],
  };
}

function checkpointKey(chainId: number) {
  return `events:v${PROTOCOL_VERSION}:${chainId}`;
}

function checkpointQuery(db: D1Database, chainId: number) {
  return db
    .prepare("SELECT meta FROM state WHERE key = ?")
    .bind(checkpointKey(chainId));
}

export async function checkpoint(
  db: D1Database,
  n: Network,
  now: number,
  head?: bigint,
): Promise<string> {
  const start = n.startBlock ?? head;
  if (start === undefined)
    throw new Error("A first-run chain head is required without startBlock");
  const initial = json({
    lastBlock: Number(start - 1n),
    startBlock: Number(start),
    revision: crypto.randomUUID(),
  });
  const [inserted, selected] = await db.batch<{ meta: string }>([
    db
      .prepare(
        "INSERT OR IGNORE INTO state(key, meta, timestamp) VALUES (?, ?, ?)",
      )
      .bind(checkpointKey(n.chainId), initial, now),
    checkpointQuery(db, n.chainId),
  ]);
  const row = selected?.results[0];
  if (!inserted?.success || !selected?.success || !row)
    throw new Error("Missing checkpoint");
  return row.meta;
}

export function lastBlock(meta: string): bigint {
  return BigInt((JSON.parse(meta) as { lastBlock: number }).lastBlock);
}

// Keep each bound JSON value within D1's size limit, even for a dense range.
function* rowBatches(rows: (EventRow | TickRow)[]): Generator<string> {
  const encoder = new TextEncoder();
  let batch: string[] = [];
  let bytes = 2; // JSON array brackets.
  for (const row of rows) {
    const value = JSON.stringify(row);
    const size = encoder.encode(value).byteLength;
    if (batch.length && bytes + 1 + size > MAX_D1_VALUE_BYTES) {
      yield `[${batch.join(",")}]`;
      batch = [];
      bytes = 2;
    }
    bytes += size + Number(batch.length > 0);
    batch.push(value);
  }
  if (batch.length) yield `[${batch.join(",")}]`;
}

// All statements execute in one D1 transaction. Each mutation is conditional
// on the same revision. A superseded invocation becomes an entirely harmless no-op.
export async function persistChunk(
  db: D1Database,
  chainId: number,
  expected: string,
  to: bigint,
  events: EventRow[],
  now: number,
  cutoff = 0,
  ticks: TickRow[] = [],
): Promise<string | null> {
  if (to <= lastBlock(expected))
    throw new Error("Invalid checkpoint advancement");
  const saved = JSON.parse(expected);
  delete saved.chunkSize;
  const next = json({
    ...saved,
    lastBlock: Number(to),
    revision: crypto.randomUUID(),
  });
  const key = checkpointKey(chainId);
  const guard = "EXISTS (SELECT 1 FROM state WHERE key = ? AND meta = ?)";
  const statements: D1PreparedStatement[] = [];
  for (const rows of rowBatches(events))
    statements.push(
      db
        .prepare(
          `INSERT INTO events(id, chain_id, block_number, event_name, meta, timestamp)
          SELECT json_extract(value, '$.id'), json_extract(value, '$.chain_id'),
            json_extract(value, '$.block_number'), json_extract(value, '$.event_name'),
            json_extract(value, '$.meta'), json_extract(value, '$.timestamp')
          FROM json_each(?) WHERE json_extract(value, '$.timestamp') >= ? AND ${guard}
          ON CONFLICT(id) DO UPDATE SET chain_id = excluded.chain_id,
            block_number = excluded.block_number, event_name = excluded.event_name,
            meta = excluded.meta, timestamp = excluded.timestamp`,
        )
        .bind(rows, cutoff, key, expected),
    );
  for (const rows of rowBatches(ticks))
    statements.push(
      db
        .prepare(
          `INSERT INTO ticks(id, chain_id, meta, timestamp)
          SELECT json_extract(value, '$.id'), json_extract(value, '$.chain_id'),
            json_extract(value, '$.meta'), json_extract(value, '$.timestamp')
          FROM json_each(?) WHERE ${guard}
          ON CONFLICT(id) DO UPDATE SET meta = excluded.meta, timestamp = excluded.timestamp`,
        )
        .bind(rows, key, expected),
    );
  statements.push(
    db
      .prepare(
        "UPDATE state SET meta = ?, timestamp = ? WHERE key = ? AND meta = ?",
      )
      .bind(next, now, key, expected),
  );

  const results = await db.batch(statements);
  if (
    results.length !== statements.length ||
    results.some((result) => !result.success)
  )
    throw new Error("Chunk write failed");
  return results.at(-1)?.meta.changes === 1 ? next : null;
}

export interface SyncDependencies {
  now?: () => number;
  rpc?: (n: Network) => Rpc;
}

// Bound HTTP batch sizes and drain fallback attempts before starting the next batch.
async function readAll<T, R>(
  items: T[],
  read: (item: T) => Promise<R>,
): Promise<R[]> {
  const values: R[] = [];
  for (let i = 0; i < items.length; i += RPC_BATCH_SIZE) {
    const results = await Promise.allSettled(
      items.slice(i, i + RPC_BATCH_SIZE).map(read),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      values.push(result.value);
    }
  }
  return values;
}

export function scheduledNetwork(
  scheduledTime: number,
  networks: readonly SupportedNetwork[] = supportedNetworks,
): SupportedNetwork {
  return networks[
    Math.floor(scheduledTime / CRON_INTERVAL_MS) % networks.length
  ]!;
}

export async function synchronize(
  env: Env,
  scheduledTime = Date.now(),
  dependencies: SyncDependencies = {},
): Promise<void> {
  const now = dependencies.now ?? Date.now;
  const started = now();
  const base = scheduledNetwork(scheduledTime);
  const network = { network: base.name, chainId: base.chainId };
  const leaseKey = `sync:lease:${base.chainId}`;
  const lease = json(crypto.randomUUID());
  const leaseUntil =
    started +
    Math.min(CRON_INTERVAL_MS * supportedNetworks.length, CRON_LIMIT_MS);
  // Leave time for D1 to finish and release the lease before this chain's next turn.
  const deadline = leaseUntil - 5_000;
  const signal = AbortSignal.timeout(Math.max(1, deadline - now()));
  const withinWindow = () => !signal.aborted && now() < deadline;

  let ownsLease = false;
  let retention: { cutoff: number; batchSize: number } | undefined;
  let phase = "configuration";
  let method: string | undefined;
  let range: { fromBlock: bigint; toBlock: bigint } | undefined;
  let initial: bigint | undefined;
  let current: bigint | undefined;
  let target: bigint | undefined;
  let chunks = 0;
  let indexedEvents = 0;
  let synchronizedTicks = 0;
  let rpcRequests = 0;
  let requestLimitReached = false;
  let status = "failed";
  const timestamp = () => Math.floor(now() / 1000);

  try {
    const chunkSize = BigInt(
      setting(env.SYNC_CHUNK_SIZE, 5000, 1, Number.MAX_SAFE_INTEGER),
    );
    const chunkDelayMs = setting(
      env.SYNC_CHUNK_DELAY_MS,
      1000,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    const retentionMonths = setting(env.EVENT_RETENTION_MONTHS, 2, 0, 24);
    const cleanupBatchSize = setting(env.CLEANUP_BATCH_SIZE, 1000, 1, 1000);
    if (retentionMonths > 0) {
      retention = {
        cutoff: retentionCutoff(Math.floor(started / 1000), retentionMonths),
        batchSize: cleanupBatchSize,
      };
    }
    const cutoff = retention?.cutoff;

    // Keep one request for lease release and, when enabled, one for retention.
    let remaining = FREE_SUBREQUESTS - (cutoff === undefined ? 1 : 2);
    phase = "lease";
    remaining--;
    const acquired = await env.DB.prepare(
      `INSERT INTO state(key, meta, timestamp) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET meta = excluded.meta, timestamp = excluded.timestamp
       WHERE state.timestamp <= ?`,
    )
      .bind(leaseKey, lease, leaseUntil, started)
      .run();
    if (!acquired.success) throw new Error("Unable to acquire sync lease");
    if (!acquired.meta.changes) {
      status = "overlap";
      return;
    }
    ownsLease = true;

    phase = "configuration";
    const n = indexingNetwork(env, base);
    const rpc =
      dependencies.rpc?.(n) ??
      rpcFor(n, {
        signal,
        beforeRequest: () => {
          // Leave one request available for the chunk's atomic D1 batch.
          if (remaining <= 1 || !withinWindow()) {
            requestLimitReached = remaining <= 1;
            throw new DOMException(
              "Synchronization budget exhausted",
              "AbortError",
            );
          }
          remaining--;
          rpcRequests++;
        },
      });

    phase = "checkpoint";
    remaining--;
    let meta = (
      await checkpointQuery(env.DB, n.chainId).first<{ meta: string }>()
    )?.meta;
    if (meta !== undefined) initial = current = lastBlock(meta);

    phase = "head";
    method = "eth_blockNumber";
    const head = await rpc.head();
    integer(head.toString(), "RPC head");
    target = head - BigInt(n.confirmations);

    phase = "checkpoint";
    method = undefined;
    if (!withinWindow()) {
      status = "budget";
      return;
    }
    // A chain without a configured start uses its first observed head.
    if (meta === undefined) {
      remaining--;
      meta = await checkpoint(env.DB, n, timestamp(), head);
      initial = current = lastBlock(meta);
    }
    const saved = JSON.parse(meta) as {
      lastBlock: number;
      startBlock?: number;
    };
    const start = saved.startBlock ?? Number(n.startBlock ?? 0n);
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(saved.lastBlock) ||
      saved.lastBlock < start - 1 ||
      (n.startBlock !== undefined &&
        saved.lastBlock < Number(n.startBlock - 1n))
    )
      throw new Error("Invalid checkpoint/startBlock");
    let block = BigInt(saved.lastBlock);
    if (target < BigInt(start)) {
      status = "waiting_for_confirmations";
      return;
    }
    if (block > target) {
      status = "waiting_for_safe_head";
      return;
    }

    status = "budget";
    while (block < target && remaining > 1 && withinWindow()) {
      if (chunks > 0 && chunkDelayMs > 0) {
        if (chunkDelayMs >= deadline - now()) break;
        await new Promise<void>((resolve) => setTimeout(resolve, chunkDelayMs));
        if (!withinWindow()) break;
      }
      const from = block + 1n;
      const end = block + chunkSize;
      const to = end < target ? end : target;
      range = { fromBlock: from, toBlock: to };
      phase = "logs";
      method = "eth_getLogs";
      const entries = await rpc.logs(from, to);
      if (!withinWindow()) break;

      const blockNumbers = new Set<bigint>();
      for (const { blockNumber } of entries) {
        if (blockNumber === null || blockNumber < from || blockNumber > to)
          throw new Error("Unexpected RPC log block");
        blockNumbers.add(blockNumber);
      }
      if (entries.some(isTickLog)) blockNumbers.add(to);
      phase = "block_timestamps";
      method = "eth_getBlockByNumber";
      const blocks = new Map(
        await readAll(
          [...blockNumbers],
          async (number) => [number, await rpc.block(number)] as const,
        ),
      );
      if (!withinWindow()) break;
      phase = "decode";
      method = undefined;
      const rows = new Map<string, EventRow>();
      const affected = new Set<bigint>();
      const linked = new Set<bigint>();
      for (const entry of entries) {
        const block = blocks.get(entry.blockNumber!)!;
        if (
          entry.removed ||
          entry.address.toLowerCase() !== n.address ||
          entry.blockHash !== block.hash
        )
          throw new Error("Inconsistent RPC log/block");
        const event = decodeLog(n.chainId, entry, block.timestamp);
        if (!event) continue;
        const tickId = affectedTick(event);
        if (tickId !== undefined) {
          affected.add(tickId);
          if (affectsLinkedCounterpart(event)) linked.add(tickId);
        }
        if (cutoff === undefined || event.timestamp >= cutoff)
          rows.set(event.id, event);
      }

      const ticks: TickRow[] = [];
      if (affected.size) {
        if (!withinWindow()) break;
        phase = "ticks";
        method = "eth_call";
        const at = integer(
          blocks.get(to)!.timestamp.toString(),
          "block timestamp",
        );
        const readTicks = async (ids: bigint[]) => {
          const batches: bigint[][] = [];
          for (let i = 0; i < ids.length; i += TICK_BATCH_SIZE)
            batches.push(ids.slice(i, i + TICK_BATCH_SIZE));
          const states = await readAll(batches, async (batch) => {
            const result = await rpc.ticks(batch, to);
            if (result.length !== batch.length)
              throw new Error("Incomplete tick reads");
            return result;
          });
          return states
            .flat()
            .map((state, index) => ({ tickId: ids[index]!, state }));
        };
        const primary = await readTicks([...affected]);
        const counterparts = new Set<bigint>();
        for (const { tickId, state } of primary) {
          if (!linked.has(tickId)) continue;
          if (
            state.pairId === undefined ||
            state.direction === undefined ||
            state.priceTick === undefined
          )
            throw new Error("Missing Linked tick identity");
          const counterpart = linkedCounterpart(
            state.pairId,
            state.direction as Direction,
            state.priceTick,
          );
          if (!affected.has(counterpart.id)) counterparts.add(counterpart.id);
        }
        for (const { tickId, state } of [
          ...primary,
          ...(await readTicks([...counterparts])),
        ]) {
          if (typeof state.availableSupply !== "bigint")
            throw new Error("Invalid tick state");
          ticks.push({
            id: `${n.chainId}:${tickId}`,
            chain_id: n.chainId,
            meta: json({
              ...state,
              tickId,
              active: state.availableSupply > 0n,
            }),
            timestamp: at,
          });
        }
      }

      if (!withinWindow()) break;
      phase = "database";
      method = undefined;
      remaining--;
      const next = await persistChunk(
        env.DB,
        n.chainId,
        meta,
        to,
        [...rows.values()],
        timestamp(),
        cutoff,
        ticks,
      );
      if (!next) {
        status = "superseded";
        break;
      }
      meta = next;
      current = block = to;
      chunks++;
      indexedEvents += rows.size;
      synchronizedTicks += ticks.length;
    }
    if (block === target) status = "complete";
  } catch (error) {
    status =
      method && (requestLimitReached || !withinWindow()) ? "budget" : "failed";
    log({
      type: "sync_error",
      ...network,
      ...range,
      phase,
      method,
      ...(method ? rpcErrorDetails(error) : { name: errorKind(error) }),
    });
  } finally {
    if (ownsLease) {
      if (retention && withinWindow()) {
        const { cutoff, batchSize } = retention;
        try {
          const deletedEvents = await cleanupEvents(
            env.DB,
            base.chainId,
            cutoff,
            batchSize,
          );
          log({
            type: "events_cleanup",
            ...network,
            cutoff,
            deletedEvents,
            status: deletedEvents < batchSize ? "complete" : "partial",
          });
        } catch (error) {
          log({
            type: "events_cleanup_error",
            ...network,
            cutoff,
            error: errorKind(error),
          });
        }
      }
      try {
        const released = await env.DB.prepare(
          "DELETE FROM state WHERE key = ? AND meta = ?",
        )
          .bind(leaseKey, lease)
          .run();
        if (!released.success) throw new Error("Unable to release sync lease");
      } catch (error) {
        status = "failed";
        log({
          type: "sync_error",
          ...network,
          phase: "lease_release",
          name: errorKind(error),
        });
      }
    }
    log({
      type: "sync_result",
      ...network,
      startingCheckpoint: initial ?? null,
      checkpoint: current ?? null,
      safeBlock: target ?? null,
      processedBlocks: current === undefined ? 0n : current - initial!,
      lagBlocks:
        current === undefined || target === undefined
          ? null
          : target > current
            ? target - current
            : 0n,
      chunks,
      indexedEvents,
      synchronizedTicks,
      rpcRequests,
      elapsedMs: now() - started,
      status,
    });
  }
}
