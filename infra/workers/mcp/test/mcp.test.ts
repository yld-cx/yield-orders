import { MAX_TRANSACTION_GAS } from "@yld-cx/sdk";
import { PROTOCOL_DATA_PATH } from "@yld-cx/sdk/endpoints";
import {
  resolverDeployments,
  resolverDeploymentFor,
} from "@yld-cx/sdk/ethereum";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
  zeroHash,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";
import {
  DEFAULT_SWAP_SLIPPAGE,
  PERMIT2,
  permit2Abi,
  swapNetwork,
} from "@yld-cx/sdk/uniswap";
import { resolverAbi } from "@yld-cx/sdk/ethereum";
import { safeDeployment } from "@yld-cx/sdk/safe";
import { descriptions, Operation } from "@yld-cx/skills";
import { base, mainnet, robinhood } from "viem/chains";
import {
  entryPoint07Address,
  getUserOperationHash,
} from "viem/account-abstraction";
import { createSigner, readSigner } from "../src/credentials.ts";
import { createWorker } from "../src/index.ts";
import { validatePlan, type AgentBundler } from "../src/execution.ts";
import { mockUniswapOnFork } from "./uniswap.ts";
import {
  handlerFetch,
  legacyClient,
  modernClient,
  newSigner,
  testEnv,
  testKey,
  testAgentWallet,
  walletRpc,
} from "./client.ts";

const walletClient =
  (wallets: Map<string, Set<string>>, onOwnerRead?: () => void) =>
  (chain: Chain) =>
    createPublicClient({
      chain,
      transport: custom({
        request: async (input) =>
          walletRpc(chain.id, wallets, onOwnerRead)(input),
      }),
    });

test("official modern and legacy MCP clients discover and use the public tools", async () => {
  const skillUrl =
    "https://github.com/yld-cx/yield-orders/blob/main/skills/SKILL.md";
  const fetch = handlerFetch(createWorker());
  for (const connect of [modernClient, legacyClient]) {
    const client = await connect(fetch);
    try {
      const instructions = client.getInstructions() ?? "";
      assert.ok(instructions.includes("https://yld.cx"));
      assert.ok(
        instructions.includes("https://github.com/yld-cx/yield-orders"),
      );
      assert.ok(instructions.includes(skillUrl));
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map(({ name }) => name),
        [
          "protocol",
          "networks",
          "markets",
          "price",
          "book",
          "balances",
          "portfolio",
          "quote",
          "prepare",
          "simulate",
          "multiply",
          "flash",
          "status",
          "tokens",
          "events",
          "ticks",
        ],
      );
      const book = tools.find(({ name }) => name === "book")!;
      assert.ok(book.inputSchema.required?.includes("tokenA"));
      for (const name of ["quote", "prepare"] as const)
        assert.equal(
          tools.find((tool) => tool.name === name)?.description,
          descriptions[name],
        );
      const protocol = await client.callTool({
        name: "protocol",
        arguments: {},
      });
      const info = protocol.structuredContent as
        | { name: string; url: string; sourceUrl: string; skillUrl: string }
        | undefined;
      assert.equal(info?.name, "Yield Orders");
      assert.equal(info?.url, "https://yld.cx");
      assert.equal(info?.sourceUrl, "https://github.com/yld-cx/yield-orders");
      assert.equal(info?.skillUrl, skillUrl);
      assert.match(
        JSON.stringify(protocol.structuredContent),
        /forfeits locked Quote/,
      );
      const networks = await client.callTool({
        name: "networks",
        arguments: {},
      });
      assert.match(JSON.stringify(networks.structuredContent), /8453/);
      const invalid = await client.callTool({
        name: "book",
        arguments: { forged: 1 },
      });
      assert.equal(invalid.isError, true);
    } finally {
      await client.close();
    }
  }
});

test("signer credentials are randomized, authenticated, and rejected under a different or malformed key", async () => {
  const a = await createSigner(testKey, base.id);
  const b = await createSigner(testKey, base.id);
  assert.match(a.secret, /^v1\.[A-Za-z0-9_-]{80}$/);
  assert.notEqual(a.secret, b.secret);
  assert.equal(
    (await readSigner(testKey, a.secret, base.id)).address,
    a.address,
  );
  for (const credential of [
    a.secret.slice(0, -1),
    "v2." + a.secret.slice(3),
    "v1." + (a.secret[3] === "A" ? "B" : "A") + a.secret.slice(4),
    a.secret + "=",
  ])
    await assert.rejects(
      () => readSigner(testKey, credential, base.id),
      /Invalid credential/,
    );
  await assert.rejects(
    () => readSigner(btoa("\x00".repeat(32)), a.secret, base.id),
    /Invalid credential/,
  );
  for (const key of [
    undefined,
    "invalid",
    btoa("a".repeat(31)),
    btoa("a".repeat(33)),
  ])
    await assert.rejects(
      () => createSigner(key, base.id),
      /encryption unavailable/,
    );
});

test("Agent Wallet URLs set the tool network and reject credentials from another chain", async () => {
  const account = testAgentWallet();
  const owners = new Set<string>();
  const fetch = handlerFetch(
    createWorker({ client: walletClient(new Map([[account, owners]])) }),
  );
  for (const [slug, chain] of [
    ["ethereum", mainnet],
    ["robinhood", robinhood],
  ] as const) {
    const signer = await newSigner(fetch, slug);
    owners.clear();
    owners.add(signer.address.toLowerCase());
    assert.equal(
      (await readSigner(testKey, signer.secret, chain.id)).address,
      signer.address,
    );
    const wrongChain = await fetch(
      `https://mcp.yld.cx/base/${account}/${signer.secret}`,
      {
        method: "POST",
      },
    );
    assert.equal(wrongChain.status, 401);
    const client = await modernClient(
      fetch,
      `/${slug}/${account}/${signer.secret}`,
    );
    try {
      const { tools } = await client.listTools();
      const execute = tools.find(({ name }) => name === "execute");
      assert.ok(execute);
      assert.deepEqual(
        (execute.inputSchema.properties?.chain as { default?: string })
          ?.default,
        slug,
      );
      const response = await client.callTool({
        name: "execute",
        arguments: { chain: "base", operation: "settle", positionId: "1" },
      });
      assert.equal(response.isError, true);
      assert.match(
        JSON.stringify(response.structuredContent),
        /This Agent Wallet is connected to/,
      );
    } finally {
      await client.close();
    }
  }
});

test("legacy and modern clients execute directly with existing v1 credentials", async (t) => {
  const account = testAgentWallet();
  const weth = "0x4200000000000000000000000000000000000006";
  const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const timestamp = BigInt(Math.floor(Date.now() / 1000));
  // Keep the mock Permit2 expiration constant across hash reconciliation.
  t.mock.method(Date, "now", () => Number(timestamp) * 1000);
  const owners = new Set<string>();
  let verifications = 0;
  const read = walletClient(new Map([[account, owners]]), () => {
    verifications++;
  })(base);
  let nonce = 0n;
  let funds = 10n ** 18n;
  let simulations = 0;
  let callGasLimit = 100_000n;
  let gasLimit = MAX_TRANSACTION_GAS * 2n;
  const submissions = new Set<Hex>();
  const rpc = {
    ...read,
    getBlock: async () => ({ number: 20_000_000n, timestamp, gasLimit }),
    estimateFeesPerGas: async () => ({
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
    }),
    async multicall(input: {
      contracts: readonly { functionName: string; address: Address }[];
    }) {
      if (input.contracts[0].functionName === "getEthBalance")
        return [funds, 0n, nonce];
      if (input.contracts[0].address?.toLowerCase() === weth)
        return [10n ** 18n, 0n, [0n, 0, 0]];
      return read.multicall(input as never);
    },
    async readContract(input: Parameters<PublicClient["readContract"]>[0]) {
      if (
        input.address === safeDeployment.module &&
        input.functionName === "getOperationHash"
      )
        return zeroHash;
      const address = input.address?.toLowerCase();
      if (address === weth || address === usdc) {
        const isWeth = address === weth;
        if (input.functionName === "decimals") return isWeth ? 18 : 6;
        return isWeth ? "WETH" : "USDC";
      }
      return read.readContract(input);
    },
    async call(input: Parameters<PublicClient["call"]>[0]) {
      if (
        input.account === entryPoint07Address &&
        input.to?.toLowerCase() === account
      ) {
        simulations++;
        return { data: "0x" };
      }
      return read.call(input);
    },
  } as unknown as PublicClient;
  let loseResponse = false;
  const bundler = {
    getChainId: async () => base.id,
    getSupportedEntryPoints: async () => [entryPoint07Address],
    estimateUserOperationGas: async () => ({
      callGasLimit,
      verificationGasLimit: 50_000n,
      preVerificationGas: 21_000n,
    }),
    async getUserOperation({ hash }: { hash: Hex }) {
      if (!submissions.has(hash))
        throw Object.assign(new Error(), {
          name: "UserOperationNotFoundError",
        });
      return { entryPoint: entryPoint07Address };
    },
    async getUserOperationReceipt() {
      throw Object.assign(new Error(), {
        name: "UserOperationReceiptNotFoundError",
      });
    },
    async sendUserOperation(
      userOperation: Parameters<AgentBundler["sendUserOperation"]>[0],
    ) {
      const hash = getUserOperationHash({
        chainId: base.id,
        entryPointVersion: "0.7",
        entryPointAddress: entryPoint07Address,
        userOperation: userOperation as Parameters<
          typeof getUserOperationHash
        >[0]["userOperation"],
      });
      assert.equal(submissions.has(hash), false);
      submissions.add(hash);
      if (loseResponse) throw new Error("Lost bundler response");
      return hash;
    },
  } as unknown as AgentBundler;
  t.mock.method(
    globalThis,
    "fetch",
    mockUniswapOnFork(
      {
        simulateContract: async () => ({ result: [10_000_000n] }),
      } as unknown as PublicClient,
      globalThis.fetch,
    ),
  );
  const worker = createWorker({
    client: () => rpc,
    executionClient: rpc,
    bundler,
  });
  const env = { ...testEnv, UNISWAP_API_KEY: "local-fork" };
  const fetch = handlerFetch(worker, { ...env, EXECUTION_ENABLED: "true" });
  const signer = await newSigner(fetch);
  owners.add(signer.address.toLowerCase());
  const path = `/base/${account}/${signer.secret}`;
  const operation = {
    operation: "market_swap",
    tokenIn: weth,
    tokenOut: usdc,
    amount: "0.001",
    minAmountOut: "9",
    deadline: Number(timestamp) + 40,
  };
  for (const connect of [legacyClient, modernClient]) {
    const client = await connect(fetch, path);
    try {
      const tool = async (name: string, args: Record<string, unknown> = {}) => {
        const response = await client.callTool({ name, arguments: args });
        assert.equal(
          response.isError,
          undefined,
          JSON.stringify(response.structuredContent),
        );
        return response.structuredContent as Record<string, unknown>;
      };
      assert.equal((await tool("wallet")).broadcastingEnabled, true);
      callGasLimit = MAX_TRANSACTION_GAS - 60_000n;
      const oversized = await client.callTool({
        name: "simulate",
        arguments: operation,
      });
      assert.equal(oversized.isError, true);
      assert.match(
        JSON.stringify(oversized.structuredContent),
        /exceeds the transaction gas limit/,
      );
      callGasLimit = 100_000n;
      gasLimit = 160_000n;
      const constrained = await client.callTool({
        name: "simulate",
        arguments: operation,
      });
      assert.equal(constrained.isError, true);
      assert.match(
        JSON.stringify(constrained.structuredContent),
        /exceeds the transaction gas limit/,
      );
      gasLimit = MAX_TRANSACTION_GAS * 2n;

      const previousSimulations = simulations;
      const previousVerifications = verifications;
      const execution = await tool("execute", operation);
      assert.equal(
        execution.status,
        loseResponse ? "submission_uncertain" : "submitted",
      );
      assert.equal(execution.nonce, String(nonce));
      assert.equal(simulations, previousSimulations + 1);
      assert.ok(verifications >= previousVerifications + 2);
      const { userOperationHash } = execution;
      assert.match(String(userOperationHash), /^0x[0-9a-f]{64}$/);
      assert.equal(
        (await tool("status", { userOperationHash })).status,
        "pending",
      );
      const count = submissions.size;
      const retry = await tool("execute", {
        ...operation,
        expectedNonce: String(nonce),
      });
      assert.equal(retry.userOperationHash, userOperationHash);
      assert.equal(submissions.size, count);
      nonce++;
      const stale = await client.callTool({
        name: "execute",
        arguments: { ...operation, expectedNonce: execution.nonce },
      });
      assert.equal(stale.isError, true);
      assert.match(
        JSON.stringify(stale.structuredContent),
        /expected EntryPoint nonce changed/,
      );
      const simulation = await tool("simulate", operation);
      assert.equal(simulation.status, "simulated");
      assert.equal(
        (simulation.userOperation as { estimatedGasCostWei: string })
          .estimatedGasCostWei,
        "684000",
      );
      assert.equal(submissions.size, count);
      funds = 0n;
      const unfunded = await tool("wallet");
      assert.equal(unfunded.broadcastingEnabled, true);
      assert.equal("executionEnabled" in unfunded, false);
      const rejected = await client.callTool({
        name: "execute",
        arguments: operation,
      });
      assert.equal(rejected.isError, true);
      assert.match(
        JSON.stringify(rejected.structuredContent),
        /Fund the Agent Wallet/,
      );
      assert.equal(submissions.size, count);
      funds = 10n ** 18n;
      loseResponse = true;
    } finally {
      await client.close();
    }
  }
  const disabled = await modernClient(handlerFetch(worker, env), path);
  try {
    const wallet = await disabled.callTool({ name: "wallet", arguments: {} });
    assert.partialDeepStrictEqual(wallet.structuredContent, {
      broadcastingEnabled: false,
    });
    const execution = await disabled.callTool({
      name: "execute",
      arguments: operation,
    });
    assert.partialDeepStrictEqual(execution.structuredContent, {
      status: "preparation_only",
    });
    assert.equal(submissions.size, 2);
  } finally {
    await disabled.close();
  }
});

test("signer and authenticated MCP routes return no-store and fail closed", async () => {
  const account = testAgentWallet();
  const owners = new Set<string>();
  const worker = createWorker({
    client: walletClient(new Map([[account, owners]])),
  });
  const fetch = handlerFetch(worker);
  const signerEndpoint = "https://mcp.yld.cx/base/signer";
  const signerResponse = await fetch(signerEndpoint, {
    method: "POST",
    headers: { Origin: "https://yld.cx" },
  });
  assert.equal(signerResponse.status, 201);
  assert.match(signerResponse.headers.get("Cache-Control")!, /no-store/);
  assert.equal(
    signerResponse.headers.get("Access-Control-Allow-Origin"),
    "https://yld.cx",
  );
  const signer = await newSigner(fetch);
  owners.add(signer.address.toLowerCase());
  const path = `/base/${account}/${signer.secret}`;
  for (const unsupported of [
    "/signer",
    `/${account}/${signer.secret}`,
    `/unsupported/${account}/${signer.secret}`,
  ]) {
    const response = await fetch(`https://mcp.yld.cx${unsupported}`, {
      method: "POST",
    });
    assert.equal(response.status, 404);
    assert.match(response.headers.get("Cache-Control")!, /no-store/);
  }
  const client = await modernClient(fetch, path);
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.some(({ name }) => name === "wallet"));
    assert.ok(tools.some(({ name }) => name === "execute"));
    assert.doesNotMatch(
      JSON.stringify(tools),
      /privateKey|arbitrary calldata|addOwner/,
    );
  } finally {
    await client.close();
  }
  const invalid = await fetch(
    `https://mcp.yld.cx/base/${account}/v1.${"A".repeat(80)}`,
    { method: "POST" },
  );
  assert.equal(invalid.status, 401);
  assert.match(invalid.headers.get("Cache-Control")!, /no-store/);
  assert.equal(
    (
      await handlerFetch(worker, { ...testEnv, SIGNER_ENCRYPTION_KEY: "" })(
        signerEndpoint,
        { method: "POST" },
      )
    ).status,
    503,
  );
  assert.equal(
    (
      await fetch(signerEndpoint, {
        method: "POST",
        headers: { Origin: "https://attacker.invalid" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${signerEndpoint}?secret=ignored`, {
        method: "POST",
      })
    ).status,
    400,
  );
  const limited = await handlerFetch(worker, {
    ...testEnv,
    SIGNER_RATE_LIMIT: { limit: async () => ({ success: false }) },
  })(signerEndpoint, { method: "POST" });
  assert.equal(limited.status, 429);
});

test("execution firewall rejects arbitrary transfers, unsupported targets, and unlisted assets", () => {
  const deployment = "0x0000000000000000000000000000000000000001";
  const account: Address = "0x0000000000000000000000000000000000000002";
  const asset = {
    address: "0x0000000000000000000000000000000000000003" as Address,
    symbol: "X",
    name: "X",
    decimals: 18,
    listed: true,
  };
  const quote = {
    ...asset,
    address: "0x0000000000000000000000000000000000000004" as Address,
  };
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [zeroAddress, 1n],
  });
  const make = (to: Address, listed = true) => ({
    plan: { chainId: 8453, account, calls: [{ to, data, value: "0" }] },
    operation: "swap" as const,
    blockNumber: "1",
    timestamp: "1",
    execution: {
      atomicBatchRecommended: true,
      approvalCalls: 0,
      protocolCallsAtomic: true as const,
      steps: [],
    },
    market: { asset: { ...asset, listed }, quote },
    details: null,
  });
  assert.throws(
    () => validatePlan(make(asset.address), account, deployment, base.id),
    /validation/,
  );
  assert.throws(
    () => validatePlan(make(deployment, false), account, deployment, base.id),
    /validation/,
  );
  assert.throws(() =>
    validatePlan(make(deployment), account, deployment, base.id),
  );
});

test("public and authenticated data tools share queries, results and errors with Skills", async () => {
  const dataOrigin = "https://data.test";
  const account = testAgentWallet();
  const owners = new Set<string>();
  const requests: URL[] = [];
  const fetch = handlerFetch(
    createWorker({ client: walletClient(new Map([[account, owners]])) }),
    {
      ...testEnv,
      DATA_ORIGIN: dataOrigin,
      DATA: {
        async fetch(input: Request) {
          const url = new URL(input.url);
          requests.push(url);
          if (url.pathname === `${PROTOCOL_DATA_PATH}/ticks`)
            return Response.json({
              ticks: [],
              page: 0,
              limit: 8,
              total: 0,
              totalPages: 0,
            });
          if (
            url.pathname === `${PROTOCOL_DATA_PATH}/events` &&
            url.searchParams.has("cursor")
          )
            return Response.json(
              { error: "Invalid cursor for these filters" },
              { status: 400 },
            );
          return Response.json({ nextCursor: "next", events: [], tokens: [] });
        },
      } as unknown as Fetcher,
    },
  );
  const client = await modernClient(fetch);
  const signer = await newSigner(fetch);
  owners.add(signer.address.toLowerCase());
  const agent = await modernClient(fetch, `/base/${account}/${signer.secret}`);
  try {
    const owner = "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefabcd";
    const tokens = await client.callTool({
      name: "tokens",
      arguments: {
        chainId: 8453,
        addresses: [owner, owner.toLowerCase()],
      },
    });
    assert.equal(tokens.isError, undefined);
    assert.equal(requests[0].origin, dataOrigin);
    assert.equal(requests[0].pathname, "/tokens");
    assert.equal(
      requests[0].searchParams.get("addresses"),
      owner.toLowerCase(),
    );
    const events = await client.callTool({
      name: "events",
      arguments: {
        chainId: 8453,
        owner,
        eventNames: ["Withdrawn", "Supplied"],
        cursor: "0xScopedCursor",
      },
    });
    assert.equal(events.isError, true);
    assert.equal(requests[1].origin, dataOrigin);
    assert.match(JSON.stringify(events.structuredContent), /Invalid cursor/);
    assert.equal(
      requests[1].search,
      "?chainId=8453&cursor=0xScopedCursor&eventNames=Supplied%2CWithdrawn&owner=" +
        owner.toLowerCase(),
    );
    for (const connection of [client, agent]) {
      const ticks = await connection.callTool({
        name: "ticks",
        arguments: {
          chainIds: [8453, 1],
          asset: owner,
          groupBy: "market",
          limit: 8,
        },
      });
      assert.deepEqual(ticks.structuredContent, {
        ticks: [],
        page: 0,
        limit: 8,
        total: 0,
        totalPages: 0,
      });
      assert.equal(
        requests.at(-1)?.search,
        `?asset=${owner.toLowerCase()}&chainIds=1%2C8453&groupBy=market&limit=8&order=asc&page=0&sort=priceX128`,
      );
    }
  } finally {
    await Promise.all([client.close(), agent.close()]);
  }
});

test("public price URLs normalize ordering and unavailable prices are uncached", async () => {
  const worker = createWorker({
    client: () => ({ getChainId: async () => 8453 }) as never,
  });
  const fetch = handlerFetch(worker);
  const a = "0x4200000000000000000000000000000000000006";
  const b = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const price = await fetch(
    `https://mcp.yld.cx/price?tokenB=${a}&chainId=8453&tokenA=${b}`,
  );
  assert.equal(price.status, 308);
  assert.equal(
    price.headers.get("Location"),
    `/price?chainId=8453&tokenA=${a}&tokenB=${b}`,
  );
  assert.match(price.headers.get("Cache-Control")!, /no-store/);
  const missing = await fetch(
    "https://mcp.yld.cx" + price.headers.get("Location"),
  );
  assert.equal(missing.status, 503);
  assert.match(missing.headers.get("Cache-Control")!, /no-store/);
});

test("market execution validates recipient, approved token, exact input, minimum and deadline", () => {
  const account: Address = "0x0000000000000000000000000000000000000015";
  const deployment: Address = "0x0000000000000000000000000000000000000123";
  const router = swapNetwork(8453).router;
  const asset = {
    address: "0x4200000000000000000000000000000000000006" as Address,
    decimals: 18,
    name: "WETH",
    symbol: "WETH",
    listed: true,
  };
  const quote = {
    address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as Address,
    decimals: 6,
    name: "USDC",
    symbol: "USDC",
    listed: true,
  };
  const deadline = Math.floor(Date.now() / 1000) + 90;
  const amount = { token: asset, raw: "1000", amount: "0.000000000000001" };
  const routerAbi = parseAbi([
    "function execute(bytes commands,bytes[] inputs,uint256 deadline) payable",
  ]);
  const swapParams = parseAbiParameters(
    "address,uint256,uint256,address[],bool,uint256[]",
  );
  const make = ({
    recipient = account,
    inAmount = 1000n,
    minimum = 9950n,
    quotedMinimum = 9950n,
    slippage = DEFAULT_SWAP_SLIPPAGE,
    expiry = deadline,
    commands = "0x08" as Hex,
    approvalToken = asset.address,
  }: {
    recipient?: Address;
    inAmount?: bigint;
    minimum?: bigint;
    quotedMinimum?: bigint;
    slippage?: number;
    expiry?: number;
    commands?: Hex;
    approvalToken?: Address;
  } = {}) => ({
    plan: {
      chainId: 8453,
      account,
      calls: [
        {
          to: approvalToken,
          value: "0",
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: "approve",
            args: [PERMIT2, 1000n],
          }),
        },
        {
          to: router,
          value: "0",
          data: encodeFunctionData({
            abi: routerAbi,
            functionName: "execute",
            args: [
              commands,
              [
                encodeAbiParameters(swapParams, [
                  recipient,
                  inAmount,
                  minimum,
                  [asset.address, quote.address],
                  true,
                  [],
                ]),
              ],
              BigInt(expiry),
            ],
          }),
        },
      ],
    },
    inputs: { required: amount, approvalCap: amount },
    market: { asset, quote },
    operation: Operation.MarketSwap,
    blockNumber: "1",
    timestamp: "1",
    expiresAt: Date.now() + 30_000,
    execution: {
      atomicBatchRecommended: true,
      protocolCallsAtomic: true,
      approvalCalls: 1,
      steps: [],
    },
    details: {
      amountIn: "1000",
      minimumAmountOut: String(quotedMinimum),
      estimatedAmountOut: "10000",
      slippage,
      deadline,
    },
  });
  assert.ok(validatePlan(make(), account, deployment, base.id));
  const custom = make({ slippage: 0.75, minimum: 9925n, quotedMinimum: 9925n });
  assert.ok(validatePlan(custom, account, deployment, base.id, 0.75));
  assert.throws(
    () => validatePlan(custom, account, deployment, base.id),
    /validation/,
  );
  assert.throws(
    () =>
      validatePlan(
        make({ minimum: 9949n, quotedMinimum: 9949n }),
        account,
        deployment,
        base.id,
      ),
    /Unknown Universal Router swap/,
  );
  assert.throws(
    () => validatePlan(make(), account, deployment, mainnet.id),
    /validation/,
  );
  for (const change of [
    { recipient: deployment },
    { inAmount: 1001n },
    { minimum: 9949n },
    { expiry: deadline - 1 },
    { commands: "0x0b" as Hex },
    { approvalToken: quote.address },
  ])
    assert.throws(() =>
      validatePlan(make(change), account, deployment, base.id),
    );

  const v4Params = parseAbiParameters(
    "((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,uint256 minHopPriceX36,bytes hookData) swap",
  );
  const bundleParams = parseAbiParameters("bytes,bytes[]");
  const settleParams = parseAbiParameters("address,uint256,bool");
  const takeParams = parseAbiParameters("address,address,uint256");
  const v4 = ({
    split = false,
    payer = true,
    recipient = account,
    settlementToken = asset.address,
    permitAmount = 1000n,
    permit = true,
    actions = "0x060b0e" as Hex,
    minimum = split ? 4975n : 9950n,
  }: {
    split?: boolean;
    payer?: boolean;
    recipient?: Address;
    settlementToken?: Address;
    permitAmount?: bigint;
    permit?: boolean;
    actions?: Hex;
    minimum?: bigint;
  } = {}) => {
    const plan = make();
    const input = split ? 500n : 1000n;
    const encoded = encodeAbiParameters(bundleParams, [
      actions,
      [
        encodeAbiParameters(v4Params, [
          {
            poolKey: {
              currency0: asset.address,
              currency1: quote.address,
              fee: 0x800000,
              tickSpacing: 100,
              hooks: deployment,
            },
            zeroForOne: true,
            amountIn: input,
            amountOutMinimum: minimum,
            minHopPriceX36: 0n,
            hookData: "0x1234",
          },
        ]),
        encodeAbiParameters(settleParams, [settlementToken, 0n, payer]),
        encodeAbiParameters(takeParams, [quote.address, recipient, 0n]),
      ],
    ]);
    const refund = encodeAbiParameters(takeParams, [zeroAddress, account, 0n]);
    const v2 = encodeAbiParameters(swapParams, [
      account,
      500n,
      4975n,
      [asset.address, quote.address],
      true,
      [],
    ]);
    const routerCall = plan.plan.calls.at(-1)!;
    routerCall.data = encodeFunctionData({
      abi: routerAbi,
      functionName: "execute",
      args: [
        split ? "0x081004" : "0x1004",
        split ? [v2, encoded, refund] : [encoded, refund],
        BigInt(deadline),
      ],
    });
    if (permit) {
      plan.plan.calls.splice(-1, 0, {
        to: PERMIT2,
        value: "0",
        data: encodeFunctionData({
          abi: permit2Abi,
          functionName: "approve",
          args: [
            asset.address,
            router,
            permitAmount,
            Math.ceil(plan.expiresAt / 1000),
          ],
        }),
      });
      plan.execution.approvalCalls++;
    }
    return plan;
  };
  assert.ok(validatePlan(v4(), account, deployment, base.id));
  assert.ok(validatePlan(v4({ split: true }), account, deployment, base.id));
  for (const change of [
    { payer: false },
    { recipient: deployment },
    { settlementToken: quote.address },
    { actions: "0x080b0e" as Hex },
    { permit: false },
    { permitAmount: 1001n },
    { minimum: 9949n },
    { split: true, minimum: 4974n },
  ])
    assert.throws(() => validatePlan(v4(change), account, deployment, base.id));
});

test("Resolver validation uses the network deployment and rejects a different profit recipient", (t) => {
  const chain = resolverDeployments.chains[8453];
  const original = { ...chain };
  Object.assign(chain, { deploymentBlock: 1 });
  t.after(() => Object.assign(chain, original));
  const account: Address = "0x0000000000000000000000000000000000000020";
  const other: Address = "0x0000000000000000000000000000000000000030";
  const token = {
    address: other,
    decimals: 6,
    name: "Token",
    symbol: "T",
    listed: true,
  };
  const expiresAt = Date.now() + 20_000;
  const deployment = resolverDeploymentFor(base.id);
  assert.ok(deployment);
  assert.equal(resolverDeploymentFor(mainnet.id), undefined);
  const make = (recipient: Address, chainId: number = base.id) => ({
    plan: {
      chainId,
      account,
      calls: [
        {
          to: deployment.resolver,
          value: "0",
          data: encodeFunctionData({
            abi: resolverAbi,
            functionName: "execute",
            args: [
              [
                {
                  tickId: 1n,
                  amount: 100n,
                  flashAmount: 100n,
                  flashToken: token.address,
                  deadline: BigInt(Math.ceil(expiresAt / 1000)),
                  preSwapData: "0x",
                  postSwapData: "0x1234",
                },
              ],
              recipient,
            ],
          }),
        },
      ],
    },
    operation: Operation.Resolve,
    blockNumber: "1",
    timestamp: "1",
    expiresAt,
    resolverProfit: {
      grossUsd: "100",
      minimumNetUsd: "0",
      gasUnitUsd: "1",
      bitmap: "1",
      simulationGas: "3000000",
    },
    market: { asset: token, quote: token },
    execution: {
      atomicBatchRecommended: false,
      protocolCallsAtomic: false,
      approvalCalls: 0,
      steps: [],
    },
    details: {},
  });
  assert.ok(validatePlan(make(account), account, other, base.id));
  assert.throws(
    () => validatePlan(make(other), account, other, base.id),
    /validation/,
  );
  assert.throws(
    () => validatePlan(make(account, mainnet.id), account, other, mainnet.id),
    /validation/,
  );
});
