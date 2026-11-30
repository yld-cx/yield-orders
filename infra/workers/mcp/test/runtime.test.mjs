import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { entryPoint07Address } from "viem/account-abstraction";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { experimental_readRawConfig } from "wrangler";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  erc20Abi,
  multicall3Abi,
} from "viem";
import {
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
      ratelimits: Object.fromEntries(
        config.ratelimits.map(({ name, ...limit }) => [name, limit]),
      ),
      bindings: { ...config.vars, SIGNER_ENCRYPTION_KEY: testKey },
      ...options,
    }),
  );
}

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
