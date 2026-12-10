import assert from "node:assert/strict";
import { test } from "node:test";
import { toFunctionSelector, type Address } from "viem";
import { ipfsGatewayUrl } from "../../../../product/packages/sdk/src/token-image.ts";
import worker from "../src/index.ts";
import { networkFor } from "../src/networks.ts";
import { getTokens, TOKEN_TTL } from "../src/tokens.ts";
import {
  A,
  B,
  C,
  environment,
  gecko,
  TestDatabase,
  tokenRpcResponse,
} from "./helpers.ts";

const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3fud2h3zzgktwvyz2npajnorq";
const ipfsImage = `ipfs://${cid}/logo.png`;
const httpsImage = "https://images.example.com/new.png";
const emptyMetadata = `ipfs://${cid}/missing.json`;
const ipfsMetadata = `ipfs://${cid}/token.json`;
const gatewayMetadata = `https://ipfs.io/ipfs/${cid}/token.json`;
const gatewayEmptyMetadata = `https://ipfs.io/ipfs/${cid}/missing.json`;
const params = (addresses = A, chainId = "8453") =>
  new URLSearchParams({ chainId, addresses });
const rpcHost = "primary.rpc.test";
const oneProvider = {
  RPC_URLS: JSON.stringify({ base: [`https://${rpcHost}`] }),
};

test("one RPC resolves both URI methods for 30 unlisted tokens and honors the negative cache", async () => {
  const db = new TestDatabase();
  const env = { ...environment(db), ...oneProvider };
  const addresses = Array.from(
    { length: 30 },
    (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}` as Address,
  );
  const rpcBatches: number[] = [];
  const hosts: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const host = new URL(String(input)).hostname;
    hosts.push(host);
    if (host === "api.geckoterminal.com") return Response.json({ data: [] });
    if (String(input) === gatewayMetadata)
      return Response.json({ image: ipfsImage });
    assert.equal(host, rpcHost);
    return tokenRpcResponse(init, (calls) => {
      rpcBatches.push(calls.length);
      assert.deepEqual(
        calls.map((call) => ({ ...call, target: call.target.toLowerCase() })),
        addresses.flatMap((target) =>
          ["tokenURI()", "contractURI()"].map((signature) => ({
            target,
            allowFailure: true,
            callData: toFunctionSelector(signature),
          })),
        ),
      );
      return calls.map((_, i) => (i % 2 ? emptyMetadata : ipfsMetadata));
    });
  };
  const query = params(addresses.join(","));
  const first = await getTokens(query, env, fetcher, 100);
  assert.equal(first.upstream, "ok");
  assert.deepEqual(rpcBatches, [60]);
  assert.deepEqual(hosts, ["api.geckoterminal.com", rpcHost, "ipfs.io"]);
  assert.ok(
    first.tokens.every(
      (token) =>
        token.status === "unknown" &&
        token.retryAfter === 3700 &&
        token.imageUrl === ipfsImage,
    ),
  );
  const rows = db.rows(
    "SELECT json_extract(meta, '$.imageUrl') AS image FROM tokens",
  );
  assert.equal(rows.length, 30);
  assert.ok(rows.every((row) => row.image === ipfsImage));
  const cached = await getTokens(query, env, fetcher, 3699);
  assert.deepEqual(cached, { ...first, upstream: "cache" });
  assert.equal(hosts.length, 3);
});

test("only missing images reach Multicall3 and IPFS metadata fetches are deduplicated across methods", async () => {
  const env = { ...environment(), ...oneProvider };
  const withGeckoImage = "0xdddddddddddddddddddddddddddddddddddddddd";
  const metadataRequests: string[] = [];
  let rpcRequests = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    switch (new URL(url).hostname) {
      case "api.geckoterminal.com":
        return Response.json({
          data: [
            ...gecko([A], { image_url: "https://user@example.com/lost.png" })
              .data,
            ...gecko([withGeckoImage]).data,
          ],
        });
      case rpcHost:
        rpcRequests++;
        return tokenRpcResponse(init, (calls) => {
          assert.deepEqual(
            calls.map((call) => call.target.toLowerCase()),
            [A, A, B, B, C, C],
          );
          return [
            emptyMetadata,
            ipfsMetadata,
            ipfsMetadata,
            emptyMetadata,
            undefined,
            ipfsMetadata,
          ];
        });
      default:
        metadataRequests.push(url);
        assert.equal(init?.redirect, "error");
        assert.equal(
          new Headers(init?.headers).get("accept"),
          "application/json",
        );
        assert.ok(init?.signal);
        if (url === gatewayEmptyMetadata)
          return Response.json({ name: "No image" });
        assert.equal(url, gatewayMetadata);
        return Response.json({ image: ipfsImage });
    }
  };
  const query = params([A, B, C, withGeckoImage].join(","));
  const result = await getTokens(query, env, fetcher, 100);
  assert.equal(rpcRequests, 1);
  assert.deepEqual(metadataRequests, [gatewayEmptyMetadata, gatewayMetadata]);
  assert.deepEqual(
    result.tokens.map((token) => token.imageUrl),
    [ipfsImage, ipfsImage, ipfsImage, "https://example.com/token.png"],
  );
});

test("one five-second deadline covers both providers, Multicall3 and IPFS while retaining resolved images", async (t) => {
  const env = {
    ...environment(),
    ...oneProvider,
    COINGECKO_API_KEY: "test-demo-key",
  };
  await getTokens(params(B), env, async () => Response.json(gecko([B])), 100);
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  t.mock.method(console, "log", () => {});

  const requests: string[] = [];
  const signals = new Set<AbortSignal | null | undefined>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push(url.hostname === "ipfs.io" ? url.href : url.hostname);
    signals.add(init?.signal);
    if (url.hostname === "api.geckoterminal.com")
      return new Response(null, { status: 503 });
    if (url.hostname === "api.coingecko.com")
      return Response.json(
        gecko([A, B], { image_url: null, name: "Refreshed" }),
      );
    if (url.hostname === rpcHost)
      return tokenRpcResponse(init, () => [
        ipfsMetadata,
        undefined,
        emptyMetadata,
        `ipfs://${cid}/contract.json`,
      ]);
    if (url.href === gatewayMetadata)
      return Response.json({ image: ipfsImage });
    assert.equal(url.href, gatewayEmptyMetadata);
    return new Promise<Response>((_, reject) => {
      deadline.signal.addEventListener(
        "abort",
        () => reject(deadline.signal.reason),
        { once: true },
      );
      setImmediate(() =>
        deadline.abort(new DOMException("Timed out", "TimeoutError")),
      );
    });
  };
  const query = params([A, B].join(","));
  const now = 100 + TOKEN_TTL;
  const result = await getTokens(query, env, fetcher, now);
  assert.deepEqual(
    timeout.mock.calls.map((call) => call.arguments),
    [[5_000]],
  );
  assert.deepEqual([...signals], [deadline.signal]);
  assert.deepEqual(requests, [
    "api.geckoterminal.com",
    "api.coingecko.com",
    rpcHost,
    gatewayMetadata,
    gatewayEmptyMetadata,
  ]);
  assert.equal(result.upstream, "ok");
  assert.deepEqual(
    result.tokens.map((token) => [token.name, token.imageUrl]),
    [
      ["Refreshed", ipfsImage],
      ["Refreshed", "https://example.com/token.png"],
    ],
  );
  assert.deepEqual(await getTokens(query, env, fetcher, now + 1), {
    ...result,
    upstream: "cache",
  });
});

test("a deadline during GeckoTerminal or Multicall3 prevents later provider requests", async (t) => {
  for (const stage of ["GeckoTerminal", "Multicall3"]) {
    await t.test(stage, async (t) => {
      const env = { ...environment(), COINGECKO_API_KEY: "test-demo-key" };
      await getTokens(params(), env, async () => Response.json(gecko()), 100);
      const deadline = new AbortController();
      t.mock.method(AbortSignal, "timeout", () => deadline.signal);
      t.mock.method(console, "log", () => {});
      const requests: string[] = [];
      const fetcher: typeof fetch = async (input, init) => {
        const { hostname } = new URL(String(input));
        requests.push(hostname);
        if (stage === "Multicall3" && hostname === "api.geckoterminal.com")
          return Response.json(gecko([A], { image_url: null }));
        deadline.abort(new DOMException("Timed out", "TimeoutError"));
        init?.signal?.throwIfAborted();
        throw new Error("Missing deadline signal");
      };
      const result = await getTokens(params(), env, fetcher, 100 + TOKEN_TTL);
      assert.deepEqual(
        requests,
        stage === "GeckoTerminal"
          ? ["api.geckoterminal.com"]
          : ["api.geckoterminal.com", rpcHost],
      );
      assert.equal(
        result.upstream,
        stage === "GeckoTerminal" ? "unavailable" : "ok",
      );
      assert.equal(result.tokens[0]?.imageUrl, "https://example.com/token.png");
    });
  }
});

test("a provider payload limit splits the RPC batch and retains the results", async () => {
  const env = { ...environment(), ...oneProvider };
  const sizes: number[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input) === gatewayMetadata)
      return Response.json({ image: ipfsImage });
    if (new URL(String(input)).hostname !== rpcHost)
      return Response.json({ data: [] });
    return tokenRpcResponse(init, (calls) => {
      sizes.push(calls.length);
      if (calls.length > 3) return new Response(null, { status: 413 });
      return calls.map(({ callData }) =>
        callData === toFunctionSelector("tokenURI()")
          ? ipfsMetadata
          : undefined,
      );
    });
  };
  const result = await getTokens(
    params([A, B, C].join(",")),
    env,
    fetcher,
    100,
  );
  assert.deepEqual(sizes, [6, 3, 3]);
  assert.ok(result.tokens.every((token) => token.imageUrl === ipfsImage));
});

test("a network without Gecko still serves and caches onchain images", async (t) => {
  const db = new TestDatabase();
  const env = { ...environment(db), ...oneProvider };
  const network = networkFor("8453");
  const geckoSlug = network.gecko;
  network.gecko = undefined;
  t.after(() => {
    network.gecko = geckoSlug;
  });
  const fetcher = t.mock.fn<typeof fetch>(async (input, init) => {
    if (String(input) === gatewayMetadata)
      return Response.json({ image: ipfsImage });
    assert.equal(new URL(String(input)).hostname, rpcHost);
    return tokenRpcResponse(init, () => [ipfsMetadata, undefined]);
  });
  const result = await getTokens(params(), env, fetcher, 100);
  assert.equal(result.upstream, "unsupported_network");
  assert.equal(result.tokens[0]?.status, "unavailable");
  assert.equal(result.tokens[0]?.imageUrl, ipfsImage);
  assert.deepEqual(await getTokens(params(), env, fetcher, 101), {
    ...result,
    upstream: "cache",
  });
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(db.rows("SELECT * FROM state").length, 0);
});

test("available metadata and retry intervals avoid RPC, while each eligible refresh can replace the cached image", async () => {
  const env = { ...environment(), ...oneProvider };
  let gatewayImage = ipfsImage;
  let upstreamImage: unknown = null;
  let rpcRequests = 0;
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === gatewayMetadata)
      return Response.json({ image: gatewayImage });
    if (new URL(String(input)).hostname !== rpcHost)
      return Response.json(gecko([A], { image_url: upstreamImage }));
    rpcRequests++;
    return tokenRpcResponse(init, () => [ipfsMetadata, undefined]);
  };
  const at = async (now: number) =>
    (await getTokens(params(), env, fetcher, now)).tokens[0]!;
  assert.equal((await at(100)).imageUrl, ipfsImage);
  gatewayImage = `ipfs://${cid}/updated.png`;
  assert.equal((await at(100 + TOKEN_TTL - 1)).imageUrl, ipfsImage);
  assert.equal(rpcRequests, 1);
  assert.equal((await at(100 + TOKEN_TTL)).imageUrl, gatewayImage);
  upstreamImage = httpsImage;
  assert.equal((await at(100 + 2 * TOKEN_TTL)).imageUrl, httpsImage);
  assert.equal(rpcRequests, 2);
  gatewayImage = "javascript:invalid";
  upstreamImage = "http://images.example.com/different.png";
  assert.equal((await at(100 + 3 * TOKEN_TTL)).imageUrl, httpsImage);
  assert.equal(rpcRequests, 3);
});

test("unsafe metadata URI variants never make metadata requests", async () => {
  const env = { ...environment(), ...oneProvider };
  const unsafe = [
    "https://metadata.example.com/token.json",
    gatewayMetadata,
    "https://localhost./logo",
    "https://metadata.google.internal/logo",
    "https://10.0.0.1/logo",
    "https://127.1/logo",
    "https://[::ffff:7f00:1]/logo",
    "https://169.254.169.254/logo",
    "https://user@metadata.example.com/logo",
    "https://metadata.example.com:8443/logo",
    "https://md.yld.cx./tokens",
    "http://metadata.example.com/logo",
    "file:///logo",
    `ipfs://${cid}/%2e%2e/logo`,
    `ipfs://${cid}/images%2Flogo`,
    `ipfs://${cid}/%252e%252e/logo`,
    `ipfs://${cid}@example.com/logo`,
    "ipfs://malformed",
    `data:application/json,{"image":"${ipfsImage}"}`,
    "data:application/json;base64,e30=",
  ];
  const addresses = unsafe.map(
    (_, i) => `0x${i.toString(16).padStart(40, "0")}`,
  );
  const hosts: string[] = [];
  const result = await getTokens(
    params(addresses.join(",")),
    env,
    async (input, init) => {
      const host = new URL(String(input)).hostname;
      hosts.push(host);
      if (host === "api.geckoterminal.com") return Response.json({ data: [] });
      return tokenRpcResponse(init, (calls) =>
        calls.map((_, i) => (i % 2 ? undefined : unsafe[i / 2])),
      );
    },
    100,
  );
  assert.deepEqual(hosts, ["api.geckoterminal.com", rpcHost]);
  assert.ok(result.tokens.every((token) => !token.imageUrl));
});

test("RPC and unsafe or unavailable metadata responses leave the endpoint usable and preserve stored images", async (t) => {
  const failures = {
    rpc: () => new Response(null, { status: 503 }),
    timeout: () => {
      throw new DOMException("Timed out", "TimeoutError");
    },
    redirect: () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://localhost" },
      }),
    oversized: () =>
      new Response("", { headers: { "content-length": "70000" } }),
    stream: () => new Response(" ".repeat(70000)),
    image: () => new Response("", { headers: { "content-type": "image/png" } }),
    invalid: () => new Response("not JSON"),
    "HTTPS image": () => Response.json({ image: httpsImage }),
    "HTTPS gateway image": () =>
      Response.json({ image: `https://ipfs.io/ipfs/${cid}/logo.png` }),
    "inline image": () =>
      Response.json({ image: "data:image/png;base64,e30=" }),
    "invalid IPFS image": () =>
      Response.json({ image: `ipfs://${cid}/%2E%2E/logo.png` }),
    gateway: () => new Response(null, { status: 503 }),
  };
  for (const [failure, respond] of Object.entries(failures)) {
    await t.test(failure, async (t) => {
      const env = { ...environment(), ...oneProvider };
      await getTokens(params(), env, async () => Response.json(gecko()), 100);
      t.mock.method(Date, "now", () => (100 + TOKEN_TTL) * 1000);
      const hosts: string[] = [];
      const calls = t.mock.method(
        globalThis,
        "fetch",
        async (input: string, init?: RequestInit) => {
          const host = new URL(input).hostname;
          hosts.push(host);
          if (host === "api.geckoterminal.com")
            return Response.json(gecko([A], { image_url: "" }));
          if (host === rpcHost)
            return failure === "rpc"
              ? respond()
              : tokenRpcResponse(init, () => [ipfsMetadata, undefined]);
          assert.equal(input, gatewayMetadata);
          assert.equal(init?.redirect, "error");
          return respond();
        },
      );
      t.mock.method(console, "log", () => {});
      const response = await worker.fetch(
        new Request(`https://md.yld.cx/tokens?${params()}`),
        env,
      );
      assert.equal(response.status, 200);
      const result =
        await response.json<Awaited<ReturnType<typeof getTokens>>>();
      assert.equal(result.tokens[0]?.imageUrl, "https://example.com/token.png");
      assert.deepEqual(
        hosts,
        failure === "rpc"
          ? ["api.geckoterminal.com", rpcHost]
          : ["api.geckoterminal.com", rpcHost, "ipfs.io"],
      );
      assert.equal(calls.mock.callCount(), hosts.length);
    });
  }
});

test("an image discovered by a slow refresh cannot overwrite newer upstream metadata", async () => {
  const env = { ...environment(), ...oneProvider };
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const slow = getTokens(
    params(),
    env,
    async (input, init) => {
      if (String(input) === gatewayMetadata)
        return Response.json({ image: ipfsImage });
      if (new URL(String(input)).hostname !== rpcHost)
        return Response.json(gecko([A], { image_url: null }));
      started();
      await gate;
      return tokenRpcResponse(init, () => [ipfsMetadata, undefined]);
    },
    100,
  );
  await reading;
  const fast = async () => Response.json(gecko([A], { image_url: httpsImage }));
  await getTokens(params(), env, fast, 101);
  release();
  assert.equal((await slow).tokens[0]?.imageUrl, ipfsImage);
  const cached = await getTokens(params(), env, fast, 102);
  assert.equal(cached.tokens[0]?.imageUrl, httpsImage);
  assert.equal(cached.tokens[0]?.fetchedAt, 101);
});

test("the IPFS normalizer validates complete CIDs and keeps paths on the fixed gateway", () => {
  const v0 = "QmT5NvUtoM5nWFfrQdVrFtvGfKFmG7AHE8P34isapyhCxX";
  const base58v1 = "zb2rhe5P4gXftAwvA4eXQ5HJwsER2owDyS9sKaQRRVQPn93bA";
  for (const valid of [v0, cid, base58v1, cid.toUpperCase()]) {
    assert.equal(
      ipfsGatewayUrl(`ipfs://${valid}/assets/my%20logo.png`)?.href,
      `https://ipfs.io/ipfs/${valid}/assets/my%20logo.png`,
    );
  }
  for (const invalid of [
    "bafyjunkhash",
    cid.slice(0, -2),
    `${cid.slice(0, -1)}z`,
  ]) {
    assert.equal(ipfsGatewayUrl(`ipfs://${invalid}/token.json`), undefined);
  }
  assert.equal(ipfsGatewayUrl(`${ipfsMetadata}?format=car`), undefined);
  assert.equal(ipfsGatewayUrl(`${ipfsMetadata}#image`), undefined);
});

test("a refresh without a valid image preserves an image written after it read D1", async () => {
  const env = { ...environment(), ...oneProvider };
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const slow = getTokens(
    params(),
    env,
    async (input, init) => {
      if (new URL(String(input)).hostname !== rpcHost)
        return Response.json(gecko([A], { image_url: null }));
      started();
      await gate;
      return tokenRpcResponse(init);
    },
    101,
  );
  await reading;
  const fast = async () => Response.json(gecko([A], { image_url: httpsImage }));
  await getTokens(params(), env, fast, 100);
  release();
  await slow;
  const cached = await getTokens(params(), env, fast, 102);
  assert.equal(cached.tokens[0]?.imageUrl, httpsImage);
  assert.equal(cached.tokens[0]?.fetchedAt, 101);
});
