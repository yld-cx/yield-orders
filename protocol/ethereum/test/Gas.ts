import { surplus } from "./helpers/custody.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, encodeFunctionData, keccak256, size, zeroAddress, type Hex } from "viem";
import { COMPILER_DESCRIPTION, PROTOCOL_VERSION } from "../hardhat.config.js";
import type {} from "../artifacts/contracts/test/MockERC20.sol/artifacts.js";
import type {} from "../artifacts/contracts/test/FlashBorrowerHarness.sol/artifacts.js";
import type {} from "../artifacts/contracts/periphery/YieldOrdersLens.sol/artifacts.js";
import { readArtifact } from "../scripts/deployment.js";

const MAX = 2n ** 256n - 1n;
const E = 10n ** 18n;
describe("lifecycle gas", async () => {
  const { viem, networkHelpers } = await network.create();
  const client = await viem.getPublicClient();
  const [fee, supplier, taker] = await viem.getWalletClients();
  it("records successful lifecycle actions using the current implementation", async () => {
    const asset = await viem.deployContract("MockERC20", ["Asset", "AST", 18]);
    const quote = await viem.deployContract("MockERC20", ["Quote", "QUO", 18]);
    const market = await viem.deployContract("YieldOrders", [fee.account.address]);
    await market.write.createPair([asset.address, quote.address, 100, 1n]);
    const [pair] = await market.read.getPair([asset.address, quote.address, 100, 1n]);
    const direction = asset.address.toLowerCase() < quote.address.toLowerCase() ? 0 : 1;
    const { result: tick } = await market.simulate.createTick([pair, direction, 0]);
    await market.write.createTick([pair, direction, 0]);
    for (const token of [asset, quote])
      for (const user of [supplier, taker]) {
        await token.write.mint([user.account.address, 10n ** 25n]);
        await token.write.approve([market.address, MAX], { account: user.account });
      }
    const gas: Record<string, string> = {};
    const record = async (name: string, tx: Promise<Hex>) => {
      const receipt = await client.getTransactionReceipt({ hash: await tx });
      assert.equal(receipt.status, "success");
      gas[name] = receipt.gasUsed.toString();
      for (const token of [asset, quote]) {
        assert.ok(
          (await token.read.balanceOf([market.address])) >= (await market.read.tokenLiability([token.address])),
        );
      }
    };
    await record("Supply", market.write.supply([tick, 1000n * E, zeroAddress], { account: supplier.account }));
    const borrower = await viem.deployContract("FlashBorrowerHarness", [market.address]);
    await asset.write.mint([borrower.address, E / 100n]);
    await record("Flash", borrower.write.borrow([asset.address, 100n * E]));
    await record("Use", market.write.use([tick, 100n * E, MAX, MAX, zeroAddress], { account: taker.account }));
    const position = await market.read.getPosition([1n]);
    await networkHelpers.time.setNextBlockTimestamp(position.openedAt + 3600n);
    await record("Repay", market.write.repay([1n, MAX], { account: taker.account }));
    await record("WithdrawUnvested", market.write.withdraw([tick, 10n * E, 0n, MAX], { account: supplier.account }));
    await record("Swap", market.write.swap([tick, 100n * E, MAX, 0n, MAX, zeroAddress], { account: taker.account }));
    await market.write.use([tick, 100n * E, MAX, MAX, zeroAddress], { account: taker.account });
    const mature = await market.read.getPosition([2n]);
    await networkHelpers.time.setNextBlockTimestamp(mature.maturity);
    await record("Close", market.write.close([2n]));
    await record("Withdraw", market.write.withdraw([tick, 100n * E, 0n, MAX], { account: supplier.account }));
    await record("Collect", market.write.collect([tick], { account: supplier.account }));
    await record("FeeCollection", market.write.collectProtocolFees([quote.address, await surplus(market, quote)]));
    const artifact = await readArtifact();
    console.log(
      JSON.stringify({
        version: PROTOCOL_VERSION,
        compiler: COMPILER_DESCRIPTION,
        runtimeBytes: (artifact.deployedBytecode.length - 2) / 2,
        creationBytes: (artifact.bytecode.length - 2) / 2,
        gas,
      }),
    );
  });

  it("measures maximum-depth market and range queries with occupied levels", async () => {
    const asset = await viem.deployContract("MockERC20", ["A", "A", 18]);
    const quote = await viem.deployContract("MockERC20", ["B", "B", 6]);
    const core = await viem.deployContract("YieldOrders", [fee.account.address]);
    const lens = await viem.deployContract("YieldOrdersLens", [core.address]);
    for (const token of [asset, quote]) {
      await token.write.mint([supplier.account.address, 1_000_000n]);
      await token.write.approve([core.address, MAX], { account: supplier.account });
    }
    const pairs: bigint[] = [];
    for (const duration of [1n, 2n]) {
      const pairArgs = [asset.address, quote.address, 100, duration] as const;
      const [pair] = await core.read.getPair(pairArgs);
      await core.write.createPair(pairArgs);
      pairs.push(pair);
      for (const dir of [0, 1]) {
        for (let group = 0; group < 8; ++group) {
          const calls: Hex[] = [];
          for (let offset = 0; offset < 8; ++offset) {
            const price = (group * 8 + offset) * 100 + (dir === 0 ? 100 : 0);
            const tick = BigInt(
              keccak256(
                encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }, { type: "int32" }], [pair, dir, price]),
              ),
            );
            calls.push(encodeFunctionData({ abi: core.abi, functionName: "createTick", args: [pair, dir, price] }));
            calls.push(
              encodeFunctionData({ abi: core.abi, functionName: "supply", args: [tick, 1_000n, zeroAddress] }),
            );
          }
          await core.write.multicall([calls], { account: supplier.account });
        }
      }
    }

    const read = async (data: Hex) => {
      const gas = await client.estimateGas({ to: lens.address, data });
      const result = await client.call({ to: lens.address, data, gas: 10_000_000n });
      assert.ok(result.data);
      return { gas: gas.toString(), returnBytes: size(result.data) };
    };
    const abi = lens.abi;
    const reference = await read(encodeFunctionData({ abi, functionName: "getReference", args: [pairs[0]] }));
    const range = await read(encodeFunctionData({ abi, functionName: "getTicks", args: [pairs[0], 0, 0, 6400, 64] }));
    const multiMarket = await read(encodeFunctionData({ abi, functionName: "getMarkets", args: [pairs, 64, 64] }));
    const result = await lens.read.getMarkets([pairs, 64, 64]);
    assert.equal(result.flatMap((market) => [...market.asks.ticks, ...market.bids.ticks]).length, 256);
    console.log(JSON.stringify({ lens: { reference, range, multiMarket } }));
  });
});
