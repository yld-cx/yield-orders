import { PROTOCOL_DATA_PATH } from "@yld-cx/sdk/endpoints";
import { getTokens } from "./tokens.ts";
import { getTokenImage } from "./token-images.ts";
import { getEvents } from "./events.ts";
import { canonicalTicks, getTicks, tickQuery } from "./ticks.ts";
import { synchronize } from "./sync.ts";
import {
  errorKind,
  HttpError,
  log,
  validateParams,
  type Env,
} from "./shared.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      vary: "Origin",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    const origin = request.headers.get("origin");
    const allowed = (env.CORS_ORIGINS ?? "https://yld.cx")
      .split(",")
      .map((v) => v.trim());
    if (origin && allowed.includes(origin)) {
      headers.set("access-control-allow-origin", origin);
      headers.set("access-control-allow-methods", "GET, OPTIONS");
      headers.set("access-control-allow-headers", "Content-Type");
      headers.set("access-control-max-age", "86400");
    }
    const response = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers });
    if (origin && !allowed.includes(origin))
      return response({ error: "Origin not allowed" }, 403);
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers });
    if (request.method !== "GET") {
      headers.set("allow", "GET, OPTIONS");
      return response({ error: "Method not allowed" }, 405);
    }
    let imageRequest = false;
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/image/")) {
        imageRequest = true;
        validateParams(url.searchParams, []);
        return await getTokenImage(url.pathname.slice("/image/".length), env);
      }
      if (url.pathname === "/tokens") {
        const result = await getTokens(url.searchParams, env);
        // Preserve usable stale data and represent unavailable entries explicitly.
        if (result.upstream === "rate_limited")
          headers.set("retry-after", "60");
        const tokenResponse = response(
          result,
          result.upstream === "rate_limited" &&
            !result.tokens.some((t) => t.status === "available")
            ? 429
            : 200,
        );
        if (
          (result.upstream === "cache" || result.upstream === "ok") &&
          result.tokens.every((t) => t.status === "available" && !t.stale)
        ) {
          tokenResponse.headers.set(
            "cache-control",
            "public, max-age=3600, s-maxage=3600, stale-while-revalidate=601200",
          );
        }
        return tokenResponse;
      }
      if (url.pathname === `${PROTOCOL_DATA_PATH}/events`) {
        const events = await getEvents(url.searchParams, env);
        headers.set("cache-control", "public, max-age=300, s-maxage=300");
        return response(events);
      }
      if (url.pathname === `${PROTOCOL_DATA_PATH}/ticks`) {
        const query = tickQuery(url.searchParams);
        const canonical = canonicalTicks(query);
        if (url.search !== `?${canonical}`) {
          headers.set("location", `${PROTOCOL_DATA_PATH}/ticks?${canonical}`);
          return new Response(null, { status: 308, headers });
        }
        const ticks = await getTicks(query, env);
        headers.set("cache-control", "public, max-age=300, s-maxage=300");
        return response(ticks);
      }
      return response({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof HttpError)
        return response({ error: error.message }, error.status);
      if (!imageRequest) log({ type: "http_error", error: errorKind(error) });
      return response({ error: "Data service unavailable" }, 503);
    }
  },
  async scheduled(controller, env): Promise<void> {
    await synchronize(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
