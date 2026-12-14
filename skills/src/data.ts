import { PROTOCOL_DATA_PATH } from "@yld-cx/sdk/endpoints";
import { networkChainIds } from "@yld-cx/sdk/ethereum";
import { boundedJson } from "@yld-cx/sdk/uniswap";
import { isAddress, type Address } from "viem";
import { z } from "zod";
import {
  dataQuery,
  tickDefaults,
  tickOrders,
  tickPageLimit,
  tickSorts,
  type TicksResponse,
} from "./data-query.ts";

export type { IndexedTick, TicksResponse } from "./data-query.ts";

const chainId = z.literal(networkChainIds);
const address = z
  .string()
  .refine((value): value is Address => isAddress(value, { strict: false }));
const uint = z
  .string()
  .refine(
    (value) => /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 1n << 256n,
    "Expected a uint256 decimal string",
  );
const integer = z.number().int().nonnegative();

export const dataInputs = {
  tokens: z.strictObject({
    chainId,
    addresses: z.array(address).min(1).max(30),
  }),
  events: z.strictObject({
    chainId,
    eventNames: z
      .array(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/))
      .min(1)
      .max(32)
      .optional(),
    from: integer.optional(),
    to: integer.optional(),
    fromBlock: integer.optional(),
    toBlock: integer.optional(),
    limit: integer.min(1).max(100).optional(),
    cursor: z.string().min(1).max(4096).optional(),
    tickId: uint.optional(),
    positionId: uint.optional(),
    pairId: uint.optional(),
    owner: address.optional(),
    user: address.optional(),
    taker: address.optional(),
    referrer: address.optional(),
  }),
  ticks: z.strictObject({
    chainIds: z
      .array(chainId)
      .min(1)
      .max(networkChainIds.length)
      .default([...networkChainIds])
      .describe("Supported chain IDs. Defaults to all supported networks."),
    asset: address.optional().describe("Filter by the supplied token address."),
    quote: address.optional().describe("Filter by the Quote token address."),
    sort: z.enum(tickSorts).default(tickDefaults.sort),
    order: z.enum(tickOrders).default(tickDefaults.order),
    groupBy: z
      .literal("market")
      .optional()
      .describe("Rotate among directional markets at each rank."),
    limit: integer.min(1).max(tickPageLimit).default(tickDefaults.limit),
    page: integer
      .default(tickDefaults.page)
      .describe("Zero-based page. Wraps modulo the number of pages."),
  }),
};

export interface TokensResponse {
  tokens: {
    id: string;
    chainId: number;
    address: Address;
    status: "available" | "unknown" | "unavailable";
    name?: string;
    symbol?: string;
    imageUrl?: string;
    coingeckoCoinId?: string;
    source: "geckoterminal";
    fetchedAt: number;
    retryAfter?: number;
    stale: boolean;
    geckoTerminal?: Record<string, unknown>;
  }[];
  upstream:
    "cache" | "ok" | "rate_limited" | "unavailable" | "unsupported_network";
}

export interface EventsResponse {
  events: {
    id: string;
    chain_id: number;
    block_number: number;
    event_name: string;
    meta: Record<string, unknown>;
    timestamp: number;
  }[];
  nextCursor: string | null;
}

export interface DataOptions {
  dataOrigin?: string;
  dataFetch?: (request: Request) => Promise<Response>;
}

type DataInputs = typeof dataInputs;

export function dataOperations({
  dataOrigin = "https://md.yld.cx",
  dataFetch = fetch,
}: DataOptions) {
  async function request(
    name: keyof DataInputs,
    input: Record<
      string,
      string | number | readonly (string | number)[] | undefined
    >,
  ) {
    const url = new URL(`${name === "tokens" ? "" : PROTOCOL_DATA_PATH}/${name}`, dataOrigin);
    url.search = dataQuery(input).toString();
    const response = await dataFetch(
      new Request(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      }),
    );
    if (response.status >= 300 && response.status < 400)
      throw new Error("Unexpected Data Worker redirect");
    const body = await boundedJson(response, 256 * 1024);
    if (!response.ok) {
      const error = (body as { error?: unknown } | null)?.error;
      throw new Error(
        typeof error === "string" ? error : "Data Worker request failed",
      );
    }
    return body;
  }
  return {
    tokens: async (input: z.input<DataInputs["tokens"]>) =>
      (await request(
        "tokens",
        dataInputs.tokens.parse(input),
      )) as TokensResponse,
    events: async (input: z.input<DataInputs["events"]>) =>
      (await request(
        "events",
        dataInputs.events.parse(input),
      )) as EventsResponse,
    ticks: async (input: z.input<DataInputs["ticks"]> = {}) =>
      (await request("ticks", dataInputs.ticks.parse(input))) as TicksResponse,
  };
}
