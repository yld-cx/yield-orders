import { isAddress } from "viem";
import { z } from "zod";
import { networkChainIds } from "@yld-cx/sdk/ethereum";

const chainId = z.literal(networkChainIds);
const address = z
  .string()
  .refine((value) => isAddress(value, { strict: false }));
const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/);
const integer = z.number().int().nonnegative();
export const tokensInput = z.strictObject({
  chainId,
  addresses: z.array(address).min(1).max(30),
});
export const eventsInput = z.strictObject({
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
  supplier: address.optional(),
  user: address.optional(),
  taker: address.optional(),
  referrer: address.optional(),
});

export async function dataRequest(
  binding: Fetcher | undefined,
  path: "/tokens" | "/events",
  input: z.infer<typeof tokensInput> | z.infer<typeof eventsInput>,
) {
  if (!binding) throw new Error("Data Worker service binding is unavailable");
  const url = new URL(path, "https://data");
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      // Token metadata preserves request order, while event name order is a filter.
      const values = [
        ...new Set(
          value.map((item) =>
            key === "addresses" ? item.toLowerCase() : item,
          ),
        ),
      ];
      url.searchParams.set(
        key,
        (key === "eventNames" ? values.sort() : values).join(","),
      );
    } else {
      url.searchParams.set(
        key,
        ["supplier", "user", "taker", "referrer"].includes(key)
          ? String(value).toLowerCase()
          : String(value),
      );
    }
  }
  url.searchParams.sort();
  const response = await binding.fetch(new Request(url));
  const body = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? "Data Worker request failed");
  return body;
}
