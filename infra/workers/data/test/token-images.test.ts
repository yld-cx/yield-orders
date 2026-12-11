import assert from "node:assert/strict";
import { test } from "node:test";
import { toFunctionSelector } from "viem";
import { ipfsGatewayUrl } from "@yld-cx/sdk/token-image";
import worker from "../src/index.ts";
import { getTokens } from "../src/tokens.ts";
import {
  A,
  B,
  C,
  environment,
  gecko,
  TestDatabase,
  tokenRpcResponse,
} from "./helpers.ts";

const CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3fud2h3zzgktwvyz2npajnorq";
const GECKO = "https://coin-images.coingecko.com/token.png";
const IPFS = `https://gateway.pinata.cloud/ipfs/${CID}`;
const DEDICATED_ORIGIN = "https://yld.pinata.example";
const DEDICATED_IPFS = `${DEDICATED_ORIGIN}/ipfs/${CID}`;
const HTTPS_METADATA = "https://token-metadata.example/token.json?version=1";
const HTTPS_IMAGE = `${DEDICATED_IPFS}/image.png?signature=private-value`;
const GATEWAY_TOKEN = "test-gateway-secret";
const TOKEN_HEADER = "x-pinata-gateway-token";
const RPC = "https://primary.rpc.test/";
const requestImage = (id = `8453:${A}`) =>
  new Request(`https://md.yld.cx/image/${id}`);
const key = `8453:${A}.png`;
const redirectUrl = `https://cdn.yld.cx/${key}`;
const png = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWP4f53hPwgzwBgAZ7QLVeblol4AAAAASUVORK5CYII=",
    "base64",
  ),
);
const raw = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const pngResponse = () =>
  new Response(png, { headers: { "content-type": "image/png" } });
const original = () =>
  new Response(raw, { headers: { "content-type": "image/jpeg" } });
const metadata = () => Response.json({ image: `ipfs://${CID}/image.png` });
const metadataRpc = (init?: RequestInit) =>
  tokenRpcResponse(init, () => [`ipfs://${CID}/token.json`, undefined]);

function fixture(output = async () => pngResponse()) {
  const db = new TestDatabase();
  const objects = new Map<string, Uint8Array>();
  const heads: string[] = [];
  const puts: string[] = [];
  const inputs: Uint8Array[] = [];
  const bucket = {
    async head(key: string) {
      heads.push(key);
      return objects.has(key) ? { key } : null;
    },
    async put(key: string, value: Uint8Array, options: R2PutOptions) {
      puts.push(key);
      assert.equal((options.onlyIf as Headers).get("if-none-match"), "*");
      assert.deepEqual(options.httpMetadata, {
        contentType: "image/png",
        cacheControl: "public, max-age=86400",
      });
      assert.equal(options.storageClass, "Standard");
      if (objects.has(key)) return null;
      objects.set(key, value);
      return { key };
    },
  };
  const env = {
    ...environment(db),
    RPC_URLS: JSON.stringify({ base: [RPC] }),
    CDN: bucket as unknown as R2Bucket,
    IMAGES: {
      input(stream: ReadableStream<Uint8Array>) {
        return {
          transform(options: ImageTransform) {
            assert.deepEqual(options, {
              width: 140,
              height: 140,
              fit: "scale-down",
            });
            return {
              async output(options: ImageOutputOptions) {
                assert.deepEqual(options, { format: "image/png", anim: false });
                inputs.push(
                  new Uint8Array(await new Response(stream).arrayBuffer()),
                );
                const response = await output();
                return { response: () => response };
              },
            };
          },
        };
      },
    } as unknown as ImagesBinding,
  };
  const seed = (imageUrl: string | null) =>
    getTokens(
      new URLSearchParams({ chainId: "8453", addresses: A }),
      env,
      async () => Response.json(gecko([A], { image_url: imageUrl })),
      100,
    );
  return { db, env, objects, bucket, heads, puts, inputs, seed };
}

function assertRedirect(response: Response) {
  assert.equal(response.status, 301);
  assert.equal(response.headers.get("location"), redirectUrl);
  assert.equal(response.headers.get("cache-control"), "public, max-age=86400");
}

test("an existing normalized R2 key redirects with a single HEAD and skips D1, fetch and transformation", async (t) => {
  const { db, env, objects, heads, puts, inputs } = fixture();
  objects.set(key, png);
  const external = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected fetch");
  });
  assertRedirect(
    await worker.fetch(requestImage(`8453:0x${A.slice(2).toUpperCase()}`), env),
  );
  assert.deepEqual(heads, [key]);
  assert.equal(db.requests, 0);
  assert.equal(external.mock.callCount(), 0);
  assert.deepEqual(puts, []);
  assert.deepEqual(inputs, []);
});

test("rejects invalid IDs and unexpected query parameters before calling bindings or sending requests", async (t) => {
  const { db, env, heads } = fixture();
  const external = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected fetch");
  });
  for (const id of [
    "",
    "8453",
    `8453:${A}:extra`,
    `999:${A}`,
    `08453:${A}`,
    "8453:0x01",
    `8453:${A}?url=x`,
  ])
    assert.equal((await worker.fetch(requestImage(id), env)).status, 400);
  assert.deepEqual(heads, []);
  assert.equal(db.requests, 0);
  assert.equal(external.mock.callCount(), 0);
});

test("an R2 miss uses the preserved Gecko source and stores only transformed PNG before redirecting", async (t) => {
  const { env, heads, puts, objects, inputs, seed } = fixture();
  env.PINATA_GATEWAY_URL = DEDICATED_ORIGIN;
  env.PINATA_GATEWAY_TOKEN = GATEWAY_TOKEN;
  const metadata = await seed(GECKO);
  assert.equal(
    metadata.tokens[0]?.imageUrl,
    `https://md.yld.cx/image/8453:${A}`,
  );
  const fetcher = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      assert.equal(url, GECKO);
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get(TOKEN_HEADER), null);
      assert.ok(init?.signal);
      return original();
    },
  );
  assertRedirect(await worker.fetch(requestImage(), env));
  assert.deepEqual(heads, [key]);
  assert.deepEqual(puts, [key]);
  assert.deepEqual(inputs, [raw]);
  assert.deepEqual(objects.get(key), png);
  assert.equal(fetcher.mock.callCount(), 1);
});

test("onchain discovery uses one RPC for both methods, prefers tokenURI and uses the same deadline for image and metadata downloads", async (t) => {
  const { env } = fixture();
  const signals = new Set<AbortSignal | null | undefined>();
  const urls: string[] = [];
  const timeout = t.mock.method(AbortSignal, "timeout");
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      urls.push(url);
      signals.add(init?.signal);
      if (url === RPC)
        return tokenRpcResponse(init, (calls) => {
          assert.deepEqual(
            calls.map((call) => [
              call.target.toLowerCase(),
              call.allowFailure,
              call.callData,
            ]),
            [
              [A, true, toFunctionSelector("tokenURI()")],
              [A, true, toFunctionSelector("contractURI()")],
            ],
          );
          return [`ipfs://${CID}/token.json`, `ipfs://${CID}/contract.json`];
        });
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get(TOKEN_HEADER), null);
      if (url === `${IPFS}/token.json`)
        return Response.json({ image: `ipfs://${CID}/image.png` });
      assert.equal(url, `${IPFS}/image.png`);
      return new Response(raw, {
        headers: { "content-type": "application/octet-stream" },
      });
    },
  );
  assertRedirect(await worker.fetch(requestImage(), env));
  assert.deepEqual(urls, [RPC, `${IPFS}/token.json`, `${IPFS}/image.png`]);
  assert.equal(signals.size, 1);
  assert.ok([...signals][0]);
  assert.deepEqual(
    timeout.mock.calls.map((call) => call.arguments),
    [[5_000]],
  );
});

test("the dedicated gateway serves metadata and images with or without a token", async (t) => {
  for (const token of [undefined, GATEWAY_TOKEN]) {
    await t.test(token ? "with token" : "without token", async (t) => {
      const { env } = fixture();
      env.PINATA_GATEWAY_URL = `${DEDICATED_ORIGIN}/`;
      env.PINATA_GATEWAY_TOKEN = token;
      const fetcher = t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          if (url === RPC) {
            assert.equal(headers.get(TOKEN_HEADER), null);
            return metadataRpc(init);
          }
          assert.equal(init?.redirect, "error");
          assert.equal(headers.get(TOKEN_HEADER), token ?? null);
          if (url === `${DEDICATED_IPFS}/token.json`) {
            assert.equal(headers.get("accept"), "application/json");
            return metadata();
          }
          assert.equal(url, `${DEDICATED_IPFS}/image.png`);
          return original();
        },
      );
      assertRedirect(await worker.fetch(requestImage(), env));
      assert.deepEqual(
        fetcher.mock.calls.map((call) => call.arguments[0]),
        [RPC, `${DEDICATED_IPFS}/token.json`, `${DEDICATED_IPFS}/image.png`],
      );
    });
  }
});

test("dedicated gateway failures use public fallback with stage and status logging", async (t) => {
  const { env } = fixture();
  env.PINATA_GATEWAY_URL = DEDICATED_ORIGIN;
  env.PINATA_GATEWAY_TOKEN = GATEWAY_TOKEN;
  const logs = t.mock.method(console, "log", () => {});
  const fetcher = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      if (url === RPC) return metadataRpc(init);
      assert.equal(init?.redirect, "error");
      const token = new Headers(init?.headers).get(TOKEN_HEADER);
      if (url.startsWith(DEDICATED_IPFS)) {
        assert.equal(token, GATEWAY_TOKEN);
        if (url.endsWith("/token.json"))
          return new Response(null, { status: 429 });
        return Response.redirect(
          `https://untrusted.example/?secret=${GATEWAY_TOKEN}`,
        );
      }
      assert.equal(token, null);
      return url === `${IPFS}/token.json` ? metadata() : original();
    },
  );
  assertRedirect(await worker.fetch(requestImage(), env));
  assert.deepEqual(
    fetcher.mock.calls.map((call) => call.arguments[0]),
    [
      RPC,
      `${DEDICATED_IPFS}/token.json`,
      `${IPFS}/token.json`,
      `${DEDICATED_IPFS}/image.png`,
      `${IPFS}/image.png`,
    ],
  );
  const entries = logs.mock.calls.map((call) => String(call.arguments[0]));
  assert.doesNotMatch(
    entries.join("\n"),
    /test-gateway-secret|pinata\.example|untrusted\.example/,
  );
  assert.deepEqual(
    entries.map((line) => {
      const { type, stage, status, gateway } = JSON.parse(line);
      return { type, stage, status, gateway };
    }),
    [
      {
        type: "token_image_error",
        stage: "ipfs_metadata",
        status: 429,
        gateway: "dedicated",
      },
      {
        type: "token_image_error",
        stage: "image_download",
        status: 302,
        gateway: "dedicated",
      },
    ],
  );
});

test("a token alone or an invalid dedicated origin only uses the public gateway", async (t) => {
  const logs = t.mock.method(console, "log", () => {});
  const fetcher = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      assert.equal(new Headers(init?.headers).get(TOKEN_HEADER), null);
      if (url === RPC) return metadataRpc(init);
      if (url === `${IPFS}/token.json`) return metadata();
      assert.equal(url, `${IPFS}/image.png`);
      return original();
    },
  );
  for (const url of [
    undefined,
    "http://yld.pinata.example",
    "https://account:password@yld.pinata.example",
    "https://md.yld.cx./",
    `${DEDICATED_ORIGIN}/ipfs/..`,
    `${DEDICATED_ORIGIN}?secret=private-value`,
    `${DEDICATED_ORIGIN}#`,
    "https://gateway.pinata.cloud./",
    "not a URL",
  ]) {
    const { env } = fixture();
    env.PINATA_GATEWAY_URL = url;
    env.PINATA_GATEWAY_TOKEN = GATEWAY_TOKEN;
    fetcher.mock.resetCalls();
    logs.mock.resetCalls();
    assertRedirect(await worker.fetch(requestImage(), env));
    assert.deepEqual(
      fetcher.mock.calls.map((call) => call.arguments[0]),
      [RPC, `${IPFS}/token.json`, `${IPFS}/image.png`],
    );
    assert.equal(logs.mock.callCount(), url === undefined ? 0 : 1);
    if (url !== undefined) {
      const line = String(logs.mock.calls[0]?.arguments[0]);
      assert.equal(JSON.parse(line).message, "Invalid IPFS gateway origin");
      assert.doesNotMatch(
        line,
        /password|private-value|pinata\.(?:example|cloud)/,
      );
    }
  }
});

test("a stalled dedicated response body times out within the shared fetch deadline", async (t) => {
  const { env } = fixture();
  env.PINATA_GATEWAY_URL = DEDICATED_ORIGIN;
  const logs = t.mock.method(console, "log", () => {});
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const shared = new AbortController();
  const dedicated = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms === 5_000) return shared.signal;
    if (ms === 500) return dedicated.signal;
    assert.equal(ms, 250);
    return new AbortController().signal;
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      if (url === RPC) {
        assert.equal(init?.signal, shared.signal);
        now = 4_000;
        return metadataRpc(init);
      }
      if (url === `${DEDICATED_IPFS}/token.json`) {
        const signal = init?.signal;
        assert.ok(signal && signal !== shared.signal);
        return new Response(
          new ReadableStream({
            start(stream) {
              signal.addEventListener(
                "abort",
                () => stream.error(signal.reason),
                { once: true },
              );
            },
            pull() {
              now = 4_500;
              dedicated.abort(
                new DOMException(`Timed out at ${url}`, "TimeoutError"),
              );
            },
          }),
        );
      }
      if (url === `${IPFS}/token.json`) {
        assert.equal(init?.signal, shared.signal);
        assert.equal(shared.signal.aborted, false);
        return metadata();
      }
      assert.equal(url, `${DEDICATED_IPFS}/image.png`);
      return original();
    },
  );
  assertRedirect(await worker.fetch(requestImage(), env));
  assert.deepEqual(
    timeout.mock.calls.map((call) => call.arguments[0]),
    [5_000, 500, 250],
  );
  const line = String(logs.mock.calls[0]?.arguments[0]);
  assert.equal(logs.mock.callCount(), 1);
  const { stage, error, status } = JSON.parse(line);
  assert.deepEqual(
    { stage, error, status },
    { stage: "ipfs_metadata", error: "TimeoutError", status: 200 },
  );
  assert.doesNotMatch(line, /pinata\.example/);
});

test("IPFS misses are cacheable only when every attempted gateway confirms absence", async (t) => {
  for (const path of ["token.json", "image.png"]) {
    for (const [dedicated, publicStatus, expected] of [
      [404, 410, 404],
      [404, 200, 301],
      [404, 503, 503],
      [502, 404, 503],
    ] as const) {
      await t.test(`${path}: ${dedicated} then ${publicStatus}`, async (t) => {
        const { env, puts } = fixture();
        env.PINATA_GATEWAY_URL = DEDICATED_ORIGIN;
        t.mock.method(console, "log", () => {});
        t.mock.method(
          globalThis,
          "fetch",
          async (url: string, init?: RequestInit) => {
            if (url === RPC) return metadataRpc(init);
            if (url === `${DEDICATED_IPFS}/${path}`)
              return new Response(null, { status: dedicated });
            if (url === `${IPFS}/${path}` && publicStatus !== 200)
              return new Response(null, { status: publicStatus });
            return url.endsWith("/token.json") ? metadata() : original();
          },
        );
        const response = await worker.fetch(requestImage(), env);
        if (expected === 301) assertRedirect(response);
        else {
          assert.equal(response.status, expected);
          assert.equal(
            response.headers.get("cache-control"),
            expected === 404 ? "public, max-age=300" : "no-store",
          );
          assert.deepEqual(puts, []);
        }
      });
    }
  }
});

test("unapproved Gecko and HTTP onchain URLs are skipped before trying contractURI", async (t) => {
  const { env, seed } = fixture();
  await seed("https://unsafe.example/logo.png");
  const fetcher = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      if (url === RPC)
        return tokenRpcResponse(init, () => [
          "http://metadata.example/token.json",
          `ipfs://${CID}/contract.json`,
        ]);
      if (url === `${IPFS}/contract.json`)
        return Response.json({ image: `ipfs://${CID}/image.png` });
      assert.equal(url, `${IPFS}/image.png`);
      return original();
    },
  );
  assertRedirect(await worker.fetch(requestImage(), env));
  assert.deepEqual(
    fetcher.mock.calls.map((call) => call.arguments[0]),
    [RPC, `${IPFS}/contract.json`, `${IPFS}/image.png`],
  );
});

test("metadata without a usable image falls back to contractURI", async (t) => {
  const { env } = fixture();
  const fetcher = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      if (url === RPC)
        return tokenRpcResponse(init, () => [
          `ipfs://${CID}/token.json`,
          `ipfs://${CID}/contract.json`,
        ]);
      if (url === `${IPFS}/token.json`)
        return Response.json({ image: "http://images.example/logo.png" });
      if (url === `${IPFS}/contract.json`)
        return Response.json({ image: `ipfs://${CID}/image.png` });
      assert.equal(url, `${IPFS}/image.png`);
      return original();
    },
  );
  assertRedirect(await worker.fetch(requestImage(), env));
  assert.deepEqual(
    fetcher.mock.calls.map((call) => call.arguments[0]),
    [RPC, `${IPFS}/token.json`, `${IPFS}/contract.json`, `${IPFS}/image.png`],
  );
});

test("onchain metadata and images can use either scheme without leaking Pinata credentials", async (t) => {
  for (const [name, uris, metadataUrl, imageUri, imageUrl] of [
    [
      "HTTPS tokenURI and HTTPS image",
      [HTTPS_METADATA, `ipfs://${CID}/contract.json`],
      HTTPS_METADATA,
      `${HTTPS_IMAGE}#logo`,
      HTTPS_IMAGE,
    ],
    [
      "HTTPS contractURI and IPFS image",
      [undefined, HTTPS_METADATA],
      HTTPS_METADATA,
      `ipfs://${CID}/image.png`,
      `${DEDICATED_IPFS}/image.png`,
    ],
    [
      "IPFS metadata and HTTPS image",
      [`ipfs://${CID}/token.json`, undefined],
      `${DEDICATED_IPFS}/token.json`,
      HTTPS_IMAGE,
      HTTPS_IMAGE,
    ],
  ] as const) {
    await t.test(name, async (t) => {
      const { env, inputs, objects } = fixture();
      env.PINATA_GATEWAY_URL = DEDICATED_ORIGIN;
      env.PINATA_GATEWAY_TOKEN = GATEWAY_TOKEN;
      let sharedSignal: AbortSignal | undefined;
      const fetcher = t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init?: RequestInit) => {
          assert.equal(init?.redirect, "error");
          const headers = new Headers(init.headers);
          const viaPinata =
            url === `${DEDICATED_IPFS}/token.json` ||
            url === `${DEDICATED_IPFS}/image.png`;
          assert.equal(
            headers.get(TOKEN_HEADER),
            viaPinata ? GATEWAY_TOKEN : null,
          );
          assert.equal(headers.get("authorization"), null);
          assert.ok(init.signal);
          if (url === RPC) {
            sharedSignal = init.signal;
            return tokenRpcResponse(init, () => [...uris]);
          }
          if (!viaPinata) assert.equal(init.signal, sharedSignal);
          if (url === metadataUrl) {
            assert.equal(headers.get("accept"), "application/json");
            return Response.json({ image: imageUri });
          }
          assert.equal(url, imageUrl);
          return original();
        },
      );
      assertRedirect(await worker.fetch(requestImage(), env));
      assert.deepEqual(
        fetcher.mock.calls.map((call) => call.arguments[0]),
        [RPC, metadataUrl, imageUrl],
      );
      assert.deepEqual(inputs, [raw]);
      assert.deepEqual(objects.get(key), png);
    });
  }
});

test("metadata and image URLs with credentials or the Worker's hostname are skipped", async (t) => {
  for (const [name, rejected] of [
    ["credentials", "https://account:password@metadata.example/token.json"],
    ["empty userinfo", "https://@metadata.example/token.json"],
    ["Worker hostname", "https://md.yld.cx/token.json"],
    [
      "Worker hostname with a trailing dot and port",
      "https://MD.YLD.CX.:8443/token.json",
    ],
  ]) {
    await t.test(name, async (t) => {
      const { env, inputs, puts } = fixture();
      const fetcher = t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init?: RequestInit) => {
          if (url === RPC)
            return tokenRpcResponse(init, () => [rejected, HTTPS_METADATA]);
          assert.equal(url, HTTPS_METADATA);
          return Response.json({ image: rejected });
        },
      );
      const response = await worker.fetch(requestImage(), env);
      assert.equal(response.status, 404);
      assert.equal(
        response.headers.get("cache-control"),
        "public, max-age=300",
      );
      assert.deepEqual(
        fetcher.mock.calls.map((call) => call.arguments[0]),
        [RPC, HTTPS_METADATA],
      );
      assert.deepEqual(inputs, []);
      assert.deepEqual(puts, []);
    });
  }
});

test("HTTPS redirects and oversized responses fail without storing or caching an image", async (t) => {
  for (const target of ["metadata", "image_download"]) {
    for (const failure of ["redirect", "oversized response"]) {
      await t.test(`${target}: ${failure}`, async (t) => {
        const { env, puts } = fixture();
        const logs = t.mock.method(console, "log", () => {});
        const fetcher = t.mock.method(
          globalThis,
          "fetch",
          async (url: string, init?: RequestInit) => {
            if (url === RPC)
              return tokenRpcResponse(init, () => [HTTPS_METADATA, undefined]);
            assert.equal(init?.redirect, "error");
            if (target === "image_download" && url === HTTPS_METADATA)
              return Response.json({ image: HTTPS_IMAGE });
            assert.equal(
              url,
              target === "metadata" ? HTTPS_METADATA : HTTPS_IMAGE,
            );
            if (failure === "redirect") {
              if (target === "metadata") return Response.redirect(HTTPS_IMAGE);
              throw new TypeError(`Fetch failed while redirecting ${url}`);
            }
            return target === "metadata"
              ? new Response(" ".repeat(64 * 1024 + 1))
              : new Response(raw, {
                  headers: {
                    "content-type": "image/jpeg",
                    "content-length": "3000000",
                  },
                });
          },
        );
        const response = await worker.fetch(requestImage(), env);
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(
          fetcher.mock.calls.map((call) => call.arguments[0]),
          target === "metadata"
            ? [RPC, HTTPS_METADATA]
            : [RPC, HTTPS_METADATA, HTTPS_IMAGE],
        );
        assert.deepEqual(puts, []);
        assert.equal(logs.mock.callCount(), 1);
        const line = String(logs.mock.calls[0]?.arguments[0]);
        assert.equal(JSON.parse(line).stage, target);
        assert.doesNotMatch(line, /pinata\.example|private-value/);
      });
    }
  }
});

test("contractURI fallback preserves the cache policy for tokenURI misses and errors", async (t) => {
  for (const [uri, url, upstreamStatus, status] of [
    [`ipfs://${CID}/token.json`, `${IPFS}/token.json`, 503, 503],
    [HTTPS_METADATA, HTTPS_METADATA, 503, 503],
    [HTTPS_METADATA, HTTPS_METADATA, 404, 404],
  ] as const) {
    await t.test(`${new URL(uri).protocol} ${upstreamStatus}`, async (t) => {
      const { env, puts } = fixture();
      t.mock.method(console, "log", () => {});
      const fetcher = t.mock.method(
        globalThis,
        "fetch",
        async (requestUrl: string, init?: RequestInit) => {
          if (requestUrl === RPC)
            return tokenRpcResponse(init, () => [
              uri,
              `ipfs://${CID}/contract.json`,
            ]);
          if (requestUrl === url)
            return new Response(null, { status: upstreamStatus });
          if (requestUrl === `${IPFS}/contract.json`) return metadata();
          assert.equal(requestUrl, `${IPFS}/image.png`);
          return new Response(null, { status: 404 });
        },
      );
      const response = await worker.fetch(requestImage(), env);
      assert.equal(response.status, status);
      assert.equal(
        response.headers.get("cache-control"),
        status === 404 ? "public, max-age=300" : "no-store",
      );
      assert.deepEqual(
        fetcher.mock.calls.map((call) => call.arguments[0]),
        [RPC, url, `${IPFS}/contract.json`, `${IPFS}/image.png`],
      );
      assert.deepEqual(puts, []);
    });
  }
});

test("concurrent conditional writes preserve the first optimized image and both requests redirect", async (t) => {
  const { env, seed, bucket, objects, puts } = fixture();
  await seed(GECKO);
  t.mock.method(globalThis, "fetch", async () => original());
  const write = bucket.put;
  let entered = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let created = 0;
  t.mock.method(bucket, "put", async (...args: Parameters<typeof write>) => {
    if (++entered === 2) release();
    await gate;
    const result = await write(...args);
    if (result) created++;
    return result;
  });
  const results = await Promise.all([
    worker.fetch(requestImage(), env),
    worker.fetch(requestImage(), env),
  ]);
  for (const result of results) assertRedirect(result);
  assert.deepEqual(puts, [key, key]);
  assert.equal(created, 1);
  assert.deepEqual(objects.get(key), png);
});

test("confirmed missing images can be cached and the global limit only applies to R2 misses", async (t) => {
  const { db, env, objects } = fixture();
  env.IMAGE_PROCESSING_PER_MINUTE = "1";
  t.mock.method(Date, "now", () => 120_000);
  const fetcher = t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init?: RequestInit) => tokenRpcResponse(init),
  );
  const missing = await worker.fetch(requestImage(), env);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "public, max-age=300");
  const limited = await worker.fetch(requestImage(`8453:${B}`), env);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("cache-control"), "no-store");
  assert.equal(limited.headers.get("retry-after"), "60");
  const next = db.requests;
  objects.set(key, png);
  assertRedirect(await worker.fetch(requestImage(), env));
  assert.equal(db.requests, next);
  assert.equal(fetcher.mock.callCount(), 1);
});

test("download, binding and storage failures do not redirect or populate the response cache", async (t) => {
  for (const failure of [
    "redirect",
    "timeout",
    "rate limited",
    "oversized header",
    "oversized stream",
    "transform error",
    "oversized output",
    "invalid PNG",
    "oversized dimensions",
    "store error",
    "missing after conflict",
  ]) {
    await t.test(failure, async (t) => {
      const { env, bucket, objects, seed } = fixture(async () => {
        if (failure === "transform error") throw new Error("Transform failed");
        if (failure === "oversized output")
          return new Response(new Uint8Array(256 * 1024 + 1), {
            headers: { "content-type": "image/png" },
          });
        if (failure === "invalid PNG")
          return new Response(raw, {
            headers: { "content-type": "image/png" },
          });
        if (failure === "oversized dimensions") {
          const large = png.slice();
          new DataView(large.buffer).setUint32(16, 141);
          return new Response(large, {
            headers: { "content-type": "image/png" },
          });
        }
        return pngResponse();
      });
      await seed(GECKO);
      t.mock.method(console, "log", () => {});
      t.mock.method(
        globalThis,
        "fetch",
        async (_url: string, init?: RequestInit) => {
          assert.equal(init?.redirect, "error");
          switch (failure) {
            case "redirect":
              return new Response(null, {
                status: 301,
                headers: { location: "https://unsafe.example/" },
              });
            case "timeout":
              throw new DOMException("Timed out", "TimeoutError");
            case "rate limited":
              return new Response(null, { status: 429 });
            case "oversized header":
              return new Response(raw, {
                headers: {
                  "content-type": "image/png",
                  "content-length": "3000000",
                },
              });
            case "oversized stream":
              return new Response(new Uint8Array(2 * 1024 * 1024 + 1), {
                headers: { "content-type": "image/png" },
              });
            default:
              return original();
          }
        },
      );
      if (failure === "store error")
        t.mock.method(bucket, "put", async () => {
          throw new Error("Storage failed");
        });
      if (failure === "missing after conflict")
        t.mock.method(bucket, "put", async () => null);
      const response = await worker.fetch(requestImage(), env);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("location"), null);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(objects.size, 0);
    });
  }
});

test("transient onchain and IPFS metadata failures are not negatively cached", async (t) => {
  for (const failure of ["RPC", "IPFS", "timeout", "oversized metadata"]) {
    await t.test(failure, async (t) => {
      const { env, inputs, puts } = fixture();
      const logs = t.mock.method(console, "log", () => {});
      t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init?: RequestInit) => {
          if (url === RPC)
            return failure === "RPC"
              ? Response.json({
                  jsonrpc: "2.0",
                  id: JSON.parse(String(init?.body)).id,
                  error: {
                    code: -32603,
                    message:
                      "Provider https://test-user:test-password@private.rpc.test/?key=test-rpc-key rejected the request",
                  },
                })
              : tokenRpcResponse(init, () => [
                  `ipfs://${CID}/token.json`,
                  undefined,
                ]);
          assert.equal(url, `${IPFS}/token.json`);
          if (failure === "timeout")
            throw new DOMException("Timed out", "TimeoutError");
          return failure === "IPFS"
            ? new Response(null, { status: 502 })
            : new Response(" ".repeat(64 * 1024 + 1));
        },
      );
      const response = await worker.fetch(requestImage(`8453:${C}`), env);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(logs.mock.callCount(), 1);
      const line = String(logs.mock.calls[0]?.arguments[0]);
      const entry = JSON.parse(line);
      assert.equal(entry.type, "token_image_error");
      assert.equal(entry.tokenId, `8453:${C}`);
      assert.equal(
        entry.stage,
        failure === "RPC" ? "multicall" : "ipfs_metadata",
      );
      assert.ok(entry.error);
      assert.ok(entry.message);
      if (failure !== "RPC") assert.equal(entry.gateway, "public");
      if (failure === "IPFS") assert.equal(entry.status, 502);
      if (failure === "timeout") assert.equal(entry.error, "TimeoutError");
      assert.doesNotMatch(
        line,
        /private\.rpc\.test|test-user|test-password|test-rpc-key/,
      );
      assert.deepEqual(inputs, []);
      assert.deepEqual(puts, []);
    });
  }
});

test("image fetch errors log a safe message and the normalized token ID", async (t) => {
  const { env, seed } = fixture();
  await seed(GECKO);
  const logs = t.mock.method(console, "log", () => {});
  const fetcher = t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init?: RequestInit) => {
      assert.equal(init?.redirect, "error");
      throw new TypeError(
        "Invalid redirect value: error; apiKey=test-image-key",
      );
    },
  );
  const response = await worker.fetch(
    requestImage(`8453:0x${A.slice(2).toUpperCase()}`),
    env,
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(fetcher.mock.callCount(), 1);
  assert.deepEqual(
    logs.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))),
    [
      {
        type: "token_image_error",
        tokenId: `8453:${A}`,
        stage: "image_download",
        error: "TypeError",
        message: "Runtime rejected the fetch redirect mode",
      },
    ],
  );
});

test("R2 and Images binding operations each have a separate timeout", async (t) => {
  for (const stage of ["head", "transform", "put"] as const) {
    await t.test(stage, async (t) => {
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const pending = () => {
        markStarted();
        return new Promise<never>(() => {});
      };
      const { env, bucket, seed, objects } = fixture(
        stage === "transform" ? pending : undefined,
      );
      await seed(GECKO);
      t.mock.method(console, "log", () => {});
      t.mock.method(globalThis, "fetch", async () => original());
      if (stage !== "transform") t.mock.method(bucket, stage, pending);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const request = worker.fetch(requestImage(), env);
      await started;
      t.mock.timers.tick(3_000);
      const response = await request;
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("location"), null);
      assert.equal(objects.size, 0);
    });
  }
});

test("the IPFS normalizer validates complete CIDs and keeps paths on the fixed gateway", () => {
  const v0 = "QmT5NvUtoM5nWFfrQdVrFtvGfKFmG7AHE8P34isapyhCxX";
  const base58v1 = "zb2rhe5P4gXftAwvA4eXQ5HJwsER2owDyS9sKaQRRVQPn93bA";
  for (const cid of [v0, CID, base58v1, CID.toUpperCase()])
    assert.equal(
      ipfsGatewayUrl(`ipfs://${cid}/assets/my%20logo.png`)?.href,
      `https://gateway.pinata.cloud/ipfs/${cid}/assets/my%20logo.png`,
    );
  for (const invalid of [
    "bafyjunkhash",
    CID.slice(0, -2),
    `${CID.slice(0, -1)}z`,
  ])
    assert.equal(ipfsGatewayUrl(`ipfs://${invalid}/token.json`), undefined);
  for (const path of [
    "/%2e%2e/image.png",
    "/a%2fb.png",
    "/token.json?format=car",
    "/token.json#image",
  ])
    assert.equal(ipfsGatewayUrl(`ipfs://${CID}${path}`), undefined);
});
