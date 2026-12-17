import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  parseAbi,
  parseEther,
  parseEventLogs,
  parseUnits,
  zeroAddress,
  type Address,
  type EIP1193RequestFn,
  type Hex,
  type PublicClient,
} from "viem";
import { base, mainnet, robinhood } from "viem/chains";
import {
  assertSafeExecution,
  deployAgentWallet,
  discoverAgentWallets,
  predictAgentWallet,
  safeAgentSigner,
  safeEntryPointDeposit,
  safeNativeDeposit,
  safeOwnerChange,
  safeOwnerExecution,
  safeUserOperationData,
  safeUserOperationNonce,
  safeWithdrawDeposit,
  signSafeUserOperation,
  verifySafeWallet,
} from "@yld-cx/sdk/safe";
import {
  entryPoint07Abi,
  entryPoint07Address,
  toPackedUserOperation,
} from "viem/account-abstraction";
import { MAX_TRANSACTION_GAS } from "@yld-cx/sdk";
import { readSigner } from "../src/credentials.ts";
import { DATA_SUFFIX, getNetwork, swapAssetOut } from "@yld-cx/sdk/ethereum";
import {
  commandInputs,
  createSkills,
  resolverDeploymentFor,
} from "@yld-cx/skills";
import { broadcastExecution, simulateExecution } from "../src/execution.ts";
import { forkBundler } from "./bundler.ts";
import { mockUniswapOnFork } from "./uniswap.ts";
import { createWorker } from "../src/index.ts";
import {
  handlerFetch,
  legacyClient,
  modernClient,
  newSigner,
  testEnv,
} from "./client.ts";

const forkUrl = process.env.YLD_FORK_RPC_URL;
const uniswapApiKey = process.env.UNISWAP_API_KEY?.trim();
const weth = "0x4200000000000000000000000000000000000006";
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const mintAbi = parseAbi([
  "function deposit() payable",
  "function masterMinter() view returns (address)",
  "function configureMinter(address minter, uint256 allowance) returns (bool)",
  "function mint(address to, uint256 amount) returns (bool)",
]);

type Client = Awaited<ReturnType<typeof modernClient | typeof legacyClient>>;
type Call = { to: Address; value: bigint; data: Hex };
type Plan = {
  chainId: number;
  dataSuffix?: Hex;
  account: Address;
  calls: { to: Address; value: string; data: Hex }[];
};

function forkMetadata(request: unknown) {
  return (
    request as EIP1193RequestFn<
      [
        {
          Method: "hardhat_metadata";
          Parameters: [];
          ReturnType: { forkedNetwork?: { chainId: number } };
        },
      ]
    >
  )({ method: "hardhat_metadata", params: [] });
}

function obj<T>(value: unknown) {
  return value as T;
}

async function tool<T>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const answer = await client.callTool({ name, arguments: args });
  assert.equal(
    answer.isError ?? false,
    false,
    JSON.stringify(answer.structuredContent ?? answer.content),
  );
  assert.ok(answer.structuredContent);
  return obj<T>(answer.structuredContent);
}

test(
  "Base fork: official MCP client executes the protocol and three independent Safe Agent Wallet lifecycles",
  {
    skip: !forkUrl && "Set YLD_FORK_RPC_URL",
    timeout: 180_000,
  },
  async (t) => {
    const url = new URL(forkUrl!);
    assert.equal(url.protocol, "http:");
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    const transport = http(url.toString(), { retryCount: 0 });
    const rpc = createPublicClient({ chain: base, transport, cacheTime: 0 });
    const local = createTestClient({ chain: base, mode: "hardhat", transport });
    const wallet = createWalletClient({ chain: base, transport });
    const metadata = await forkMetadata(local.request);
    assert.equal(metadata.forkedNetwork?.chainId, base.id);
    assert.equal(await rpc.getChainId(), base.id);
    const snapshot = await local.snapshot();
    t.after(() => local.revert({ id: snapshot }));
    const [owner, outsider] = (await wallet.getAddresses()).map((address) =>
      getAddress(address),
    );
    const call = (to: Address, data: Hex, value = 0n): Call => ({
      to,
      data,
      value,
    });
    async function send(account: Address, transfer: Call) {
      const hash = await wallet.sendTransaction({ account, ...transfer });
      assert.equal(
        (await rpc.waitForTransactionReceipt({ hash })).status,
        "success",
      );
      return hash;
    }
    const main = predictAgentWallet(owner, 0);
    await send(owner, deployAgentWallet(owner, 0));
    async function sendAsMain(calls: readonly Call[]) {
      const hash = await send(owner, safeOwnerExecution(main, owner, calls));
      assertSafeExecution(await rpc.getTransactionReceipt({ hash }), main);
      return hash;
    }
    const subs: Address[] = [];
    for (const index of [0, 2, 4]) {
      const address = predictAgentWallet(main, index);
      await sendAsMain([deployAgentWallet(main, index)]);
      assert.deepEqual(
        (await verifySafeWallet(rpc as PublicClient, address, base.id)).owners,
        [main],
      );
      subs.push(address);
    }
    const discovered = await discoverAgentWallets(
      rpc as PublicClient,
      main,
      base.id,
    );
    assert.deepEqual(
      discovered.wallets.map(({ address }) => address),
      subs,
    );
    assert.equal(discovered.next?.index, 1);

    async function changeSigner(sub: Address, next: Address | null) {
      const { owners } = await verifySafeWallet(
        rpc as PublicClient,
        sub,
        base.id,
      );
      const hash = await sendAsMain([
        safeOwnerExecution(sub, main, safeOwnerChange(sub, main, owners, next)),
      ]);
      const receipt = await rpc.getTransactionReceipt({ hash });
      assertSafeExecution(receipt, sub);
      const verified = await verifySafeWallet(
        rpc as PublicClient,
        sub,
        base.id,
      );
      assert.equal(safeAgentSigner(verified.owners, main), next);
    }

    const testBundler = forkBundler(
      rpc as PublicClient,
      base,
      owner,
      async (to, data) => {
        const hash = await wallet.sendTransaction({
          account: owner,
          to,
          data,
          gas: MAX_TRANSACTION_GAS,
        });
        const receipt = await rpc.waitForTransactionReceipt({ hash });
        assert.equal(receipt.status, "success");
        return hash;
      },
    );
    const upstream = globalThis.fetch;
    let v4Routes = 0;
    let customHookRoutes = 0;
    const fetchV4: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== "https://trade-api.gateway.uniswap.org")
        return upstream(input, init);
      if (url.pathname.endsWith("/quote")) {
        const body = JSON.parse(String(init?.body));
        return upstream(input, {
          ...init,
          body: JSON.stringify({ ...body, protocols: ["V4"] }),
        });
      }
      const response = await upstream(input, init);
      if (response.ok && url.pathname.endsWith("/swap")) {
        const route = (await response.clone().json()) as {
          swap: { data: Hex };
        };
        const {
          args: [commands],
        } = decodeFunctionData({
          abi: parseAbi(["function execute(bytes,bytes[],uint256) payable"]),
          data: route.swap.data,
        });
        assert.ok(commands.slice(2).match(/../g)?.includes("10"));
        v4Routes++;
        const request = JSON.parse(String(init?.body)) as {
          quote: { route: { hooks?: Address }[][] };
        };
        if (
          request.quote.route
            .flat()
            .some(({ hooks }) => hooks && hooks.toLowerCase() !== zeroAddress)
        )
          customHookRoutes++;
      }
      return response;
    };
    t.mock.method(
      globalThis,
      "fetch",
      uniswapApiKey
        ? fetchV4
        : mockUniswapOnFork(rpc as PublicClient, upstream),
    );
    const mockWorker = createWorker({
      client: () => rpc as PublicClient,
      executionClient: rpc as PublicClient,
      bundler: testBundler.bundler,
    });
    const fetch = handlerFetch(mockWorker, {
      ...testEnv,
      EXECUTION_ENABLED: "true",
      UNISWAP_API_KEY: uniswapApiKey ?? "local-fork",
    });
    const clients: Client[] = [];
    t.after(async () => {
      await Promise.all(clients.map((client) => client.close()));
    });
    const connect = async (
      path = "/",
      protocol: typeof modernClient | typeof legacyClient = modernClient,
    ) => {
      const client = await protocol(fetch, path);
      clients.push(client);
      return client;
    };

    const publicClient = await connect();
    assert.equal(
      (await tool<{ name: string }>(publicClient, "protocol")).name,
      "Yield Orders",
    );
    const networks = await tool<{ networks: { slug: string }[] }>(
      publicClient,
      "networks",
    );
    assert.ok(networks.networks.some(({ slug }) => slug === "base"));
    const markets = await tool<{ markets: { key: string }[] }>(
      publicClient,
      "markets",
      { limit: 1 },
    );
    assert.match(
      markets.markets[0].key,
      /4200000000000000000000000000000000000006.*833589/,
    );

    const transfer = (token: Address, recipient: Address, amount: bigint) =>
      call(
        token,
        encodeFunctionData({
          abi: erc20Abi,
          functionName: "transfer",
          args: [recipient, amount],
        }),
      );
    await send(
      owner,
      call(
        weth,
        encodeFunctionData({ abi: mintAbi, functionName: "deposit" }),
        parseEther("1"),
      ),
    );
    await send(owner, transfer(weth, main, parseEther("0.9")));
    const master = await rpc.readContract({
      address: usdc,
      abi: mintAbi,
      functionName: "masterMinter",
    });
    await local.impersonateAccount({ address: master });
    await local.setBalance({ address: master, value: parseEther("1") });
    await send(
      master,
      call(
        usdc,
        encodeFunctionData({
          abi: mintAbi,
          functionName: "configureMinter",
          args: [owner, parseUnits("10000", 6)],
        }),
      ),
    );
    await send(
      owner,
      call(
        usdc,
        encodeFunctionData({
          abi: mintAbi,
          functionName: "mint",
          args: [main, parseUnits("1000", 6)],
        }),
      ),
    );
    await local.stopImpersonatingAccount({ address: master });
    await sendAsMain(
      subs.flatMap((sub, i) => [
        transfer(weth, sub, parseEther(String((i + 1) / 10))),
        transfer(usdc, sub, parseUnits(String((i + 1) * 100), 6)),
      ]),
    );

    const signers = [];
    for (const sub of subs) {
      const credential = await newSigner(fetch);
      const path = `/base/${sub}/${credential.secret}`;
      assert.equal(
        (await fetch(`https://mcp.yld.cx${path}`, { method: "POST" })).status,
        401,
      );
      await changeSigner(sub, credential.address);
      const agent = await connect(
        path,
        sub === subs[0] ? legacyClient : modernClient,
      );
      const unfunded = await tool<{
        signer: { authorized: boolean };
        balance: { eth: string };
        entryPointDeposit: { eth: string };
      }>(agent, "wallet");
      assert.equal(unfunded.signer.authorized, true);
      assert.equal(unfunded.balance.eth, "0");
      assert.equal(unfunded.entryPointDeposit.eth, "0");
      assert.equal(await rpc.getBalance({ address: credential.address }), 0n);
      signers.push({ credential, path, agent });
    }
    const [maker, renter, taker] = signers;
    const limit = {
      operation: "provide",
      tokenA: weth,
      tokenB: usdc,
      asset: weth,
      price: "3000",
      durationDays: 2,
      amount: "0.03",
    };
    const limitQuote = await tool<{
      tickId: string;
      priceTick: number;
      requiredInput: { amount: string };
      available?: { amount: string };
    }>(maker.agent, "quote", limit);
    assert.equal(limitQuote.requiredInput.amount, "0.03");

    const needGas = await maker.agent.callTool({
      name: "execute",
      arguments: limit,
    });
    assert.equal(needGas.isError, true);
    assert.match(
      JSON.stringify(needGas.structuredContent),
      /Fund the Agent Wallet/,
    );
    for (const sub of [subs[0], subs[2]]) {
      const value = parseEther("0.03");
      const deposit = safeNativeDeposit(base.id, sub, value);
      const hash = await wallet.sendTransaction({
        ...deposit,
        account: owner,
        dataSuffix: DATA_SUFFIX[base.id],
      });
      assert.equal(
        (await rpc.waitForTransactionReceipt({ hash })).status,
        "success",
      );
      assert.equal(await rpc.getBalance({ address: sub }), value);
      assert.equal(
        (await rpc.getTransaction({ hash })).input,
        deposit.data + DATA_SUFFIX[base.id]!.slice(2),
      );
    }
    await send(
      owner,
      call(
        entryPoint07Address,
        encodeFunctionData({
          abi: entryPoint07Abi,
          functionName: "depositTo",
          args: [subs[1]],
        }),
        parseEther("0.03"),
      ),
    );
    const initialMakerBalance = await rpc.getBalance({ address: subs[0] });
    assert.equal(
      (
        await fetch(
          `https://mcp.yld.cx/base/${outsider}/${maker.credential.secret}`,
          { method: "POST" },
        )
      ).status,
      401,
    );

    async function perform(
      client: Client,
      input: Record<string, unknown>,
      expected = "submitted",
    ) {
      const execution = await tool<{ status: string; userOperationHash: Hex }>(
        client,
        "execute",
        input,
      );
      assert.equal(execution.status, expected);
      const onchain = await testBundler.bundler.getUserOperation({
        hash: execution.userOperationHash,
      });
      const suffix = DATA_SUFFIX[base.id]!.slice(2);
      assert.ok(onchain.userOperation.callData.endsWith(suffix));
      assert.equal(onchain.userOperation.callData.split(suffix).length, 2);

      const receipt = await tool<{
        status: string;
        events: { eventName: string }[];
      }>(client, "status", { userOperationHash: execution.userOperationHash });
      assert.equal(receipt.status, "confirmed");
      return receipt.events.map((event) => event.eventName);
    }

    // Exercise both production HTTP transports within a budget that leaves
    // room below the Workers Free limit for more expensive operations.
    const chainEndpoint = "https://chain.fork.invalid/";
    const bundlerEndpoint = "https://bundler.fork.invalid/";
    const fallbackFetch = globalThis.fetch;
    let remainingRequests = Infinity;
    let submissions = 0;
    const fetchFork: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== chainEndpoint && request.url !== bundlerEndpoint)
        return fallbackFetch(input, init);
      if (--remainingRequests < 0)
        throw new Error("Too many subrequests by single Worker invocation.");
      if (request.url === chainEndpoint) return upstream(url, init);
      const body = (await request.json()) as {
        id: number;
        method: string;
        params: unknown[];
      };
      assert.equal(Array.isArray(body), false);
      if (body.method === "eth_sendUserOperation") submissions++;
      try {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: await testBundler.bundler.request(body as never),
        });
      } catch {
        return new Response("Lost bundler response", { status: 503 });
      }
    };
    t.mock.method(globalThis, "fetch", fetchFork);
    const httpAgent = await modernClient(
      handlerFetch(createWorker(), {
        ...testEnv,
        EXECUTION_ENABLED: "true",
        RPC_URLS: JSON.stringify({ base: [chainEndpoint] }),
        BUNDLER_RPC_BASE: bundlerEndpoint,
      }),
      maker.path,
    );
    clients.push(httpAgent);
    const requestBudget = 32;
    remainingRequests = requestBudget;
    testBundler.dropNextResponse();
    const execution = await tool<{
      status: string;
      userOperationHash: Hex;
    }>(httpAgent, "execute", { ...limit, expectedNonce: "0" });
    assert.equal(execution.status, "submission_uncertain");
    assert.deepEqual(Object.keys(execution).sort(), [
      "chainId",
      "message",
      "nonce",
      "status",
      "userOperationHash",
    ]);
    assert.ok(
      remainingRequests >= 0,
      `Execution used ${requestBudget - remainingRequests} outbound requests`,
    );
    assert.equal(submissions, 1);
    remainingRequests = Infinity;
    const reconciled = await tool<{
      status: string;
      events: { eventName: string }[];
    }>(httpAgent, "status", { userOperationHash: execution.userOperationHash });
    assert.equal(reconciled.status, "confirmed");
    assert.ok(
      reconciled.events.some(({ eventName }) => eventName === "Supplied"),
    );
    testBundler.resetResponse();
    assert.ok(
      (await rpc.getBalance({ address: subs[0] })) < initialMakerBalance,
    );
    assert.equal(
      await rpc.getBalance({ address: maker.credential.address }),
      0n,
    );
    const tickId = limitQuote.tickId;
    const book = await tool<{
      asks: { tickId: string; available: { amount: string } }[];
      bids: { tickId: string }[];
      window: { complete: boolean };
    }>(publicClient, "book", {
      tokenA: weth,
      tokenB: usdc,
      baseTick: limitQuote.priceTick,
      radius: 0,
      durationDays: 2,
    });
    assert.equal(book.window.complete, true);
    const ask = book.asks.find((level) => level.tickId === tickId);
    assert.ok(ask);
    assert.equal(
      parseEther(ask.available.amount) -
        parseEther(limitQuote.available?.amount ?? "0"),
      parseEther("0.03"),
    );
    const bid = {
      ...limit,
      asset: usdc,
      price: "0.000333333333333333",
      amount: "10",
    };
    const bidQuote = await tool<{ tickId: string; priceTick: number }>(
      taker.agent,
      "quote",
      bid,
    );
    assert.equal(-bidQuote.priceTick, limitQuote.priceTick);
    assert.ok((await perform(taker.agent, bid)).includes("Supplied"));
    const bidBook = await tool<{ bids: { tickId: string }[] }>(
      publicClient,
      "book",
      {
        tokenA: weth,
        tokenB: usdc,
        baseTick: -bidQuote.priceTick,
        radius: 0,
        durationDays: 2,
      },
    );
    assert.ok(bidBook.bids.some((level) => level.tickId === bidQuote.tickId));
    const deadline = async () => Number((await rpc.getBlock()).timestamp) + 300;
    const tokenBalance = (token: Address, account: Address) =>
      rpc.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account],
      });
    const beforeSwap = await tokenBalance(usdc, subs[2]);
    const wethBeforeSwap = await tokenBalance(weth, subs[2]);
    const marketSwap = {
      operation: "market_swap",
      tokenIn: weth,
      tokenOut: usdc,
      amount: "0.002",
    };
    type MarketQuote = { slippage: number; minimumOutput: { raw: string } };
    const defaultQuote = await tool<MarketQuote>(
      taker.agent,
      "quote",
      marketSwap,
    );
    const customQuote = await tool<MarketQuote>(taker.agent, "quote", {
      ...marketSwap,
      slippage: 0.75,
    });
    assert.equal(defaultQuote.slippage, 0.5);
    assert.equal(customQuote.slippage, 0.75);
    assert.ok(
      BigInt(customQuote.minimumOutput.raw) <
        BigInt(defaultQuote.minimumOutput.raw),
    );
    await perform(taker.agent, {
      ...marketSwap,
      slippage: 0.75,
      minAmountOut: "0.01",
      deadline: await deadline(),
    });
    assert.equal(
      await tokenBalance(weth, subs[2]),
      wethBeforeSwap - parseEther("0.002"),
    );
    assert.ok((await tokenBalance(usdc, subs[2])) > beforeSwap);

    if (resolverDeploymentFor(base.id)) {
      const opportunity = {
        ...limit,
        price: "1",
        amount: "0.05",
        durationDays: 7,
      };
      const cheap = await tool<{ tickId: string }>(
        maker.agent,
        "quote",
        opportunity,
      );
      await perform(maker.agent, opportunity);
      const unprofitable = await taker.agent.callTool({
        name: "prepare",
        arguments: {
          operation: "resolve",
          tickId: cheap.tickId,
          minProfitUsd: "100000",
        },
      });
      assert.equal(unprofitable.isError, true);
      assert.match(
        JSON.stringify(unprofitable.structuredContent),
        /unprofitable after gas/,
      );
      const beforeResolve = await tokenBalance(usdc, subs[2]);
      const resolved = await tool<{ status: string; userOperationHash: Hex }>(
        taker.agent,
        "execute",
        {
          operation: "resolve",
          tickId: cheap.tickId,
          minProfitUsd: "0.01",
        },
      );
      assert.equal(resolved.status, "submitted");
      const resolution = await tool<{
        status: string;
        resolverEvents: { eventName: string; args: { to?: Address } }[];
      }>(taker.agent, "status", {
        userOperationHash: resolved.userOperationHash,
      });
      assert.equal(resolution.status, "confirmed");
      assert.ok(
        resolution.resolverEvents.some(
          ({ eventName, args }) =>
            eventName === "Resolved" && args.to === subs[2],
        ),
      );
      assert.ok((await tokenBalance(usdc, subs[2])) > beforeResolve);
    }

    const rent = { operation: "rent", tickId, amount: "0.005" };
    const terms = await tool<{
      requiredInput: { amount: string };
      fullTermYield: { amount: string };
      estimatedMaturity: string;
    }>(renter.agent, "quote", rent);
    assert.ok(Number(terms.requiredInput.amount) > 0);
    assert.ok(Number(terms.fullTermYield.amount) > 0);
    const rentRequest = {
      ...rent,
      maxFullTermYieldAsset: "0.0001",
    };
    assert.ok((await perform(renter.agent, rentRequest)).includes("UseOpened"));
    const renterPositions = await tool<{
      rentals: {
        positionId: string;
        maturity: string;
        repaymentNow: { amount: string };
      }[];
    }>(renter.agent, "portfolio");
    assert.equal(renterPositions.rentals.length, 1);
    assert.ok(Number(renterPositions.rentals[0].repaymentNow.amount) > 0.005);
    const repay = {
      operation: "repay",
      positionId: renterPositions.rentals[0].positionId,
      maxYieldAsset: "0.0001",
    };
    assert.ok((await perform(renter.agent, repay)).includes("TermRepaid"));

    const swap = { operation: "swap", tickId, amount: "0.001" };
    const cost = await tool<{
      requiredInput: { amount: string };
      takerFee: { amount: string };
    }>(taker.agent, "quote", swap);
    assert.ok(Number(cost.takerFee.amount) > 0);
    const balance = async (client: Client) =>
      tool<{ tokens: { amount: string }[] }>(client, "balances", {
        tokens: [weth, usdc],
      });
    const before = await balance(taker.agent);
    assert.ok(
      (
        await perform(taker.agent, {
          ...swap,
          maxQuoteIn: cost.requiredInput.amount,
        })
      ).includes("Swapped"),
    );
    const after = await balance(taker.agent);
    assert.equal(
      parseEther(after.tokens[0].amount) - parseEther(before.tokens[0].amount),
      swapAssetOut(parseEther("0.001")),
    );
    assert.equal(
      parseUnits(before.tokens[1].amount, 6) -
        parseUnits(after.tokens[1].amount, 6),
      parseUnits(cost.requiredInput.amount, 6),
    );

    assert.ok(
      (
        await perform(renter.agent, {
          ...rentRequest,
          deadline: await deadline(),
        })
      ).includes("UseOpened"),
    );
    const active = await tool<{
      rentals: { positionId: string; maturity: string }[];
    }>(renter.agent, "portfolio");
    assert.notEqual(
      active.rentals[0].positionId,
      renterPositions.rentals[0].positionId,
    );
    await local.increaseTime({
      seconds:
        Number(active.rentals[0].maturity) -
        Number((await rpc.getBlock()).timestamp) +
        2,
    });
    await local.mine({ blocks: 1 });
    const matured = await tool<{ rentals: { status: string }[] }>(
      renter.agent,
      "portfolio",
    );
    assert.equal(matured.rentals[0].status, "matured");
    const closePreview = await tool<{ status: string }>(
      publicClient,
      "simulate",
      {
        account: outsider,
        operation: "close",
        positionId: active.rentals[0].positionId,
      },
    );
    assert.equal(closePreview.status, "simulated");
    assert.ok(
      (await perform(renter.agent, { operation: "settle", tickId })).includes(
        "Closed",
      ),
    );
    assert.equal(
      (await tool<{ rentals: unknown[] }>(renter.agent, "portfolio")).rentals
        .length,
      0,
    );
    await perform(maker.agent, { operation: "collect", tickId });
    await perform(maker.agent, {
      operation: "withdraw",
      tickId,
      amount: "0.001",
      minAssetOut: "0",
    });

    const replacement = await newSigner(fetch);
    await changeSigner(subs[0], replacement.address);
    assert.deepEqual(
      (
        await discoverAgentWallets(rpc as PublicClient, main, base.id)
      ).wallets.map(({ address }) => address),
      subs,
    );
    const replacementPath = `/base/${subs[0]}/${replacement.secret}`;
    const next = await connect(replacementPath);
    const replaced = await tool<{
      account: Address;
      signer: { authorized: boolean };
    }>(next, "wallet");
    assert.equal(replaced.account, subs[0]);
    assert.equal(replaced.signer.authorized, true);
    const revoked = await fetch(`https://mcp.yld.cx${maker.path}`, {
      method: "POST",
    });
    assert.equal(revoked.status, 401);
    assert.match(await revoked.text(), /not an authorized owner/);
    assert.equal(
      (await tool<{ provides: { tickId: string }[] }>(next, "portfolio"))
        .provides[0].tickId,
      tickId,
    );
    await perform(next, { operation: "collect", tickId });
    assert.equal(await rpc.getBalance({ address: replacement.address }), 0n);
    assert.equal(
      await rpc.getBalance({ address: renter.credential.address }),
      0n,
    );
    assert.equal(await rpc.getBalance({ address: subs[1] }), 0n);
    const depositRemaining = await rpc.readContract({
      address: entryPoint07Address,
      abi: entryPoint07Abi,
      functionName: "balanceOf",
      args: [subs[1]],
    });
    assert.ok(depositRemaining < parseEther("0.03"));
    const withdrawn = parseEther("0.001");
    const mainBalance = await rpc.getBalance({ address: main });
    const depositTx = await sendAsMain([
      safeOwnerExecution(subs[1], main, [safeWithdrawDeposit(main, withdrawn)]),
    ]);
    assertSafeExecution(
      await rpc.getTransactionReceipt({ hash: depositTx }),
      subs[1],
    );
    assert.equal(
      await rpc.getBalance({ address: main }),
      mainBalance + withdrawn,
    );
    assert.equal(
      await safeEntryPointDeposit(rpc as PublicClient, subs[1]),
      depositRemaining - withdrawn,
    );
    await changeSigner(subs[0], null);
    assert.equal(
      (await fetch(`https://mcp.yld.cx${replacementPath}`, { method: "POST" }))
        .status,
      401,
    );
    const subBalance = await rpc.getBalance({ address: subs[0] });
    await send(owner, call(subs[0], "0x", parseEther("0.01")));
    const nativeTx = await sendAsMain([
      safeOwnerExecution(subs[0], main, [call(main, "0x", parseEther("0.01"))]),
    ]);
    assertSafeExecution(
      await rpc.getTransactionReceipt({ hash: nativeTx }),
      subs[0],
    );
    assert.equal(await rpc.getBalance({ address: subs[0] }), subBalance);
    assert.equal(
      await rpc.getBalance({ address: maker.credential.address }),
      0n,
    );
    if (uniswapApiKey) {
      assert.ok(v4Routes >= 2);
      assert.ok(customHookRoutes > 0, "Expected a real V4 custom-hook route");
    }
  },
);

for (const [slug, chain, fork, wrapped, stable] of [
  ["base", base, forkUrl, weth, usdc],
  [
    "ethereum",
    mainnet,
    process.env.YLD_ETHEREUM_FORK_RPC_URL,
    "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  ],
  [
    "robinhood",
    robinhood,
    process.env.YLD_ROBINHOOD_FORK_RPC_URL,
    "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
    "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  ],
] as const) {
  test(
    `${chain.name} fork: a connected wallet creates and authorizes an Agent Wallet`,
    {
      skip: !fork,
      timeout: 90_000,
    },
    async (t) => {
      const url = new URL(fork!);
      assert.equal(url.protocol, "http:");
      assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
      const transport = http(url.toString(), { retryCount: 0 });
      const rpc = createPublicClient({ chain, transport, cacheTime: 0 });
      const local = createTestClient({ chain, mode: "hardhat", transport });
      const wallet = createWalletClient({ chain, transport });
      assert.equal(
        (await forkMetadata(local.request)).forkedNetwork?.chainId,
        chain.id,
      );
      assert.equal(await rpc.getChainId(), chain.id);
      const snapshot = await local.snapshot();
      t.after(() => local.revert({ id: snapshot }));
      const [owner] = await wallet.getAddresses();
      async function send(to: Address, data: Hex, value = 0n) {
        const hash = await wallet.sendTransaction({
          account: owner,
          to,
          data,
          value,
        });
        assert.equal(
          (await rpc.waitForTransactionReceipt({ hash })).status,
          "success",
        );
        return hash;
      }
      const smartMain = chain.id === base.id;
      const main = smartMain ? predictAgentWallet(owner, 0) : owner;
      if (smartMain) {
        const deployment = deployAgentWallet(owner, 0);
        await send(deployment.to, deployment.data);
      }
      async function sendAsMain(call: Call) {
        if (!smartMain) return send(call.to, call.data, call.value);
        const outer = safeOwnerExecution(main, owner, [call]);
        const hash = await send(outer.to, outer.data, outer.value);
        assertSafeExecution(await rpc.getTransactionReceipt({ hash }), main);
        return hash;
      }
      const account = predictAgentWallet(main, 0);
      for (const index of [0, 2])
        await sendAsMain(deployAgentWallet(main, index));
      assert.deepEqual(
        (await verifySafeWallet(rpc as PublicClient, account, chain.id)).owners,
        [main],
      );
      const discovered = await discoverAgentWallets(
        rpc as PublicClient,
        main,
        chain.id,
      );
      assert.deepEqual(
        discovered.wallets.map(({ address }) => address),
        [account, predictAgentWallet(main, 2)],
      );
      assert.equal(discovered.next?.index, 1);
      async function changeSigner(
        current: readonly Address[],
        next: Address | null,
      ) {
        const change = safeOwnerExecution(
          account,
          main,
          safeOwnerChange(account, main, current, next),
        );
        const hash = await sendAsMain(change);
        assertSafeExecution(await rpc.getTransactionReceipt({ hash }), account);
      }
      const { bundler } = forkBundler(rpc as PublicClient, chain, owner, send);
      const fetch = handlerFetch(
        createWorker({
          client: (requested) => {
            assert.equal(requested.id, chain.id);
            return rpc as PublicClient;
          },
          executionClient: rpc as PublicClient,
          bundler,
        }),
        { ...testEnv, EXECUTION_ENABLED: "true" },
      );
      const signer = await newSigner(fetch, slug);
      const path = `/${slug}/${account}/${signer.secret}`;
      assert.equal(
        (await fetch(`https://mcp.yld.cx${path}`, { method: "POST" })).status,
        401,
      );
      await changeSigner([main], signer.address);
      // A second connect prepared from the same snapshot must leave the first agent in place.
      const concurrent = await newSigner(fetch, slug);
      await assert.rejects(
        changeSigner([main], concurrent.address),
        /revert|execution failed/i,
      );
      assert.equal(
        safeAgentSigner(
          (await verifySafeWallet(rpc as PublicClient, account, chain.id))
            .owners,
          main,
        ),
        signer.address,
      );
      await send(
        wrapped,
        encodeFunctionData({ abi: mintAbi, functionName: "deposit" }),
        parseEther("0.02"),
      );
      await send(
        wrapped,
        encodeFunctionData({
          abi: erc20Abi,
          functionName: "transfer",
          args: [account, parseEther("0.02")],
        }),
      );
      const funding = parseEther("0.5");
      if (smartMain) {
        await send(
          entryPoint07Address,
          encodeFunctionData({
            abi: entryPoint07Abi,
            functionName: "depositTo",
            args: [account],
          }),
          funding,
        );
      } else {
        await send(account, "0x", funding);
      }
      assert.equal(await rpc.getBalance({ address: signer.address }), 0n);
      const agent = await modernClient(fetch, path);
      t.after(() => agent.close());
      const info = await tool<{
        chainId: number;
        signer: { authorized: boolean };
      }>(agent, "wallet");
      assert.equal(info.chainId, chain.id);
      assert.equal(info.signer.authorized, true);
      if (!resolverDeploymentFor(chain.id)) {
        const resolve = await agent.callTool({
          name: "execute",
          arguments: { operation: "resolve", tickId: "1" },
        });
        assert.equal(resolve.isError, true);
        assert.match(
          JSON.stringify(resolve.structuredContent),
          /YieldResolver is not configured/,
        );
      }
      const operation = await tool<{
        status: string;
        chainId: number;
        userOperationHash: Hex;
      }>(agent, "execute", {
        operation: "provide",
        tokenA: wrapped,
        tokenB: stable,
        asset: wrapped,
        price: "3000",
        amount: "0.01",
      });
      assert.equal(operation.status, "submitted");
      assert.equal(operation.chainId, chain.id);
      const receipt = await tool<{
        status: string;
        chainId: number;
        events: { eventName: string }[];
      }>(agent, "status", {
        userOperationHash: operation.userOperationHash,
      });
      assert.equal(receipt.chainId, chain.id);
      assert.equal(receipt.status, "confirmed");
      assert.ok(
        receipt.events.some(({ eventName }) => eventName === "Supplied"),
      );
      assert.equal(await rpc.getBalance({ address: signer.address }), 0n);
      const funds = await rpc.getBalance({ address: account });
      if (smartMain) {
        const deposit = await safeEntryPointDeposit(
          rpc as PublicClient,
          account,
        );
        assert.equal(funds, 0n);
        assert.ok(deposit < funding);
        const amount = parseEther("0.01");
        const previous = await rpc.getBalance({ address: main });
        const withdrawal = safeOwnerExecution(account, main, [
          safeWithdrawDeposit(main, amount),
        ]);
        const hash = await sendAsMain(withdrawal);
        assertSafeExecution(await rpc.getTransactionReceipt({ hash }), account);
        assert.equal(
          await safeEntryPointDeposit(rpc as PublicClient, account),
          deposit - amount,
        );
        assert.equal(
          await rpc.getBalance({ address: main }),
          previous + amount,
        );
      } else {
        assert.ok(funds < funding);
      }

      const state = await verifySafeWallet(
        rpc as PublicClient,
        account,
        chain.id,
      );
      const active = await readSigner(
        testEnv.SIGNER_ENCRYPTION_KEY,
        signer.secret,
        chain.id,
      );
      const expiry = Number((await rpc.getBlock()).timestamp) + 120;
      const failingOperation = {
        sender: account,
        nonce: await safeUserOperationNonce(rpc as PublicClient, account),
        callData: safeUserOperationData([
          {
            to: wrapped,
            value: 0n,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: "approve",
              args: [owner, 9n],
            }),
          },
          { to: account, data: "0xdeadbeef", value: 0n },
        ]),
        callGasLimit: 1_000_000n,
        verificationGasLimit: 500_000n,
        preVerificationGas: 100_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        signature: "0x" as const,
      };
      const approvalAmount = () =>
        rpc.readContract({
          address: wrapped,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account, owner],
        });
      const approvalBefore = await approvalAmount();
      const signature = await signSafeUserOperation(
        rpc as PublicClient,
        active,
        failingOperation,
        expiry,
      );
      const batchHash = await send(
        entryPoint07Address,
        encodeFunctionData({
          abi: entryPoint07Abi,
          functionName: "handleOps",
          args: [
            [toPackedUserOperation({ ...failingOperation, signature })],
            owner,
          ],
        }),
      );
      const { logs } = await rpc.getTransactionReceipt({ hash: batchHash });
      const [batch] = parseEventLogs({
        abi: entryPoint07Abi,
        eventName: "UserOperationEvent",
        logs,
      });
      assert.equal(batch.args.success, false);
      assert.equal(await approvalAmount(), approvalBefore);

      const connected = { account, signer: active, network: getNetwork(slug) };
      const rpcClient = rpc as PublicClient;
      const preview = smartMain
        ? await simulateExecution(
            rpcClient,
            bundler,
            connected,
            createSkills({ client: () => rpcClient }),
            commandInputs.prepare.parse({
              operation: "provide",
              chain: slug,
              tokenA: wrapped,
              tokenB: stable,
              asset: wrapped,
              price: "3000",
              amount: "0.001",
            }),
          )
        : undefined;
      await changeSigner(state.owners, null);
      assert.equal(
        (await fetch(`https://mcp.yld.cx${path}`, { method: "POST" })).status,
        401,
      );
      if (preview) {
        await assert.rejects(
          broadcastExecution(rpcClient, bundler, connected, preview),
          /signer is no longer authorized/,
        );
      }
      const after = await discoverAgentWallets(
        rpc as PublicClient,
        main,
        chain.id,
      );
      assert.deepEqual(after.wallets, discovered.wallets);

      // EntryPoint rejects a newly signed operation once the Safe owner is removed.
      const operationAfterRevocation = {
        ...failingOperation,
        nonce: await safeUserOperationNonce(rpc as PublicClient, account),
        callData: safeUserOperationData([{ to: owner, data: "0x", value: 0n }]),
      };
      const revokedSignature = await signSafeUserOperation(
        rpc as PublicClient,
        active,
        operationAfterRevocation,
        expiry,
      );
      await assert.rejects(
        rpc.simulateContract({
          address: entryPoint07Address,
          abi: entryPoint07Abi,
          functionName: "handleOps",
          args: [
            [
              toPackedUserOperation({
                ...operationAfterRevocation,
                signature: revokedSignature,
              }),
            ],
            owner,
          ],
          account: owner,
        }),
        /AA24 signature error/,
      );
    },
  );
}

test(
  "Base fork: the packed CLI and an external wallet complete Limit, Swap, Rent, and settlement",
  { skip: !forkUrl || !process.env.YLD_PACKED_CLI, timeout: 60_000 },
  async (t) => {
    const url = new URL(forkUrl!);
    assert.equal(url.protocol, "http:");
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    const transport = http(url.toString(), { retryCount: 0 });
    const local = createTestClient({ chain: base, mode: "hardhat", transport });
    assert.equal(
      (await forkMetadata(local.request)).forkedNetwork?.chainId,
      base.id,
    );
    const snapshot = await local.snapshot();
    t.after(() => local.revert({ id: snapshot }));
    const rpc = createPublicClient({ chain: base, transport });
    const wallet = createWalletClient({ chain: base, transport });
    const [, , , , account, taker] = await wallet.getAddresses();
    const runCli = promisify(execFile);
    async function cli<T>(...args: string[]): Promise<T> {
      const { stdout } = await runCli(
        process.execPath,
        [process.env.YLD_PACKED_CLI!, ...args],
        {
          encoding: "utf8",
          env: { ...process.env, YLD_RPC_URL: url.toString() },
        },
      );
      return JSON.parse(stdout);
    }
    async function send(
      to: Address,
      data: Hex,
      value = 0n,
      sender: Address = account,
      dataSuffix?: Hex,
    ) {
      const hash = await wallet.sendTransaction({
        account: sender,
        to,
        data,
        value,
        dataSuffix,
      });
      assert.equal(
        (await rpc.waitForTransactionReceipt({ hash })).status,
        "success",
      );
      return hash;
    }
    async function execute(sender: Address, args: string[]) {
      const prepared = await cli<{ plan: Plan }>(
        "prepare",
        "--account",
        sender,
        ...args,
      );
      assert.equal(prepared.plan.chainId, base.id);
      assert.equal(prepared.plan.account.toLowerCase(), sender.toLowerCase());
      for (const approval of prepared.plan.calls.slice(0, -1))
        await send(
          approval.to,
          approval.data,
          BigInt(approval.value),
          sender,
          prepared.plan.dataSuffix,
        );
      const simulation = await cli<{ status: string; plan: Plan }>(
        "simulate",
        "--account",
        sender,
        ...args,
      );
      assert.equal(simulation.status, "simulated");
      assert.equal(simulation.plan.calls.length, 1);
      const [{ to, data, value }] = simulation.plan.calls;
      assert.equal(simulation.plan.dataSuffix, DATA_SUFFIX[base.id]);
      const hash = await send(
        to,
        data,
        BigInt(value),
        sender,
        simulation.plan.dataSuffix,
      );
      assert.equal(
        (await rpc.getTransaction({ hash })).input,
        data + simulation.plan.dataSuffix!.slice(2),
      );
      const receipt = await cli<{
        status: string;
        events: { eventName: string }[];
      }>("status", "--hash", hash);
      assert.equal(receipt.status, "confirmed");
      return receipt.events.map(({ eventName }) => eventName);
    }
    await send(
      weth,
      encodeFunctionData({ abi: mintAbi, functionName: "deposit" }),
      parseEther("0.02"),
    );
    const args = [
      "--operation",
      "provide",
      "--token-a",
      weth,
      "--token-b",
      usdc,
      "--asset",
      weth,
      "--duration-days",
      "3",
      "--price",
      "3025",
      "--amount",
      "0.01",
    ];
    const quote = await cli<{
      tickId: string;
      priceTick: number;
      requiredInput: { amount: string };
    }>("quote", ...args);
    assert.equal(quote.requiredInput.amount, "0.01");
    assert.ok((await execute(account, args)).includes("Supplied"));
    const { provides } = await cli<{ provides: { tickId: string }[] }>(
      "portfolio",
      "--account",
      account,
    );
    assert.ok(provides.some((position) => position.tickId === quote.tickId));
    const book = await cli<{ asks: { tickId: string }[] }>(
      "book",
      "--token-a",
      weth,
      "--token-b",
      usdc,
      `--base-tick=${quote.priceTick}`,
      "--radius",
      "0",
      "--duration-days",
      "3",
    );
    assert.ok(book.asks.some((level) => level.tickId === quote.tickId));
    const master = await rpc.readContract({
      address: usdc,
      abi: mintAbi,
      functionName: "masterMinter",
    });
    await local.impersonateAccount({ address: master });
    await local.setBalance({ address: master, value: parseEther("1") });
    await send(
      usdc,
      encodeFunctionData({
        abi: mintAbi,
        functionName: "configureMinter",
        args: [taker, parseUnits("100", 6)],
      }),
      0n,
      master,
    );
    await local.stopImpersonatingAccount({ address: master });
    await send(
      usdc,
      encodeFunctionData({
        abi: mintAbi,
        functionName: "mint",
        args: [taker, parseUnits("100", 6)],
      }),
      0n,
      taker,
    );
    await send(
      weth,
      encodeFunctionData({ abi: mintAbi, functionName: "deposit" }),
      parseEther("0.002"),
      taker,
    );

    const swap = [
      "--operation",
      "swap",
      "--tick-id",
      quote.tickId,
      "--amount",
      "0.001",
    ];
    const swapQuote = await cli<{
      requiredInput: { amount: string };
      takerFee: { amount: string };
    }>("quote", ...swap);
    assert.ok(Number(swapQuote.takerFee.amount) > 0);
    async function balance() {
      const { tokens } = await cli<{ tokens: { amount: string }[] }>(
        "balances",
        "--account",
        taker,
        "--tokens",
        weth,
      );
      return parseEther(tokens[0].amount);
    }
    const before = await balance();
    assert.ok(
      (
        await execute(taker, [
          ...swap,
          "--max-quote-in",
          swapQuote.requiredInput.amount,
        ])
      ).includes("Swapped"),
    );
    assert.equal((await balance()) - before, swapAssetOut(parseEther("0.001")));

    const rent = [
      "--operation",
      "rent",
      "--tick-id",
      quote.tickId,
      "--amount",
      "0.001",
    ];
    const rentQuote = await cli<{
      fullTermYield: { amount: string };
      estimatedMaturity: string;
    }>("quote", ...rent);
    assert.ok(Number(rentQuote.fullTermYield.amount) > 0);
    const openRental = () =>
      execute(taker, [...rent, "--max-full-term-yield-asset", "0.0001"]);
    assert.ok((await openRental()).includes("UseOpened"));
    async function rentals() {
      const portfolio = await cli<{
        rentals: { positionId: string; maturity: string; status: string }[];
      }>("portfolio", "--account", taker);
      return portfolio.rentals;
    }
    const [{ positionId }] = await rentals();
    const debt = await cli<{ requiredInput: { amount: string } }>(
      "quote",
      "--operation",
      "repay",
      "--position-id",
      positionId,
    );
    assert.ok(Number(debt.requiredInput.amount) > 0.001);
    assert.ok(
      (
        await execute(taker, [
          "--operation",
          "repay",
          "--position-id",
          positionId,
          "--max-yield-asset",
          "0.0001",
        ])
      ).includes("TermRepaid"),
    );
    assert.equal((await rentals()).length, 0);

    await openRental();
    const [active] = await rentals();
    await local.increaseTime({
      seconds:
        Number(active.maturity) - Number((await rpc.getBlock()).timestamp) + 2,
    });
    await local.mine({ blocks: 1 });
    assert.equal((await rentals())[0].status, "matured");
    assert.ok(
      (
        await execute(account, [
          "--operation",
          "close",
          "--position-id",
          active.positionId,
        ])
      ).includes("Closed"),
    );
    assert.equal((await rentals()).length, 0);
    assert.ok(
      (
        await execute(account, [
          "--operation",
          "withdraw",
          "--tick-id",
          quote.tickId,
          "--amount",
          "0.001",
          "--min-asset-out",
          "0",
        ])
      ).includes("Withdrawn"),
    );
    await execute(account, [
      "--operation",
      "collect",
      "--tick-id",
      quote.tickId,
    ]);
  },
);
