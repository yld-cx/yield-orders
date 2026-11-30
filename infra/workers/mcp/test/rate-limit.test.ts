import assert from "node:assert/strict";
import test from "node:test";
import { createPublicClient, custom } from "viem";
import { createSigner } from "../src/credentials.ts";
import { createWorker } from "../src/index.ts";
import {
  handlerFetch,
  modernClient,
  testEnv,
  testKey,
  testAgentWallet,
  walletRpc,
} from "./client.ts";

const ip = "192.0.2.1";
const otherIp = "192.0.2.2";
const firstWallet = testAgentWallet();
const secondWallet = testAgentWallet(1);
const firstKey = `8453:${firstWallet}`;
const pricePath =
  "/price?chainId=8453&tokenA=0x4200000000000000000000000000000000000006&tokenB=0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

function bucket(max: number) {
  const hits = new Map<string, number>();
  return {
    hits,
    async limit({ key }: { key: string }) {
      const count = (hits.get(key) ?? 0) + 1;
      hits.set(key, count);
      return { success: count <= max };
    },
  };
}

function harness() {
  const publicBucket = bucket(60);
  const signerBucket = bucket(8);
  const accountBucket = bucket(60);
  const failureBucket = bucket(20);
  const wallets = new Map<string, Set<string>>([
    [firstWallet, new Set()],
    [secondWallet, new Set()],
  ]);
  let ownerReads = 0;
  const worker = createWorker({
    client: (chain) => {
      const rpc = walletRpc(chain.id, wallets, () => ownerReads++);
      return createPublicClient({
        chain,
        transport: custom({ request: async (input) => rpc(input) }),
      });
    },
  });
  const fetch = handlerFetch(worker, {
    ...testEnv,
    MCP_RATE_LIMIT: publicBucket,
    SIGNER_RATE_LIMIT: signerBucket,
    ACCOUNT_RATE_LIMIT: accountBucket,
    AUTH_FAILURE_RATE_LIMIT: failureBucket,
  });
  const request = (
    path: string,
    address = ip,
    headers?: Record<string, string>,
  ) =>
    fetch(`https://mcp.yld.cx${path}`, {
      method: path.startsWith("/price") ? "GET" : "POST",
      headers: { "CF-Connecting-IP": address, ...headers },
    });
  const initialize = (path: string, address = ip) =>
    fetch(`https://mcp.yld.cx${path}`, {
      method: "POST",
      headers: {
        "CF-Connecting-IP": address,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "rate-test", version: "1.0.0" },
        },
      }),
    });
  return {
    fetch,
    request,
    initialize,
    wallets,
    publicBucket,
    signerBucket,
    accountBucket,
    failureBucket,
    ownerReads: () => ownerReads,
  };
}

test("public IP quota is shared with /price and independent of wallet and signer quotas", async () => {
  const h = harness();
  for (let i = 0; i < 60; i++)
    assert.equal((await h.initialize("/")).status, 200);
  const limited = await h.request(pricePath, ip, {
    "X-Internal-Price": "true",
    "X-Reference-Price": "true",
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
  assert.match(await limited.text(), /Public MCP rate limit/);
  assert.equal((await h.initialize("/", otherIp)).status, 200);

  const first = await createSigner(testKey, 8453);
  const second = await createSigner(testKey, 8453);
  const other = await createSigner(testKey, 8453);
  const ethereum = await createSigner(testKey, 1);
  h.wallets.get(firstWallet)!.add(first.address.toLowerCase());
  h.wallets.set(`1:${firstWallet}`, new Set([ethereum.address.toLowerCase()]));
  h.wallets.get(secondWallet)!.add(other.address.toLowerCase());
  const firstPath = `/base/${firstWallet}/${first.secret}`;
  const secondPath = `/base/0x${firstWallet.slice(2).toUpperCase()}/${second.secret}`;
  for (let i = 0; i < 30; i++)
    assert.equal((await h.initialize(firstPath)).status, 200);
  h.wallets.set(firstWallet, new Set([second.address.toLowerCase()]));
  for (let i = 0; i < 30; i++)
    assert.equal((await h.initialize(secondPath)).status, 200);
  assert.equal(h.accountBucket.hits.get(firstKey), 60);
  assert.equal((await h.initialize(secondPath, otherIp)).status, 429);
  assert.equal(
    (await h.initialize(`/base/${secondWallet}/${other.secret}`)).status,
    200,
  );
  assert.equal(
    (await h.initialize(`/ethereum/${firstWallet}/${ethereum.secret}`)).status,
    200,
  );
  assert.equal(h.accountBucket.hits.get(`8453:${secondWallet}`), 1);
  assert.equal(h.accountBucket.hits.get(`1:${firstWallet}`), 1);
  assert.deepEqual(
    [...h.publicBucket.hits],
    [
      [ip, 61],
      [otherIp, 1],
    ],
  );

  for (let i = 0; i < 8; i++)
    assert.equal((await h.request("/base/signer")).status, 201);
  assert.equal((await h.request("/ethereum/signer")).status, 429);
  assert.equal((await h.request("/base/signer", otherIp)).status, 201);
});

test("bad credentials and revoked owners never consume wallet quota and cold auth RPC is bounded", async () => {
  const h = harness();
  const signer = await createSigner(testKey, 8453);
  const valid = `/base/${firstWallet}/${signer.secret}`;
  const notOwner = `/base/${secondWallet}/${signer.secret}`;
  const bad = `/base/${firstWallet}/v1.${"A".repeat(80)}`;
  const owners = h.wallets.get(firstWallet)!;
  owners.add(signer.address.toLowerCase());
  assert.equal((await h.initialize(valid)).status, 200);
  const client = await modernClient(h.fetch, valid);
  try {
    const before = h.ownerReads();
    const wallet = await client.callTool({ name: "wallet", arguments: {} });
    assert.equal(wallet.isError, undefined);
    assert.equal(h.ownerReads(), before + 1);
  } finally {
    await client.close();
  }
  const granted = h.accountBucket.hits.get(firstKey);
  owners.clear();
  assert.equal((await h.request(valid)).status, 401);
  assert.equal(h.accountBucket.hits.get(firstKey), granted);
  for (let i = 0; i < 19; i++) assert.equal((await h.request(bad)).status, 401);
  const rejected = await h.request(bad);
  assert.equal(rejected.status, 429);
  assert.equal(rejected.headers.get("Retry-After"), "60");
  assert.match(await rejected.text(), /Authentication failure rate limit/);

  const before = h.ownerReads();
  for (let i = 0; i < 20; i++)
    assert.equal((await h.request(notOwner, otherIp)).status, 401);
  const cold = await h.request(notOwner, otherIp);
  assert.equal(cold.status, 429);
  assert.match(await cold.text(), /Authentication check rate limit/);
  assert.equal(h.ownerReads(), before + 20);
  assert.equal(h.accountBucket.hits.has(`8453:${secondWallet}`), false);
  assert.equal(h.publicBucket.hits.size, 0);
});
