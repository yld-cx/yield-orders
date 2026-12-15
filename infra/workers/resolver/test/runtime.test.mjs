import { PROTOCOL_DATA_PATH } from "@yld-cx/sdk/endpoints";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { experimental_readRawConfig } from "wrangler";
import { resolverDeployments as manifest } from "@yld-cx/sdk/ethereum";
import { getNetwork } from "@yld-cx/sdk/ethereum";

const config = experimental_readRawConfig({
  config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
}).rawConfig;
const baseDeployed = manifest.chains[8453].deploymentBlock != null;
function runtime(vars = {}, options = {}) {
  return new Miniflare(
    convertV4MiniflareOptions({
      name: "resolver",
      modules: true,
      scriptPath: fileURLToPath(new URL("../dist/index.js", import.meta.url)),
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      serviceBindings: { DATA: async () => Response.json({ ticks: [] }) },
      bindings: { ...config.vars, ...vars },
      ...options,
    }),
  );
}

test("packaged cron reads an empty index through its Data binding and exposes no HTTP execution endpoint", async () => {
  const methods = [];
  const discovery = [];
  const mf = runtime(
    { DRY_RUN: "true" },
    {
      serviceBindings: {
        DATA: async (request) => {
          discovery.push(request.url);
          return Response.json({ ticks: [] });
        },
      },
      outboundService: async (request) => {
        const body = await request.json();
        methods.push(...body.map(({ method }) => method));
        return Response.json(
          body.map(({ id }) => ({ id, jsonrpc: "2.0", result: "0x2105" })),
        );
      },
    },
  );
  try {
    const worker = await mf.getWorker();
    assert.equal(
      (await worker.scheduled({ cron: config.triggers.crons[0] })).outcome,
      "ok",
    );
    assert.equal(
      (await worker.fetch("https://resolver.test/base", { method: "POST" }))
        .status,
      404,
    );
    assert.deepEqual(methods, baseDeployed ? ["eth_chainId"] : []);
    assert.deepEqual(
      discovery.map((url) => new URL(url).pathname),
      baseDeployed ? [`${PROTOCOL_DATA_PATH}/ticks`] : [],
    );
  } finally {
    await mf.dispose();
  }
});

test(
  "packaged cron logs provider failures without emitting private credentials",
  { skip: !baseDeployed && "Base Resolver deployment required" },
  async () => {
    const rpc =
      "https://provider.test/v2/runtime-rpc-secret?key=runtime-query-secret";
    const publicRpc = "https://public.test/";
    const apiKey = "runtime-api-secret";
    const logs = [];
    const requests = [];
    const mf = runtime(
      {
        DRY_RUN: "true",
        PRIVATE_RPC_BASE: rpc,
        UNISWAP_API_KEY: apiKey,
        RPC_URLS: JSON.stringify({ base: [publicRpc] }),
      },
      {
        serviceBindings: {
          DATA: async () =>
            Response.json({
              ticks: [
                {
                  chainId: 8453,
                  tickId: "1",
                  asset: "0x1111111111111111111111111111111111111111",
                  quote: "0x2222222222222222222222222222222222222222",
                  priceX128: "1",
                  availableSupply: "1",
                  active: true,
                },
              ],
            }),
        },
        handleStructuredLogs: (entry) => logs.push(entry.message),
        outboundService: async (request) => {
          requests.push(request.url);
          return new Response(
            `Upstream unavailable ${rpc} runtime-query-secret ${apiKey}`,
            { status: 503 },
          );
        },
      },
    );
    try {
      const worker = await mf.getWorker();
      assert.equal(
        (await worker.scheduled({ cron: config.triggers.crons[0] })).outcome,
        "ok",
      );
      assert.deepEqual(requests, [rpc, publicRpc, rpc, publicRpc]);
      const failures = logs
        .filter((line) => line.includes("resolver_chain_failed"))
        .map(JSON.parse);
      assert.equal(failures.length, 1);
      assert.equal(failures[0].status, 503);
      assert.equal(failures[0].stage, "rpc_chain_check");
      const endpoints = logs
        .filter((line) => line.includes("resolver_rpc_endpoint_error"))
        .map(JSON.parse);
      assert.deepEqual(
        endpoints.map((entry) => entry.hostname),
        ["provider.test", "public.test", "provider.test", "public.test"],
      );
      assert.ok(
        endpoints.every(
          (entry) =>
            entry.network === "base" &&
            entry.method === "eth_chainId" &&
            entry.name === "HttpRequestError" &&
            entry.status === 503,
        ),
      );
      for (const secret of [
        rpc,
        "runtime-rpc-secret",
        "runtime-query-secret",
        apiKey,
      ])
        assert.ok(!JSON.stringify(logs).includes(secret));
    } finally {
      await mf.dispose();
    }
  },
);

test("enabled packaged cron skips chains without a Resolver deployment block", async (t) => {
  const disabled = Object.entries(manifest.chains).find(
    ([, chain]) => chain.deploymentBlock == null,
  );
  if (!disabled) return t.skip("All supported chains have deployed resolvers");
  const chain = getNetwork(`eip155:${disabled[0]}`).slug;
  const mf = runtime({ NETWORKS: JSON.stringify([chain]) });
  try {
    const worker = await mf.getWorker();
    assert.equal(
      (await worker.scheduled({ cron: config.triggers.crons[0] })).outcome,
      "ok",
    );
  } finally {
    await mf.dispose();
  }
});
