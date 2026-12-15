// The wire format is shared with the Data and Resolver Workers.
export const tickSorts = [
  "priceX128",
  "availableSupply",
  "tickId",
  "timestamp",
] as const;
export const tickOrders = ["asc", "desc"] as const;
export const tickPageLimit = 100;
export const tickDefaults = {
  sort: "priceX128",
  order: "asc",
  limit: 50,
  page: 0,
} as const;

type Param = string | number | readonly (string | number)[] | undefined;
const addressFields = [
  "asset",
  "quote",
  "owner",
  "user",
  "taker",
  "referrer",
];

export function dataQuery(input: Record<string, Param>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      const values = [
        ...new Set(
          value.map((item) =>
            key === "addresses" ? String(item).toLowerCase() : String(item),
          ),
        ),
      ];
      if (key === "eventNames") values.sort();
      if (key === "chainIds") values.sort((a, b) => Number(a) - Number(b));
      params.set(key, values.join(","));
    } else {
      params.set(
        key,
        addressFields.includes(key)
          ? String(value).toLowerCase()
          : String(value),
      );
    }
  }
  params.sort();
  return params;
}

export interface IndexedTick {
  chainId: number;
  tickId: string;
  asset: `0x${string}`;
  quote: `0x${string}`;
  priceX128: string;
  availableSupply: string;
  active: true;
  timestamp: number;
  durationDays?: string;
  workingSupply?: string;
  pairId: string;
  direction: number;
  priceTick: number;
  availableX36?: string;
  exitWorkingX36?: string;
  regularPrincipalX36?: string;
  linkedPrincipalX36?: string;
  totalShares?: string;
  settleCursor?: string;
}

export interface TicksResponse {
  ticks: IndexedTick[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}
