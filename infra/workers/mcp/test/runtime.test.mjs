import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { entryPoint07Address } from "viem/account-abstraction";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { experimental_readRawConfig } from "wrangler";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  encodePacked,
  erc20Abi,
  keccak256,
  multicall3Abi,
} from "viem";
import { base, mainnet } from "viem/chains";
import {
  legacyClient,
  modernClient,
  newSigner,
  testAgentWallet,
  testKey,
  walletRpc,
} from "./client.ts";

const config = experimental_readRawConfig({
  config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
}).rawConfig;

function runtime(options) {
  return new Miniflare(
    convertV4MiniflareOptions({
      name: "mcp",
      modules: true,
      scriptPath: fileURLToPath(new URL("../dist/index.js", import.meta.url)),
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      d1Databases: Object.fromEntries(
        config.d1_databases.map(({ binding, database_name }) => [
          binding,
          database_name,
        ]),
      ),
      ratelimits: Object.fromEntries(
        config.ratelimits.map(({ name, ...limit }) => [name, limit]),
      ),
      bindings: { ...config.vars, SIGNER_ENCRYPTION_KEY: testKey },
      ...options,
    }),
  );
}

async function memoRuntime(t) {
  const wallets = new Map();
  const chainIds = { base: base.id, ethereum: mainnet.id };
  const rpcUrls = {
    base: ["https://base.invalid/"],
    ethereum: ["https://ethereum.invalid/"],
  };
  const logs = [];
  const mf = runtime({
    bindings: {
      SIGNER_ENCRYPTION_KEY: testKey,
      EXECUTION_ENABLED: "false",
      RPC_URLS: JSON.stringify(rpcUrls),
    },
    outboundService: async (request) => {
      const network = Object.keys(rpcUrls).find(
        (key) => rpcUrls[key][0] === request.url,
      );
      assert.ok(network);
      const rpc = walletRpc(chainIds[network], wallets);
      const payload = await request.json();
      const answer = (input) => ({
        jsonrpc: "2.0",
        id: input.id,
        result: rpc(input),
      });
      return Response.json(
        Array.isArray(payload) ? payload.map(answer) : answer(payload),
      );
    },
    handleStructuredLogs: (entry) => logs.push(entry.message),
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  const migration = new URL("../migrations/0001_memos.sql", import.meta.url);
  await db.prepare(await readFile(migration, "utf8")).run();
  const worker = await mf.getWorker();
  const fetch = async (url, init) => {
    const response = await worker.fetch(new Request(url, init));
    assert.match(response.headers.get("Cache-Control"), /no-store/);
    return response;
  };
  function authorize(network, account, credential) {
    const wallet = `${chainIds[network]}:${account}`;
    wallets.set(wallet, new Set([credential.address.toLowerCase()]));
    return `/${network}/${account}/${credential.secret}`;
  }
  return { db, fetch, authorize, wallets, logs };
}

const readMemo = (client, args = {}) =>
  client.callTool({ name: "memo", arguments: args });
const writeMemo = (client, md, args = {}) =>
  client.callTool({ name: "update_memo", arguments: { md, ...args } });
const memoId = (chainId, account) =>
  keccak256(encodePacked(["uint256", "address"], [BigInt(chainId), account]));
const getCiphertext = (db, id) =>
  db.prepare("SELECT md FROM memos WHERE id = ?").bind(id).first("md");

test("Agent memo survives independent MCP clients and works with broadcasting disabled and zero gas funds", async (t) => {
  const { db, fetch, authorize, logs } = await memoRuntime(t);
  const account = testAgentWallet();
  const path = authorize("base", account, await newSigner(fetch));
  const id = memoId(base.id, account);
  const md = "\uFEFF# Agent log\n\n- Observed tight liquidity 📒";
  const first = await modernClient(fetch, path);
  try {
    assert.match(first.getInstructions(), /beginning of each run/);
    assert.match(first.getInstructions(), /scheduled runs/);
    const { tools } = await first.listTools();
    assert.equal(
      tools.find(({ name }) => name === "memo").annotations.readOnlyHint,
      true,
    );
    assert.equal(
      tools.find(({ name }) => name === "update_memo").annotations.readOnlyHint,
      false,
    );
    const wallet = await first.callTool({ name: "wallet", arguments: {} });
    assert.equal(wallet.structuredContent.broadcastingEnabled, false);
    assert.equal(wallet.structuredContent.balance.wei, "0");
    assert.equal(wallet.structuredContent.entryPointDeposit.wei, "0");
    assert.equal(await getCiphertext(db, id), null);
    assert.deepEqual((await readMemo(first)).structuredContent, { md: "" });
    assert.deepEqual((await writeMemo(first, md)).structuredContent, {
      ok: true,
    });
    const stored = await getCiphertext(db, id);
    assert.equal(
      Buffer.from(stored, "base64").length,
      Buffer.byteLength(md) + 28,
    );
    assert.ok(!Buffer.from(stored, "base64").includes(Buffer.from(md)));
    assert.deepEqual((await writeMemo(first, md)).structuredContent, {
      ok: true,
    });
    assert.notEqual(await getCiphertext(db, id), stored);
  } finally {
    await first.close();
  }

  const second = await legacyClient(fetch, path);
  try {
    assert.deepEqual((await readMemo(second)).structuredContent, { md });
    // Every byte of this full-size memo expands to a six-byte JSON escape.
    const max = "\0".repeat(32 * 1024);
    assert.deepEqual((await writeMemo(second, max)).structuredContent, {
      ok: true,
    });
    assert.deepEqual((await readMemo(second)).structuredContent, { md: max });
    const stored = await getCiphertext(db, id);
    const oversized = "📒".repeat(8192) + "a";
    const rejected = await writeMemo(second, oversized);
    assert.equal(rejected.isError, true);
    assert.match(
      JSON.stringify(rejected.structuredContent),
      /32768 UTF-8 bytes/,
    );
    assert.equal(await getCiphertext(db, id), stored);
    assert.deepEqual((await writeMemo(second, "")).structuredContent, {
      ok: true,
    });
    assert.deepEqual((await readMemo(second)).structuredContent, { md: "" });
    assert.equal(Buffer.from(await getCiphertext(db, id), "base64").length, 28);
  } finally {
    await second.close();
  }
  assert.ok(!JSON.stringify(logs).includes("Observed tight liquidity"));
});

test("Agent memo access requires an authorized credential and is isolated by wallet and network", async (t) => {
  const { db, fetch, authorize, wallets } = await memoRuntime(t);
  const account = testAgentWallet();
  const otherAccount = testAgentWallet(1);
  const baseCredential = await newSigner(fetch);
  const basePath = authorize("base", account, baseCredential);
  const publicClient = await modernClient(fetch);
  const connected = await modernClient(fetch, basePath);
  const other = await modernClient(
    fetch,
    authorize("base", otherAccount, baseCredential),
  );
  const ethereum = await modernClient(
    fetch,
    authorize("ethereum", account, await newSigner(fetch, "ethereum")),
  );
  for (const client of [publicClient, connected, other, ethereum])
    t.after(() => client.close());

  const { tools } = await publicClient.listTools();
  assert.ok(!tools.some(({ name }) => ["memo", "update_memo"].includes(name)));
  await assert.rejects(() => readMemo(publicClient), /Tool memo not found/);
  await assert.rejects(
    () => writeMemo(publicClient, "public write"),
    /Tool update_memo not found/,
  );
  assert.equal(
    (await readMemo(connected, { account: otherAccount })).isError,
    true,
  );
  assert.equal(
    (await writeMemo(connected, "invalid", { chain: "ethereum", key: "fake" }))
      .isError,
    true,
  );
  assert.equal(
    (
      await fetch(
        `https://mcp.yld.cx${basePath.replace("/base/", "/ethereum/")}`,
        { method: "POST" },
      )
    ).status,
    401,
  );

  assert.deepEqual(
    (await writeMemo(connected, "Base memo")).structuredContent,
    { ok: true },
  );
  assert.deepEqual((await readMemo(other)).structuredContent, { md: "" });
  assert.deepEqual((await readMemo(ethereum)).structuredContent, { md: "" });
  assert.deepEqual(
    (await writeMemo(other, "Other wallet memo")).structuredContent,
    { ok: true },
  );
  assert.deepEqual(
    (await writeMemo(ethereum, "Ethereum memo")).structuredContent,
    { ok: true },
  );
  assert.deepEqual((await readMemo(connected)).structuredContent, {
    md: "Base memo",
  });
  assert.deepEqual((await readMemo(other)).structuredContent, {
    md: "Other wallet memo",
  });
  assert.deepEqual((await readMemo(ethereum)).structuredContent, {
    md: "Ethereum memo",
  });

  const baseId = memoId(base.id, account);
  await db
    .prepare("UPDATE memos SET md = ? WHERE id = ?")
    .bind(await getCiphertext(db, baseId), memoId(base.id, otherAccount))
    .run();
  assert.deepEqual((await readMemo(other)).structuredContent, { md: "" });
  wallets.get(`${base.id}:${account}`).clear();
  await assert.rejects(
    () => readMemo(connected),
    (error) => error.data?.status === 401,
  );
});

test("Agent memo starts empty after signer rotation or tampering and accepts writes from the current signer", async (t) => {
  const { db, fetch, authorize } = await memoRuntime(t);
  const account = testAgentWallet();
  const original = await modernClient(
    fetch,
    authorize("base", account, await newSigner(fetch)),
  );
  t.after(() => original.close());
  const id = memoId(base.id, account);

  const results = await Promise.all([
    writeMemo(original, "First concurrent write"),
    writeMemo(original, "Second concurrent write"),
  ]);
  assert.deepEqual(
    results.map(({ structuredContent }) => structuredContent),
    [{ ok: true }, { ok: true }],
  );
  const stored = await getCiphertext(db, id);
  const replacement = await modernClient(
    fetch,
    authorize("base", account, await newSigner(fetch)),
  );
  t.after(() => replacement.close());
  await assert.rejects(
    () => readMemo(original),
    (error) => error.data?.status === 401,
  );
  await assert.rejects(
    () => writeMemo(original, "Revoked write"),
    (error) => error.data?.status === 401,
  );
  assert.deepEqual((await readMemo(replacement)).structuredContent, { md: "" });
  assert.equal(await getCiphertext(db, id), stored);
  const rotated = "First memo after rotation";
  assert.deepEqual((await writeMemo(replacement, rotated)).structuredContent, {
    ok: true,
  });
  assert.deepEqual((await readMemo(replacement)).structuredContent, {
    md: rotated,
  });
  const rotatedCiphertext = await getCiphertext(db, id);
  assert.notEqual(rotatedCiphertext, stored);

  const bytes = Buffer.from(rotatedCiphertext, "base64");
  bytes[bytes.length - 1] ^= 1;
  const tampered = bytes.toString("base64");
  await db
    .prepare("UPDATE memos SET md = ? WHERE id = ?")
    .bind(tampered, id)
    .run();
  assert.deepEqual((await readMemo(replacement)).structuredContent, { md: "" });
  assert.equal(await getCiphertext(db, id), tampered);
  const recovered = "Memo replacing tampered ciphertext";
  assert.deepEqual(
    (await writeMemo(replacement, recovered)).structuredContent,
    { ok: true },
  );
  assert.deepEqual((await readMemo(replacement)).structuredContent, {
    md: recovered,
  });
});

test("the Wrangler bundle works in workerd and excludes bearer credentials from logs and caches", async () => {
  assert.deepEqual(config.observability, { enabled: false });
  assert.deepEqual(config.secrets.required, [
    "SIGNER_ENCRYPTION_KEY",
    "UNISWAP_API_KEY",
  ]);
  assert.deepEqual(
    config.ratelimits.map(({ name, simple }) => [
      name,
      simple.limit,
      simple.period,
    ]),
    [
      ["MCP_RATE_LIMIT", 60, 60],
      ["SIGNER_RATE_LIMIT", 8, 60],
      ["ACCOUNT_RATE_LIMIT", 60, 60],
      ["AUTH_FAILURE_RATE_LIMIT", 20, 60],
    ],
  );
  assert.equal(
    new Set(config.ratelimits.map(({ namespace_id }) => namespace_id)).size,
    4,
  );
  const logs = [];
  const account = testAgentWallet();
  const owners = new Set();
  const rpc = walletRpc(8453, new Map([[account, owners]]));
  const rpcUrl = "https://auth-rpc.invalid/";
  const mf = runtime({
    bindings: {
      ...config.vars,
      SIGNER_ENCRYPTION_KEY: testKey,
      RPC_URLS: JSON.stringify({ base: [rpcUrl] }),
    },
    outboundService: async (request) => {
      assert.equal(request.url, rpcUrl);
      const payload = await request.json();
      const answer = (input) => ({
        jsonrpc: "2.0",
        id: input.id,
        result: rpc(input),
      });
      return Response.json(
        Array.isArray(payload) ? payload.map(answer) : answer(payload),
      );
    },
    handleStructuredLogs: (entry) => logs.push(entry.message),
  });
  try {
    const worker = await mf.getWorker();
    const fetch = (url, init) => worker.fetch(new Request(url, init));
    const credential = await newSigner(fetch);
    owners.add(credential.address.toLowerCase());
    const path = `/base/${account}/${credential.secret}`;
    const client = await modernClient(fetch, path);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some(({ name }) => name === "execute"));
      const response = await client.callTool({
        name: "protocol",
        arguments: {},
      });
      assert.equal(response.structuredContent.name, "Yield Orders");
      const disallowed = await fetch(`https://mcp.yld.cx${path}`, {
        method: "DELETE",
      });
      assert.match(disallowed.headers.get("Cache-Control"), /no-store/);
      assert.doesNotMatch(
        await disallowed.text(),
        new RegExp(credential.secret),
      );
    } finally {
      await client.close();
    }
    assert.ok(!JSON.stringify(logs).includes(credential.secret));
  } finally {
    await mf.dispose();
  }
});

test("MCP reads prefer the private RPC and fall back to the configured public endpoint", async () => {
  const privateRpc = "https://private-rpc.invalid/";
  const publicRpc = "https://public-rpc.invalid/";
  let privateAvailable = true;
  const attempted = [];
  const mf = runtime({
    bindings: {
      ...config.vars,
      RPC_URLS: JSON.stringify({ base: [publicRpc] }),
      PRIVATE_RPC_BASE: privateRpc,
    },
    outboundService: async (request) => {
      attempted.push(request.url);
      if (request.url === privateRpc && !privateAvailable)
        return new Response(null, { status: 503 });
      const payload = await request.json();
      const balance = encodeAbiParameters(
        [{ type: "uint256" }],
        [request.url === privateRpc ? 1n : 2n],
      );
      const multicall = encodeFunctionResult({
        abi: multicall3Abi,
        functionName: "aggregate3",
        result: [{ success: true, returnData: balance }],
      });
      const answer = ({ id, method }) => {
        assert.ok(["eth_chainId", "eth_call"].includes(method));
        return {
          jsonrpc: "2.0",
          id,
          result: method === "eth_chainId" ? "0x2105" : multicall,
        };
      };
      return Response.json(
        Array.isArray(payload) ? payload.map(answer) : answer(payload),
      );
    },
  });
  try {
    const worker = await mf.getWorker();
    const client = await modernClient((url, init) =>
      worker.fetch(new Request(url, init)),
    );
    try {
      const balances = () =>
        client.callTool({
          name: "balances",
          arguments: {
            chain: "base",
            account: "0x0000000000000000000000000000000000000001",
          },
        });
      const primary = await balances();
      assert.equal(
        primary.isError ?? false,
        false,
        JSON.stringify({ primary, attempted }),
      );
      assert.equal(primary.structuredContent?.native?.raw, "1");
      assert.deepEqual(attempted, [privateRpc, privateRpc]);
      privateAvailable = false;
      attempted.length = 0;
      const fallback = await balances();
      assert.equal(
        fallback.isError ?? false,
        false,
        JSON.stringify({ fallback, attempted }),
      );
      assert.equal(fallback.structuredContent?.native?.raw, "2");
      assert.deepEqual(attempted, [
        privateRpc,
        publicRpc,
        privateRpc,
        publicRpc,
      ]);
    } finally {
      await client.close();
    }
  } finally {
    await mf.dispose();
  }
});

test("workerd routes price through loopback and metadata through the Data service binding", async () => {
  const weth = "0x4200000000000000000000000000000000000006";
  const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const publicRpc = "https://base-rpc.invalid/";
  const dataOrigin = "https://data.invalid";
  const bound = [];
  const mf = runtime({
    bindings: {
      ...config.vars,
      RPC_URLS: JSON.stringify({ base: [publicRpc] }),
      DATA_ORIGIN: dataOrigin,
      UNISWAP_API_KEY: "runtime-fixture",
    },
    serviceBindings: {
      DATA: async (request) => {
        const url = new URL(request.url);
        assert.equal(url.origin, dataOrigin);
        bound.push(url.search);
        return Response.json(
          {
            tokens: [
              {
                address: weth,
                chainId: 8453,
                symbol: "WETH",
                status: "available",
                geckoTerminal: { attributes: { price_usd: "2000" } },
              },
            ],
          },
          {
            headers: { "Cache-Control": "public, max-age=3600" },
          },
        );
      },
    },
    outboundService: async (request) => {
      const payload = await request.json();
      if (new URL(request.url).hostname === "trade-api.gateway.uniswap.org") {
        assert.equal(request.headers.get("x-api-key"), "runtime-fixture");
        assert.equal(payload.amount, "5000000000000000");
        const amount = "15000000";
        return Response.json({
          routing: "CLASSIC",
          permitData: null,
          quote: {
            chainId: 8453,
            tradeType: "EXACT_INPUT",
            swapper: payload.swapper,
            input: { token: payload.tokenIn, amount: payload.amount },
            output: {
              token: payload.tokenOut,
              amount,
              recipient: payload.swapper,
            },
            slippage: payload.slippageTolerance,
            aggregatedOutputs: [
              {
                token: payload.tokenOut,
                amount,
                minAmount: "14950000",
                recipient: payload.swapper,
                bps: 10000,
              },
            ],
          },
        });
      }
      const answer = ({ id, method, params }) => {
        const response = { id, jsonrpc: "2.0", result: "0x2105" };
        if (method === "eth_chainId") return response;
        const {
          args: [calls],
        } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
        const metadata = calls.map(({ target, callData }) => {
          const { functionName } = decodeFunctionData({
            abi: erc20Abi,
            data: callData,
          });
          const token =
            target.toLowerCase() === weth
              ? { symbol: "WETH", name: "Wrapped Ether", decimals: 18 }
              : { symbol: "USDC", name: "USD Coin", decimals: 6 };
          return {
            success: true,
            returnData: encodeFunctionResult({
              abi: erc20Abi,
              functionName,
              result: token[functionName],
            }),
          };
        });
        response.result = encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: metadata,
        });
        return response;
      };
      return Response.json(
        Array.isArray(payload) ? payload.map(answer) : answer(payload),
      );
    },
  });
  try {
    const worker = await mf.getWorker();
    const fetch = (url, init) => worker.fetch(new Request(url, init));
    const response = await fetch(
      `https://mcp.yld.cx/price?chainId=8453&tokenA=${weth}&tokenB=${usdc}`,
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(
      response.headers.get("Cache-Control"),
      "no-store, private, max-age=0",
    );
    const { baseTick } = await response.json();
    for (let i = 1; i < 60; i++)
      assert.equal((await fetch("https://mcp.yld.cx/price")).status, 400);
    const blocked = await fetch(
      `https://mcp.yld.cx/price?chainId=8453&tokenA=${weth}&tokenB=${usdc}`,
      { headers: { "X-Internal-Price": "true", "X-Reference-Price": "true" } },
    );
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("Retry-After"), "60");
    const client = await modernClient((url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("CF-Connecting-IP", "192.0.2.5");
      return fetch(url, { ...init, headers });
    });
    try {
      const result = await client.callTool({
        name: "price",
        arguments: { tokenA: usdc, tokenB: weth },
      });
      assert.equal(result.structuredContent.referencePrice, "3000");
      assert.equal(result.structuredContent.baseTick, baseTick);
      const tokens = await client.callTool({
        name: "tokens",
        arguments: { chainId: 8453, addresses: [weth] },
      });
      assert.equal(tokens.structuredContent.tokens[0].symbol, "WETH");
      const pair = `?addresses=${weth}%2C${usdc}&chainId=8453`;
      assert.ok(bound.includes(pair));
      assert.equal(bound.at(-1), `?addresses=${weth}&chainId=8453`);
    } finally {
      await client.close();
    }
  } finally {
    await mf.dispose();
  }
});

test("workerd picks the network-specific bundler before the legacy override", async () => {
  const networks = { ethereum: 1, base: 8453, robinhood: 4663 };
  const checked = [];
  const mf = runtime({
    bindings: {
      ...config.vars,
      RPC_URLS: JSON.stringify(
        Object.fromEntries(
          Object.keys(networks).map((slug) => [
            slug,
            [`https://${slug}.rpc.invalid/`],
          ]),
        ),
      ),
      BUNDLER_RPC_ETHEREUM: "https://ethereum.bundler.invalid/",
      BUNDLER_RPC_BASE: "https://base.bundler.invalid/",
      BUNDLER_RPC_ROBINHOOD: "https://robinhood.bundler.invalid/",
      BUNDLER_RPC_URL: "https://legacy.bundler.invalid/",
    },
    outboundService: async (request) => {
      const [slug, type] = new URL(request.url).hostname.split(".");
      const payload = await request.json();
      const answer = ({ id, method }) => {
        if (type === "bundler" && method === "eth_chainId") checked.push(slug);
        assert.ok(
          [
            "eth_chainId",
            "eth_supportedEntryPoints",
            "eth_getUserOperationReceipt",
            "eth_getUserOperationByHash",
          ].includes(method),
        );
        return {
          jsonrpc: "2.0",
          id,
          result:
            method === "eth_chainId"
              ? `0x${networks[slug].toString(16)}`
              : method === "eth_supportedEntryPoints"
                ? [entryPoint07Address]
                : null,
        };
      };
      return Response.json(
        Array.isArray(payload) ? payload.map(answer) : answer(payload),
      );
    },
  });
  try {
    const worker = await mf.getWorker();
    const client = await modernClient((url, init) =>
      worker.fetch(new Request(url, init)),
    );
    try {
      for (const chain of Object.keys(networks)) {
        const response = await client.callTool({
          name: "status",
          arguments: { chain, userOperationHash: `0x${"ab".repeat(32)}` },
        });
        assert.equal(
          response.isError ?? false,
          false,
          JSON.stringify(response),
        );
        assert.equal(response.structuredContent.chainId, networks[chain]);
      }
      assert.deepEqual(checked, Object.keys(networks));
    } finally {
      await client.close();
    }
  } finally {
    await mf.dispose();
  }
});
