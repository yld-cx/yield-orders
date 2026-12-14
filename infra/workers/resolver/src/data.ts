import { PROTOCOL_DATA_PATH } from "@yld-cx/sdk/endpoints";
import { boundedJson } from "@yld-cx/sdk/uniswap";
import { dataQuery } from "../../../../skills/src/data-query.ts";
import type { Env } from "./shared.ts";
import type { Subrequests } from "./subrequests.ts";

export async function readData(
  env: Env,
  subrequests: Subrequests,
  path: "/ticks" | "/tokens",
  input: Parameters<typeof dataQuery>[0],
  deadline: AbortSignal,
) {
  if (!env.DATA || !env.DATA_ORIGIN)
    throw new Error("Data Worker binding unavailable");
  const url = new URL(
    path === "/ticks" ? `${PROTOCOL_DATA_PATH}${path}` : path,
    env.DATA_ORIGIN,
  );
  url.search = dataQuery(input).toString();
  deadline.throwIfAborted();
  subrequests.charge();
  const response = await env.DATA.fetch(
    new Request(url, {
      redirect: "manual",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(3_000)]),
    }),
  );
  if (!response.ok) throw new Error("Data Worker request failed");
  return boundedJson(response, 256 * 1024);
}
