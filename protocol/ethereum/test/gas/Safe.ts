import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import {
  concatHex,
  encodeFunctionData,
  getAddress,
  getContract,
  maxUint256,
  numberToHex,
  padHex,
  parseAbi,
  type Address,
  type Hex,
  zeroAddress,
} from "viem";
import { rangeRef, deadlines, exactOutput, fixture, rentLimits } from "../fixture.js";

const require = createRequire(import.meta.url);
const artifacts = "@safe-global/safe-smart-account/build/artifacts/contracts";
const safeAbi = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function enableModule(address module)",
  "function disableModule(address previous, address module)",
  "function setModuleGuard(address guard)",
  "function isModuleEnabled(address module) view returns (bool)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)",
]);
const factoryAbi = parseAbi([
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address)",
  "event ProxyCreation(address indexed proxy, address singleton)",
]);

describe("YieldFlash with official Safe v1.5.0 artifacts", () => {
  for (const variant of ["Safe", "SafeL2"]) {
    it(`executes and isolates authenticated flash plans in a ${variant} proxy`, async () => {
      const f = await fixture();
      const singletonTx = await f.owner.deployContract({
        abi: safeAbi,
        bytecode: require(`${artifacts}/${variant}.sol/${variant}.json`).bytecode as Hex,
      });
      const singleton = (await f.publicClient.waitForTransactionReceipt({ hash: singletonTx })).contractAddress!;
      const factoryTx = await f.owner.deployContract({
        abi: factoryAbi,
        bytecode: require(`${artifacts}/proxies/SafeProxyFactory.sol/SafeProxyFactory.json`).bytecode as Hex,
      });
      const factoryAddress = (await f.publicClient.waitForTransactionReceipt({ hash: factoryTx })).contractAddress!;
      const factory = getContract({
        abi: factoryAbi,
        address: factoryAddress,
        client: { public: f.publicClient, wallet: f.owner },
      });
      const setup = encodeFunctionData({
        abi: safeAbi,
        functionName: "setup",
        args: [[f.owner.account.address], 1n, zeroAddress, "0x", zeroAddress, zeroAddress, 0n, zeroAddress],
      });
      const predicted = (
        await f.publicClient.simulateContract({
          address: factoryAddress,
          abi: factoryAbi,
          functionName: "createProxyWithNonce",
          args: [singleton, setup, 99n],
          account: f.owner.account,
        })
      ).result;
      await factory.write.createProxyWithNonce([singleton, setup, 99n]);
      const safe = getContract({
        abi: safeAbi,
        address: predicted,
        client: { public: f.publicClient, wallet: f.owner },
      });
      assert.equal(await safe.read.VERSION(), "1.5.0");

      const prevalidated = concatHex([
        padHex(f.owner.account.address, { size: 32 }),
        padHex("0x00", { size: 32 }),
        "0x01",
      ]);
      const tx = (target: Address, call: Hex) => [target, 0n, call, 0, 0n, 0n, 0n, zeroAddress, zeroAddress] as const;
      const ownerCall = (target: Address, call: Hex) => safe.write.execTransaction([...tx(target, call), prevalidated]);

      const enable = encodeFunctionData({ abi: safeAbi, functionName: "enableModule", args: [f.flash.address] });
      await ownerCall(predicted, enable);
      assert.equal(await safe.read.isModuleEnabled([f.flash.address]), true);
      const approve = encodeFunctionData({
        abi: f.token0.abi,
        functionName: "approve",
        args: [f.core.address, maxUint256],
      });
      await ownerCall(f.token0.address, approve);

      // Seed physical custody and give the Safe enough tokens for the Flash fee.

      await f.core.write.fund([f.token0.address, predicted, 50n]);
      await f.token0.write.mint([f.core.address, 10_000n]);
      const chainId = BigInt(await f.publicClient.getChainId());
      const key = padHex("0x44", { size: 32 });
      const transfer = encodeFunctionData({
        abi: f.token0.abi,
        functionName: "transfer",
        args: [f.alice.account.address, 7n],
      });
      const plan = {
        chainId,
        safe: predicted,
        core: f.core.address,
        deadline: maxUint256,
        flashToken: f.token0.address,
        flashAmount: 10_000n,
        actions: [{ target: f.token0.address, value: 0n, data: transfer, returnPolicy: 1 }],
        assertions: [
          { account: predicted, token: f.token0.address, minBalance: 42n, minIncrease: 0n, checkIncrease: false },
          {
            account: f.alice.account.address,
            token: f.token0.address,
            minBalance: 0n,
            minIncrease: 7n,
            checkIncrease: true,
          },
        ],
        writeMetadata: true,
        metadataKey: key,
        metadataValue: "0x1234" as Hex,
      };
      const execute = (p: typeof plan) => encodeFunctionData({ abi: f.flash.abi, functionName: "execute", args: [p] });
      await assert.rejects(f.flash.write.execute([plan], { account: f.stranger.account }));
      await assert.rejects(f.flash.write.onYieldOrdersFlash([predicted, f.token0.address, 10_000n, 1n, "0x"]));
      await assert.rejects(ownerCall(f.flash.address, execute({ ...plan, chainId: chainId + 1n })));
      await assert.rejects(ownerCall(f.flash.address, execute({ ...plan, core: f.token0.address })));
      await assert.rejects(
        ownerCall(
          f.flash.address,
          execute({ ...plan, actions: [{ target: predicted, value: 0n, data: enable, returnPolicy: 0 }] }),
        ),
      );
      await assert.rejects(
        ownerCall(
          f.flash.address,
          execute({
            ...plan,
            assertions: [
              { account: predicted, token: f.token0.address, minBalance: 43n, minIncrease: 0n, checkIncrease: false },
            ],
          }),
        ),
      );
      await assert.rejects(
        ownerCall(
          f.flash.address,
          execute({
            ...plan,
            assertions: [
              { account: predicted, token: f.token0.address, minBalance: 0n, minIncrease: 0n, checkIncrease: true },
            ],
          }),
        ),
      );
      assert.equal(await f.token0.read.balanceOf([predicted]), 50n);
      assert.equal(await f.flash.read.readMetadata([predicted, key]), "0x");

      const args = tx(f.flash.address, execute(plan));
      const digest = await safe.read.getTransactionHash([...args, await safe.read.nonce()]);
      const sig = await f.owner.signMessage({ message: { raw: digest } });
      const signed = concatHex([
        `0x${sig.slice(2, 130)}`,
        numberToHex(Number.parseInt(sig.slice(130), 16) + 4, { size: 1 }),
      ]);
      await safe.write.execTransaction([...args, signed], { account: f.stranger.account });
      await assert.rejects(safe.write.execTransaction([...args, signed], { account: f.stranger.account }));
      assert.equal(await f.token0.read.balanceOf([predicted]), 42n);
      assert.equal(await f.token0.read.balanceOf([f.core.address]), 10_001n);
      assert.equal(await f.flash.read.readMetadata([predicted, key]), "0x1234");
      assert.equal(await f.flash.read.readMetadata([f.stranger.account.address, key]), "0x");
      assert.equal(getAddress((await f.core.read.flashContext()).initiator), zeroAddress);

      const invalid = encodeFunctionData({
        abi: f.token0.abi,
        functionName: "transfer",
        args: [f.alice.account.address, 11_000n],
      });
      await assert.rejects(
        ownerCall(
          f.flash.address,
          execute({ ...plan, actions: [{ target: f.token0.address, value: 0n, data: invalid, returnPolicy: 1 }] }),
        ),
      );
      const returns = await f.viem.deployContract("ReturnDataHarness");
      const falseToken = await f.viem.deployContract("FalseReturnToken");
      const action = (functionName: "empty" | "shortWord" | "noncanonical", returnPolicy: number) => ({
        target: returns.address,
        value: 0n,
        data: encodeFunctionData({ abi: returns.abi, functionName }),
        returnPolicy,
      });
      const falseAction = {
        target: falseToken.address,
        value: 0n,
        returnPolicy: 1,
        data: encodeFunctionData({
          abi: falseToken.abi,
          functionName: "transferFrom",
          args: [predicted, f.alice.account.address, 1n],
        }),
      };
      const noFlash = { ...plan, flashToken: zeroAddress, flashAmount: 0n, assertions: [], writeMetadata: true };
      const aliceBefore = await f.token0.read.balanceOf([f.alice.account.address]);
      for (const failed of [
        falseAction,
        action("shortWord", 1),
        action("noncanonical", 2),
        action("empty", 1),
        { target: f.stranger.account.address, value: 0n, data: "0x" as Hex, returnPolicy: 2 },
      ]) {
        for (const original of [noFlash, plan]) {
          await assert.rejects(
            ownerCall(
              f.flash.address,
              execute({
                ...original,
                actions: [...plan.actions, failed],
                metadataValue: "0xff",
              }),
            ),
          );
          assert.equal(await f.token0.read.balanceOf([f.alice.account.address]), aliceBefore);
          assert.equal(await f.flash.read.readMetadata([predicted, key]), "0x1234");
        }
      }
      const large = {
        ...noFlash,
        actions: [action("empty", 2), ...Array.from({ length: 16 }, () => action("noncanonical", 0))],
        assertions: Array.from({ length: 17 }, () => noFlash.safe).map((account) => ({
          account,
          token: f.token0.address,
          minBalance: 42n,
          minIncrease: 0n,
          checkIncrease: false,
        })),
        metadataValue: `0x${"ab".repeat(2050)}` as Hex,
      };
      await ownerCall(f.flash.address, execute(large));
      assert.equal(await f.flash.read.readMetadata([predicted, key]), large.metadataValue);
      await ownerCall(f.flash.address, execute({ ...noFlash, actions: [action("empty", 2)] }));
      const guard = await f.viem.deployContract("BlockingModuleGuard", [f.token0.address]);
      await ownerCall(
        predicted,
        encodeFunctionData({ abi: safeAbi, functionName: "setModuleGuard", args: [guard.address] }),
      );
      await assert.rejects(ownerCall(f.flash.address, execute(plan)));
      assert.equal(await f.token0.read.balanceOf([predicted]), 42n);
      assert.equal(await f.flash.read.readMetadata([predicted, key]), "0x1234");
      await ownerCall(
        predicted,
        encodeFunctionData({
          abi: safeAbi,
          functionName: "disableModule",
          args: ["0x0000000000000000000000000000000000000001", f.flash.address],
        }),
      );
      assert.equal(await safe.read.isModuleEnabled([f.flash.address]), false);
      await ownerCall(
        f.core.address,
        encodeFunctionData({
          abi: f.core.abi,
          functionName: "provide",
          args: [f.market, 0, [{ amount0: 12n, amount1: 0n, minOwnership: [1n, 0n] }], false, maxUint256],
        }),
      );
      const range = await f.core.read.providerState([f.market, 0, predicted, rangeRef]);
      assert.equal(range.account.shares, 12n * 10n ** 18n);
      assert.deepEqual(await f.core.read.getProvidePositions([predicted, 0n, 1n]), [
        { market: f.market, lower: 0, ownership: rangeRef },
      ]);
      assert.deepEqual(await f.core.read.getProvidePositions([f.owner.account.address, 0n, 1n]), []);
      await ownerCall(
        f.core.address,
        encodeFunctionData({
          abi: f.core.abi,
          functionName: "exit",
          args: [f.market, 0, rangeRef, range.account.shares, [0n, 0n], maxUint256],
        }),
      );
      await ownerCall(
        f.core.address,
        encodeFunctionData({
          abi: f.core.abi,
          functionName: "withdraw",
          args: [f.market, 0, predicted, [], [], predicted, 3, [12n, 0n]],
        }),
      );
      assert.equal(await f.token0.read.balanceOf([predicted]), 42n);
      await ownerCall(
        predicted,
        encodeFunctionData({ abi: safeAbi, functionName: "setModuleGuard", args: [zeroAddress] }),
      );
      await ownerCall(predicted, enable);
      const exchange = await f.viem.deployContract("SwapHarness");
      await f.seedRef();
      await f.provide(f.alice.account, 900, 50_000n);
      await f.token0.write.mint([exchange.address, 50_000n]);
      await f.token1.write.mint([exchange.address, 50_000n]);
      await f.token1.write.mint([f.core.address, 30_000n]);
      await f.core.write.fund([f.token1.address, predicted, 3000n]);
      for (const token of [f.token0, f.token1]) {
        for (const spender of [f.core.address, exchange.address]) {
          await ownerCall(
            token.address,
            encodeFunctionData({
              abi: token.abi,
              functionName: "approve",
              args: [spender, maxUint256],
            }),
          );
        }
      }
      const trade = (input: Address, output: Address, supplied: bigint, returned: bigint) => ({
        target: exchange.address,
        returnPolicy: 0,
        value: 0n,
        data: encodeFunctionData({
          abi: exchange.abi,
          functionName: "exchange",
          args: [input, output, supplied, returned],
        }),
      });
      const open = {
        ...plan,
        flashToken: f.token1.address,
        flashAmount: 10_000n,
        writeMetadata: false,
        actions: [
          {
            target: f.core.address,
            returnPolicy: 0,
            value: 0n,
            data: encodeFunctionData({
              abi: f.core.abi,
              functionName: "rent",
              args: [f.market, 0, 10_000n, rentLimits(1000), deadlines],
            }),
          },
          trade(f.token0.address, f.token1.address, 10_000n, 10_000n),
        ],
        assertions: [
          { account: predicted, token: f.token1.address, minBalance: 1000n, minIncrease: 0n, checkIncrease: false },
        ],
      };
      const measured = async (label: string, value: typeof plan) => {
        const hash = await ownerCall(f.flash.address, execute(value));
        const receipt = await f.publicClient.waitForTransactionReceipt({ hash });
        if (process.env.YLD_REPORT_GAS) console.log(`${variant} ${label}: ${receipt.gasUsed} gas`);
      };
      await measured("Multiply-equivalent open", open);
      const order = await f.core.read.orderState([1n]);
      assert.equal(getAddress(order.owner), getAddress(predicted));
      assert.equal(order.live, true);
      assert.deepEqual(await f.core.read.getRentPositions([predicted, 0n, 1n]), [1n]);
      assert.deepEqual(await f.core.read.getRentPositions([f.owner.account.address, 0n, 1n]), []);
      assert.equal(await f.token1.read.balanceOf([predicted]), 13_000n - order.remainingQuote - 1n);

      await measured("Multiply-equivalent close", {
        ...plan,
        flashAmount: 10_100n,
        writeMetadata: false,
        assertions: [
          { account: predicted, token: f.token0.address, minBalance: 0n, minIncrease: 98n, checkIncrease: true },
        ],
        actions: [
          {
            target: f.core.address,
            returnPolicy: 0,
            value: 0n,
            data: encodeFunctionData({
              abi: f.core.abi,
              functionName: "repay",
              args: [1n, 10_000n, 100n, deadlines],
            }),
          },
          trade(f.token1.address, f.token0.address, order.remainingQuote, 10_200n),
        ],
      });
      assert.equal((await f.core.read.orderState([1n])).live, false);

      const resolver = {
        ...open,
        actions: [
          {
            target: f.core.address,
            returnPolicy: 0,
            value: 0n,
            data: encodeFunctionData({
              abi: f.core.abi,
              functionName: "swap",
              args: [f.market, 0, 10_000n, { ...exactOutput(), exactOutput: false }, deadlines],
            }),
          },
          trade(f.token0.address, f.token1.address, 9990n, 10_025n),
        ],
        assertions: [
          { account: predicted, token: f.token1.address, minBalance: 0n, minIncrease: 25n, checkIncrease: true },
        ],
      };
      const balance = await f.token1.read.balanceOf([predicted]);
      const book = await f.core.read.cellState([f.market, -100]);
      await assert.rejects(ownerCall(f.flash.address, execute(resolver)));
      assert.equal(await f.token1.read.balanceOf([predicted]), balance);
      assert.deepEqual(await f.core.read.cellState([f.market, -100]), book);
      resolver.assertions[0].minIncrease = 24n;
      await measured("Resolver-equivalent execution", resolver);
      assert.equal(await f.token1.read.balanceOf([predicted]), balance + 24n);
      await f.backing();
    });
  }
});
