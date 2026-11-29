import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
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
  parseUnits,
  zeroAddress,
  type Address,
  type EIP1193RequestFn,
  type Hex,
  type PublicClient,
} from "viem";
import { base, mainnet, robinhood } from "viem/chains";
import {
  coinbaseBatch,
  coinbaseEntryPointDeposit,
  coinbaseOwnerBytes,
  coinbaseWalletAbi,
  coinbaseWalletDeployment,
  coinbaseWalletFactoryAbi,
  coinbaseWithdrawDeposit,
  isCoinbaseOwner,
  verifyCoinbaseWallet,
} from "@yld-cx/sdk/coinbase";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";
import { getNetwork } from "@yld-cx/sdk/ethereum";
import { TRANSACTION_DEFAULTS } from "@yld-cx/sdk";
import { resolverDeploymentFor } from "@yld-cx/skills";
import { forkBundler } from "./bundler.ts";
import { createWorker } from "../src/index.ts";
import { handlerFetch, modernClient, newSigner, testEnv } from "./client.ts";

const forkUrl = process.env.YLD_FORK_RPC_URL;
const uniswapApiKey = process.env.UNISWAP_API_KEY?.trim();
const weth = "0x4200000000000000000000000000000000000006";
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const { factory } = coinbaseWalletDeployment;
const mintAbi = parseAbi([
  "function deposit() payable",
  "function masterMinter() view returns (address)",
  "function configureMinter(address minter, uint256 allowance) returns (bool)",
  "function mint(address to, uint256 amount) returns (bool)",
]);

type Client = Awaited<ReturnType<typeof modernClient>>;
type Call = { to: Address; value: bigint; data: Hex };
type Plan = {
  chainId: number;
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
  "Base fork: official MCP client executes the protocol and three independent Coinbase v1.1 wallet lifecycles",
  {
    skip: !forkUrl
      ? "Set YLD_FORK_RPC_URL"
      : !uniswapApiKey && "Set UNISWAP_API_KEY",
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
    async function makeAccount(owner: Address, nonce: bigint) {
      const args = [[coinbaseOwnerBytes(owner)], nonce] as const;
      const address = await rpc.readContract({
        address: factory,
        abi: coinbaseWalletFactoryAbi,
        functionName: "getAddress",
        args,
      });
      await send(
        globalOwner,
        call(
          factory,
          encodeFunctionData({
            abi: coinbaseWalletFactoryAbi,
            functionName: "createAccount",
            args,
          }),
        ),
      );
      assert.equal(
        (await verifyCoinbaseWallet(rpc as PublicClient, address)).implementation,
        coinbaseWalletDeployment.implementation,
      );
      assert.equal(
        await isCoinbaseOwner(rpc as PublicClient, address, owner),
        true,
      );
      return address;
    }

    const globalOwner = owner;
    const runId = BigInt(Date.now());
    const main = await makeAccount(owner, runId);
    const subs: Address[] = [];
    for (let i = 0n; i < 3n; i++)
      subs.push(await makeAccount(main, runId + i));
    assert.equal(new Set([main, ...subs]).size, 4);

    const testBundler = forkBundler(
      rpc as PublicClient,
      base,
      owner,
      async (to, data) => {
        const hash = await wallet.sendTransaction({
          account: owner,
          to,
          data,
          gas: 16_000_000n,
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
            .some(
              ({ hooks }) => hooks && hooks.toLowerCase() !== zeroAddress,
            )
        )
          customHookRoutes++;
      }
      return response;
    };
    t.mock.method(globalThis, "fetch", fetchV4);
    const mockWorker = createWorker({
      client: () => rpc as PublicClient,
      executionClient: rpc as PublicClient,
      bundler: testBundler.bundler,
    });
    const fetch = handlerFetch(mockWorker, {
      ...testEnv,
      EXECUTION_ENABLED: "true",
      UNISWAP_API_KEY: uniswapApiKey,
    });
    const clients: Client[] = [];
    t.after(async () => {
      await Promise.all(clients.map((client) => client.close()));
    });
    const connect = async (
      path = "/",
      approve?: (message: string) => boolean | Promise<boolean>,
    ) => {
      const client = await modernClient(fetch, path, approve);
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
    const addOwner = (sub: Address, address: Address) =>
      call(
        sub,
        encodeFunctionData({
          abi: coinbaseWalletAbi,
          functionName: "addOwnerAddress",
          args: [address],
        }),
      );
    const removeOwner = (sub: Address, address: Address, index: bigint) =>
      call(
        sub,
        encodeFunctionData({
          abi: coinbaseWalletAbi,
          functionName: "removeOwnerAtIndex",
          args: [index, coinbaseOwnerBytes(address)],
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
    await send(
      owner,
      call(
        main,
        coinbaseBatch(
          subs.flatMap((sub, i) => [
            transfer(weth, sub, parseEther(String((i + 1) / 10))),
            transfer(usdc, sub, parseUnits(String((i + 1) * 100), 6)),
          ]),
        ),
      ),
    );

    const signers = [];
    for (const sub of subs) {
      const credential = await newSigner(fetch);
      const path = `/base/${sub}/${credential.secret}`;
      assert.equal(
        (await fetch(`https://mcp.yld.cx${path}`, { method: "POST" })).status,
        401,
      );
      await send(
        owner,
        call(main, coinbaseBatch([addOwner(sub, credential.address)])),
      );
      const agent = await connect(path, (message) => {
        assert.match(message, /on Base through Agent Wallet/);
        assert.ok(message.includes(sub));
        assert.match(message, /Estimated gas budget/);
        return true;
      });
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
    for (const sub of [subs[0], subs[2]])
      await send(owner, call(sub, "0x", parseEther("0.03")));
    await send(
      owner,
      call(
        entryPoint06Address,
        encodeFunctionData({
          abi: entryPoint06Abi,
          functionName: "depositTo",
          args: [subs[1]],
        }),
        parseEther("0.03"),
      ),
    );
    const initialMakerBalance = await rpc.getBalance({ address: subs[0] });
    const denied = await connect(maker.path, () => false);
    assert.equal(
      (await tool<{ status: string }>(denied, "execute", limit)).status,
      "declined",
    );
    const unsupported = await connect(maker.path);
    assert.equal(
      (await tool<{ status: string }>(unsupported, "execute", limit)).status,
      "preparation_only",
    );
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
      const receipt = await tool<{
        status: string;
        events: { eventName: string }[];
      }>(client, "status", { userOperationHash: execution.userOperationHash });
      assert.equal(receipt.status, "confirmed");
      return receipt.events.map((event) => event.eventName);
    }
    testBundler.dropNextResponse();
    assert.ok(
      (await perform(maker.agent, limit, "submission_uncertain")).includes(
        "Supplied",
      ),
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
    const defaultQuote = await tool<MarketQuote>(taker.agent, "quote", marketSwap);
    const customQuote = await tool<MarketQuote>(taker.agent, "quote", {
      ...marketSwap,
      slippage: 0.75,
    });
    assert.equal(defaultQuote.slippage, 0.5);
    assert.equal(customQuote.slippage, 0.75);
    assert.ok(
      BigInt(customQuote.minimumOutput.raw) < BigInt(defaultQuote.minimumOutput.raw),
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
    const previewTimestamp = (await rpc.getBlock()).timestamp;
    const approvingRenter = await connect(renter.path, async (message) => {
      assert.match(
        message,
        new RegExp(`"deadline":"${previewTimestamp + TRANSACTION_DEFAULTS.deadlineSeconds}"`),
      );
      await local.increaseTime({ seconds: 5 });
      await local.mine({ blocks: 1 });
      assert.ok((await rpc.getBlock()).timestamp > previewTimestamp);
      return true;
    });
    assert.ok((await perform(approvingRenter, rentRequest)).includes("UseOpened"));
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
      swapFeeIncludedInQuote: { amount: string };
    }>(taker.agent, "quote", swap);
    assert.ok(Number(cost.swapFeeIncludedInQuote.amount) > 0);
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
      ).includes("ImmediateSwap"),
    );
    const after = await balance(taker.agent);
    assert.equal(
      parseEther(after.tokens[0].amount) - parseEther(before.tokens[0].amount),
      parseEther("0.001"),
    );
    assert.equal(
      parseUnits(before.tokens[1].amount, 6) -
        parseUnits(after.tokens[1].amount, 6),
      parseUnits(cost.requiredInput.amount, 6),
    );

    await perform(renter.agent, { ...rentRequest, deadline: await deadline() });
    const active = await tool<{
      rentals: { positionId: string; maturity: string }[];
    }>(renter.agent, "portfolio");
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
        "TermClosed",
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
      minImmediateAssetOut: "0",
    });

    const replacement = await newSigner(fetch);
    await send(
      owner,
      call(
        main,
        coinbaseBatch([
          call(
            subs[0],
            coinbaseBatch([
              addOwner(subs[0], replacement.address),
              removeOwner(subs[0], maker.credential.address, 1n),
            ]),
          ),
        ]),
      ),
    );
    const replacementPath = `/base/${subs[0]}/${replacement.secret}`;
    const next = await connect(replacementPath, () => true);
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
      address: entryPoint06Address,
      abi: entryPoint06Abi,
      functionName: "balanceOf",
      args: [subs[1]],
    });
    assert.ok(depositRemaining < parseEther("0.03"));
    const withdrawn = parseEther("0.001");
    const mainBalance = await rpc.getBalance({ address: main });
    await send(
      owner,
      call(
        main,
        coinbaseBatch([
          call(
            subs[1],
            coinbaseBatch([coinbaseWithdrawDeposit(main, withdrawn)]),
          ),
        ]),
      ),
    );
    assert.equal(
      await rpc.getBalance({ address: main }),
      mainBalance + withdrawn,
    );
    assert.equal(
      await coinbaseEntryPointDeposit(rpc as PublicClient, subs[1]),
      depositRemaining - withdrawn,
    );
    await send(
      owner,
      call(
        main,
        coinbaseBatch([removeOwner(subs[0], replacement.address, 2n)]),
      ),
    );
    assert.equal(
      (await fetch(`https://mcp.yld.cx${replacementPath}`, { method: "POST" }))
        .status,
      401,
    );
    const subBalance = await rpc.getBalance({ address: subs[0] });
    await send(owner, call(subs[0], "0x", parseEther("0.01")));
    await send(
      owner,
      call(
        main,
        coinbaseBatch([
          call(subs[0], coinbaseBatch([call(main, "0x", parseEther("0.01"))])),
        ]),
      ),
    );
    assert.equal(await rpc.getBalance({ address: subs[0] }), subBalance);
    assert.equal(
      await rpc.getBalance({ address: maker.credential.address }),
      0n,
    );
    assert.ok(v4Routes >= 2);
    assert.ok(customHookRoutes > 0, "Expected a real V4 custom-hook route");
  },
);

for (const [slug, chain, fork, wrapped, stable] of [
  [
    "base", base, forkUrl, weth, usdc,
  ],
  [
    "ethereum", mainnet, process.env.YLD_ETHEREUM_FORK_RPC_URL,
    "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  ],
  [
    "robinhood", robinhood, process.env.YLD_ROBINHOOD_FORK_RPC_URL,
    "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
    "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  ],
] as const) {
  test(`${chain.name} fork: a connected wallet creates and authorizes an Agent Wallet`, {
    skip: !fork,
    timeout: 90_000,
  }, async (t) => {
    const url = new URL(fork!);
    assert.equal(url.protocol, "http:");
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    const transport = http(url.toString(), { retryCount: 0 });
    const rpc = createPublicClient({ chain, transport, cacheTime: 0 });
    const local = createTestClient({ chain, mode: "hardhat", transport });
    const wallet = createWalletClient({ chain, transport });
    assert.equal((await forkMetadata(local.request)).forkedNetwork?.chainId, chain.id);
    assert.equal(await rpc.getChainId(), chain.id);
    const snapshot = await local.snapshot();
    t.after(() => local.revert({ id: snapshot }));
    const [owner] = await wallet.getAddresses();
    async function send(to: Address, data: Hex, value = 0n) {
      const hash = await wallet.sendTransaction({ account: owner, to, data, value });
      assert.equal((await rpc.waitForTransactionReceipt({ hash })).status, "success");
      return hash;
    }
    const args = [[coinbaseOwnerBytes(owner)], BigInt(Date.now())] as const;
    const account = await rpc.readContract({
      address: factory,
      abi: coinbaseWalletFactoryAbi,
      functionName: "getAddress",
      args,
    });
    await send(factory, encodeFunctionData({
      abi: coinbaseWalletFactoryAbi,
      functionName: "createAccount",
      args,
    }));
    assert.equal(await isCoinbaseOwner(rpc as PublicClient, account, owner), true);
    const { bundler } = forkBundler(rpc as PublicClient, chain, owner, send);
    const fetch = handlerFetch(createWorker({
      client: (requested) => {
        assert.equal(requested.id, chain.id);
        return rpc as PublicClient;
      },
      executionClient: rpc as PublicClient,
      bundler,
    }), { ...testEnv, EXECUTION_ENABLED: "true" });
    const signer = await newSigner(fetch, slug);
    const path = `/${slug}/${account}/${signer.secret}`;
    assert.equal((await fetch(`https://mcp.yld.cx${path}`, { method: "POST" })).status, 401);
    await send(account, encodeFunctionData({
      abi: coinbaseWalletAbi,
      functionName: "addOwnerAddress",
      args: [signer.address],
    }));
    await send(wrapped, encodeFunctionData({ abi: mintAbi, functionName: "deposit" }), parseEther("0.02"));
    await send(wrapped, encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [account, parseEther("0.02")],
    }));
    await send(account, "0x", parseEther("0.5"));
    const agent = await modernClient(fetch, path, (message) => {
      assert.ok(message.includes(getNetwork(slug).name));
      return true;
    });
    t.after(() => agent.close());
    const info = await tool<{ chainId: number; signer: { authorized: boolean } }>(agent, "wallet");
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
    const operation = await tool<{ status: string; chainId: number; userOperationHash: Hex }>(agent, "execute", {
      operation: "provide",
      tokenA: wrapped,
      tokenB: stable,
      asset: wrapped,
      price: "3000",
      amount: "0.01",
    });
    assert.equal(operation.status, "submitted");
    assert.equal(operation.chainId, chain.id);
    const receipt = await tool<{ status: string; chainId: number; events: { eventName: string }[] }>(agent, "status", {
      userOperationHash: operation.userOperationHash,
    });
    assert.equal(receipt.chainId, chain.id);
    assert.equal(receipt.status, "confirmed");
    assert.ok(receipt.events.some(({ eventName }) => eventName === "Supplied"));
    assert.equal(await rpc.getBalance({ address: signer.address }), 0n);
    await send(account, encodeFunctionData({
      abi: coinbaseWalletAbi,
      functionName: "removeOwnerAtIndex",
      args: [1n, coinbaseOwnerBytes(signer.address)],
    }));
    assert.equal((await fetch(`https://mcp.yld.cx${path}`, { method: "POST" })).status, 401);
  });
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
    const cli = <T>(...args: string[]): T =>
      JSON.parse(
        execFileSync(process.execPath, [process.env.YLD_PACKED_CLI!, ...args], {
          encoding: "utf8",
          env: { ...process.env, YLD_RPC_URL: url.toString() },
        }),
      );
    async function send(
      to: Address,
      data: Hex,
      value = 0n,
      sender: Address = account,
    ) {
      const hash = await wallet.sendTransaction({
        account: sender,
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
    async function execute(sender: Address, args: string[]) {
      const prepared = cli<{ plan: Plan }>(
        "prepare",
        "--account",
        sender,
        ...args,
      );
      assert.equal(prepared.plan.chainId, base.id);
      assert.equal(prepared.plan.account.toLowerCase(), sender.toLowerCase());
      for (const approval of prepared.plan.calls.slice(0, -1))
        await send(approval.to, approval.data, BigInt(approval.value), sender);
      const simulation = cli<{ status: string; plan: Plan }>(
        "simulate",
        "--account",
        sender,
        ...args,
      );
      assert.equal(simulation.status, "simulated");
      assert.equal(simulation.plan.calls.length, 1);
      const [{ to, data, value }] = simulation.plan.calls;
      const hash = await send(to, data, BigInt(value), sender);
      const receipt = cli<{ status: string; events: { eventName: string }[] }>(
        "status",
        "--hash",
        hash,
      );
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
    const quote = cli<{
      tickId: string;
      priceTick: number;
      requiredInput: { amount: string };
    }>("quote", ...args);
    assert.equal(quote.requiredInput.amount, "0.01");
    assert.ok((await execute(account, args)).includes("Supplied"));
    assert.ok(
      cli<{ provides: { tickId: string }[] }>(
        "portfolio",
        "--account",
        account,
      ).provides.some((position) => position.tickId === quote.tickId),
    );
    const book = cli<{ asks: { tickId: string }[] }>(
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
    const swapQuote = cli<{
      requiredInput: { amount: string };
      swapFeeIncludedInQuote: { amount: string };
    }>("quote", ...swap);
    assert.ok(Number(swapQuote.swapFeeIncludedInQuote.amount) > 0);
    const balance = () =>
      cli<{ tokens: { amount: string }[] }>(
        "balances",
        "--account",
        taker,
        "--tokens",
        weth,
      ).tokens[0].amount;
    const before = parseEther(balance());
    assert.ok(
      (
        await execute(taker, [
          ...swap,
          "--max-quote-in",
          swapQuote.requiredInput.amount,
        ])
      ).includes("ImmediateSwap"),
    );
    assert.equal(parseEther(balance()) - before, parseEther("0.001"));

    const rent = [
      "--operation",
      "rent",
      "--tick-id",
      quote.tickId,
      "--amount",
      "0.001",
    ];
    const rentQuote = cli<{
      fullTermYield: { amount: string };
      estimatedMaturity: string;
    }>("quote", ...rent);
    assert.ok(Number(rentQuote.fullTermYield.amount) > 0);
    const openRental = () =>
      execute(taker, [...rent, "--max-full-term-yield-asset", "0.0001"]);
    assert.ok((await openRental()).includes("UseOpened"));
    const rentals = () =>
      cli<{
        rentals: { positionId: string; maturity: string; status: string }[];
      }>("portfolio", "--account", taker).rentals;
    const [{ positionId }] = rentals();
    const debt = cli<{ requiredInput: { amount: string } }>(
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
    assert.equal(rentals().length, 0);

    await openRental();
    const [active] = rentals();
    await local.increaseTime({
      seconds:
        Number(active.maturity) - Number((await rpc.getBlock()).timestamp) + 2,
    });
    await local.mine({ blocks: 1 });
    assert.equal(rentals()[0].status, "matured");
    assert.ok(
      (
        await execute(account, [
          "--operation",
          "close",
          "--position-id",
          active.positionId,
        ])
      ).includes("TermClosed"),
    );
    assert.equal(rentals().length, 0);
    assert.ok(
      (
        await execute(account, [
          "--operation",
          "withdraw",
          "--tick-id",
          quote.tickId,
          "--amount",
          "0.001",
          "--min-immediate-asset-out",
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
