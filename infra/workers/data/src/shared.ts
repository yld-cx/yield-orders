import { isAddress, type Address } from "viem";

import type { RpcEnv } from "../../rpc.ts";

export interface Env extends RpcEnv {
  DB: D1Database;
  CDN: R2Bucket;
  IMAGES: ImagesBinding;
  CORS_ORIGINS?: string;
  NETWORK_CONFIG?: string;
  SYNC_CHUNK_SIZE?: string;
  SYNC_CHUNK_DELAY_MS?: string;
  EVENT_RETENTION_MONTHS?: string;
  CLEANUP_BATCH_SIZE?: string;
  TOKEN_UPSTREAM_PER_MINUTE?: string;
  IMAGE_PROCESSING_PER_MINUTE?: string;
  COINGECKO_API_KEY?: string;
  PINATA_GATEWAY_URL?: string;
  PINATA_GATEWAY_TOKEN?: string;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function address(value: string): Address {
  if (!isAddress(value, { strict: false }))
    throw new HttpError(400, "Invalid EVM address");
  return value.toLowerCase() as Address;
}

export function integer(
  value: string,
  name: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!/^(0|[1-9]\d*)$/.test(value))
    throw new HttpError(400, `Invalid ${name}`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new HttpError(400, `Invalid ${name}`);
  return n;
}

export function setting(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  return value === undefined
    ? fallback
    : integer(value, "configuration value", min, max);
}

// Atomic across Cloudflare locations. Each upstream operation has its own budget.
export async function takeMinutePermit(
  db: D1Database,
  key: string,
  cap: number,
  now: number,
): Promise<boolean> {
  const window = Math.floor(now / 60);
  const result = await db
    .prepare(
      `
    INSERT INTO state(key, meta, timestamp) VALUES (?, json_object('window', ?, 'count', 1), ?)
    ON CONFLICT(key) DO UPDATE SET
      meta = json_object('window', ?, 'count', CASE WHEN json_extract(meta, '$.window') = ? THEN json_extract(meta, '$.count') + 1 ELSE 1 END),
      timestamp = excluded.timestamp
    WHERE json_extract(meta, '$.window') != ? OR json_extract(meta, '$.count') < ?
    RETURNING key`,
    )
    .bind(key, window, now, window, window, window, cap)
    .first();
  return result !== null;
}

export function json(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => {
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v))
      return v.toLowerCase();
    return v;
  });
}

export function log(data: Record<string, unknown>): void {
  console.log(json(data));
}

// Never log RPC error messages: Viem errors can include full credential-bearing URLs.
export function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function validateParams(
  params: URLSearchParams,
  allowed: readonly string[],
): void {
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) {
      throw new HttpError(400, `Unknown or repeated parameter: ${key}`);
    }
  }
}
