import {
  dataQuery,
  tickDefaults,
  tickOrders,
  tickPageLimit,
  tickSorts,
  type IndexedTick,
  type TicksResponse,
} from "@yld-cx/skills/data-query";
import { networkFor, supportedNetworks } from "./networks.ts";
import {
  address,
  HttpError,
  integer,
  validateParams,
  type Env,
} from "./shared.ts";

export function tickQuery(params: URLSearchParams) {
  validateParams(params, [
    "chainIds",
    "asset",
    "quote",
    "sort",
    "order",
    "groupBy",
    "limit",
    "page",
  ]);
  const ids = params.get("chainIds")?.split(",");
  if (ids && ids.length > supportedNetworks.length)
    throw new HttpError(400, "Too many chain IDs");
  const chainIds = [
    ...new Set(
      ids
        ? ids.map((chainId) => networkFor(chainId).chainId)
        : supportedNetworks.map(({ chainId }) => chainId),
    ),
  ];
  const asset = params.has("asset") ? address(params.get("asset")!) : undefined;
  const quote = params.has("quote") ? address(params.get("quote")!) : undefined;
  const sort = tickSorts.find(
    (value) => value === (params.get("sort") ?? tickDefaults.sort),
  );
  const order = tickOrders.find(
    (value) => value === (params.get("order") ?? tickDefaults.order),
  );
  const groupBy = params.get("groupBy") ?? undefined;
  if (!sort || !order || (groupBy !== undefined && groupBy !== "market"))
    throw new HttpError(400, "Invalid tick sort, order or grouping");
  const limit = integer(
    params.get("limit") ?? String(tickDefaults.limit),
    "limit",
    1,
    tickPageLimit,
  );
  const page = integer(params.get("page") ?? String(tickDefaults.page), "page");
  return { chainIds, asset, quote, sort, order, groupBy, limit, page };
}

type TickQuery = ReturnType<typeof tickQuery>;
export const canonicalTicks = (query: TickQuery) => dataQuery(query).toString();

export async function getTicks(
  query: TickQuery,
  env: Env,
): Promise<TicksResponse> {
  const { chainIds, asset, quote, sort, order, groupBy, limit, page } = query;
  const fields = {
    priceX128: "json_extract(meta, '$.priceX128')",
    availableSupply: "json_extract(meta, '$.availableSupply')",
    tickId: "json_extract(meta, '$.tickId')",
    timestamp: "timestamp",
  };
  const field = fields[sort];
  const sortBy = (column: string) =>
    sort === "timestamp"
      ? `${column} ${order}`
      : `length(${column}) ${order}, ${column} ${order}`;
  const assetColumn = "lower(json_extract(meta, '$.asset'))";
  const quoteColumn = "lower(json_extract(meta, '$.quote'))";
  const filters = [
    `chain_id IN (${chainIds.map(() => "?").join(", ")})`,
    "json_extract(meta, '$.active') = 1",
    "json_extract(meta, '$.availableSupply') <> '0'",
  ];
  const bindings: (number | string)[] = [...chainIds];
  if (asset) {
    filters.push(`${assetColumn} = ?`);
    bindings.push(asset);
  }
  if (quote) {
    filters.push(`${quoteColumn} = ?`);
    bindings.push(quote);
  }
  const grouped = groupBy === "market";
  const { results } = await env.DB.prepare(
    `WITH filtered AS (
      SELECT id, chain_id, ${field} AS sort_value,
        ${assetColumn} AS asset, ${quoteColumn} AS quote
        ${
          grouped
            ? `, ROW_NUMBER() OVER (
          PARTITION BY chain_id, json_extract(meta, '$.pairId'), json_extract(meta, '$.direction')
          ORDER BY ${sortBy(field)}, id
        ) AS market_rank`
            : ""
        }
      FROM ticks
      WHERE ${filters.join(" AND ")}
    ), ranked AS (
      SELECT id,
        ROW_NUMBER() OVER (
          ORDER BY ${grouped ? "market_rank, chain_id, asset, quote" : sortBy("sort_value")}, id
        ) - 1 AS position,
        COUNT(*) OVER () AS total
      FROM filtered
    )
    SELECT ticks.chain_id, ticks.meta, ticks.timestamp, page.total
    FROM (
      SELECT id, position, total FROM ranked
      WHERE position / CAST(? AS INTEGER) =
        CAST(? AS INTEGER) % ((total + CAST(? AS INTEGER) - 1) / CAST(? AS INTEGER))
      ORDER BY position LIMIT ?
    ) AS page
    JOIN ticks ON ticks.id = page.id
    ORDER BY page.position`,
  )
    .bind(...bindings, limit, page, limit, limit, limit)
    .all<{
      chain_id: number;
      meta: string;
      timestamp: number;
      total: number;
    }>();
  const total = results[0]?.total ?? 0;
  const totalPages = Math.ceil(total / limit);
  return {
    ticks: results.map(({ chain_id, meta, timestamp }) => ({
      ...(JSON.parse(meta) as IndexedTick),
      chainId: chain_id,
      timestamp,
    })),
    page: totalPages ? page % totalPages : 0,
    limit,
    total,
    totalPages,
  };
}
