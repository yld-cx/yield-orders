import { deployCore } from "./helpers/deploy.js";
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
    const market = await deployCore(viem, fee.account.address);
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
    await record(
      "Supply",
      market.write.supply([tick, 1000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: supplier.account }),
    );
    const borrower = await viem.deployContract("FlashBorrowerHarness", [market.address]);
    await asset.write.mint([borrower.address, E / 100n]);
    await record("Flash", borrower.write.borrow([asset.address, 100n * E]));
    await record("Use", market.write.use([tick, 100n * E, MAX, MAX, zeroAddress], { account: taker.account }));
    const position = await market.read.getPosition([1n]);
    await networkHelpers.time.setNextBlockTimestamp(position.openedAt + 3600n);
    const snapshot = await networkHelpers.takeSnapshot();
    await record("PartialRepay", market.write.repay([1n, 40n * E, MAX], { account: taker.account }));
    await record("RemainingRepay", market.write.repay([1n, MAX, MAX], { account: taker.account }));
    await snapshot.restore();
    await networkHelpers.time.setNextBlockTimestamp(position.openedAt + 3600n);
    await record("Repay", market.write.repay([1n, MAX, MAX], { account: taker.account }));
    await record(
      "WithdrawUnvested",
      market.write.withdraw([tick, 10n * E, false, 0n, 0n, MAX], { account: supplier.account }),
    );
    await record("Swap", market.write.swap([tick, 100n * E, MAX, 0n, MAX, zeroAddress], { account: taker.account }));
    await market.write.use([tick, 100n * E, MAX, MAX, zeroAddress], { account: taker.account });
    const mature = await market.read.getPosition([2n]);
    await networkHelpers.time.setNextBlockTimestamp(mature.maturity);
    await record("Close", market.write.close([2n]));
    await record(
      "Withdraw",
      market.write.withdraw([tick, 100n * E, false, 0n, 0n, MAX], { account: supplier.account }),
    );
    await record("Collect", market.write.collect([tick, false], { account: supplier.account }));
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

  it("measures mixed settlement, fractional claims, warm and cold execution, and complete withdrawals", async () => {
    const first = await viem.deployContract("MockERC20", ["A", "A", 18]);
    const second = await viem.deployContract("MockERC20", ["B", "B", 6]);
    const [token0, token1] =
      first.address.toLowerCase() < second.address.toLowerCase() ? [first, second] : [second, first];
    const core = await deployCore(viem, fee.account.address);
    const borrower = await viem.deployContract("FlashBorrowerHarness", [core.address]);
    for (const token of [token0, token1]) {
      for (const user of [supplier, taker]) {
        await token.write.mint([user.account.address, 10n ** 25n]);
        await token.write.approve([core.address, MAX], { account: user.account });
      }
      await token.write.mint([borrower.address, 20_000n * E]);
      await borrower.write.approve([token.address, MAX]);
    }
    await core.write.createPair([token0.address, token1.address, 100, 1n]);
    const [pair] = await core.read.getPair([token0.address, token1.address, 100, 1n]);
    const { result: tick0 } = await core.simulate.createTick([pair, 0, 0]);
    const { result: tick1 } = await core.simulate.createTick([pair, 1, 100]);
    await core.write.createTick([pair, 0, 0]);
    await core.write.createTick([pair, 1, 100]);
    const gas: Record<string, string> = {};
    const record = async (label: string, tx: Promise<Hex>) => {
      const receipt = await client.getTransactionReceipt({ hash: await tx });
      assert.equal(receipt.status, "success");
      gas[label] = receipt.gasUsed.toString();
      for (const token of [token0, token1]) {
        assert.ok((await core.read.tokenLiability([token.address])) <= (await token.read.balanceOf([core.address])));
      }
    };
    await record(
      "LinkedSupply",
      core.write.supply([tick0, 1000n * E, true, 0n, MAX, zeroAddress], { account: supplier.account }),
    );
    await core.write.supply([tick1, 800n * E, true, 0n, MAX, zeroAddress], { account: supplier.account });
    await core.write.supply([tick0, 1000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: supplier.account,
    });
    const loan = encodeFunctionData({
      abi: core.abi,
      functionName: "use",
      args: [tick0, 400n * E, MAX, MAX, zeroAddress],
    });
    await borrower.write.run([[loan]]);
    const term = await core.read.getPosition([1n]);
    await networkHelpers.time.setNextBlockTimestamp(term.openedAt + 3_600n);
    const { shares } = await core.read.getEarnPosition([supplier.account.address, tick0, true]);
    await record(
      "LinkedWithdraw",
      core.write.withdraw([tick0, shares / 3n, true, 0n, 0n, MAX], { account: supplier.account }),
    );
    const repaySnapshot = await networkHelpers.takeSnapshot();
    const partial = encodeFunctionData({ abi: core.abi, functionName: "repay", args: [1n, 200n * E, MAX] });
    await record("MixedPartialRepayInFlash", borrower.write.borrowWithActions([token0.address, E, [partial]]));
    await repaySnapshot.restore();
    const repay = encodeFunctionData({ abi: core.abi, functionName: "repay", args: [1n, MAX, MAX] });
    await record("LinkedRepayInFlash", borrower.write.borrowWithActions([token0.address, E, [repay]]));
    await borrower.write.approve([token0.address, MAX]);
    await borrower.write.approve([token1.address, MAX]);
    await record(
      "MixedLinkedSwap",
      core.write.swap([tick0, 100n * E, MAX, 0n, MAX, zeroAddress], { account: taker.account }),
    );
    await record("LinkedSwap", core.write.swap([tick1, 2n * E, MAX, 0n, MAX, zeroAddress], { account: taker.account }));
    const swap = encodeFunctionData({
      abi: core.abi,
      functionName: "swap",
      args: [tick1, 2n * E, MAX, 0n, MAX, zeroAddress],
    });
    await record("LinkedSwapInFlash", borrower.write.borrowWithActions([token1.address, E, [swap]]));
    await borrower.write.approve([token1.address, MAX]);
    await borrower.write.run([[loan]]);
    await borrower.write.run([[loan]]);
    const close = encodeFunctionData({ abi: core.abi, functionName: "close", args: [2n] });
    const maturity = (await core.read.getPosition([3n])).maturity;
    await networkHelpers.time.setNextBlockTimestamp(maturity);
    await record("LinkedClose", core.write.close([2n]));
    const otherClose = encodeFunctionData({ abi: core.abi, functionName: "close", args: [3n] });
    await record("LinkedCloseInFlash", borrower.write.borrowWithActions([token1.address, E, [otherClose]]));
    await assert.rejects(borrower.write.borrowWithActions([token1.address, E, [close]]));
    await core.write.use([tick1, 100n * E, MAX, MAX, zeroAddress], { account: taker.account });
    await networkHelpers.time.increase(3_600);
    await record("LinkedRepay", core.write.repay([4n, MAX, MAX], { account: taker.account }));
    await record("LinkedCollect", core.write.collect([tick0, true], { account: supplier.account }));
    const fractional = await core.read.getEarnPosition([supplier.account.address, tick0, true]);
    assert.ok(fractional.legs.some((leg) => leg.outstandingYield.hi !== 0n || leg.outstandingYield.lo !== 0n));
    const swapArgs = [tick0, 3n * E, MAX, 0n, MAX, zeroAddress] as const;
    const mixedSwap = encodeFunctionData({ abi: core.abi, functionName: "swap", args: swapArgs });
    const takerOptions = { account: taker.account };
    const snapshot = await networkHelpers.takeSnapshot();
    await record("SingleMixedSwapBatch", core.write.multicall([[mixedSwap]], takerOptions));
    await snapshot.restore();
    await record("TwoMixedSwapsBatch", core.write.multicall([[mixedSwap, mixedSwap]], takerOptions));
    gas.WarmMixedSwapMarginal = (BigInt(gas.TwoMixedSwapsBatch) - BigInt(gas.SingleMixedSwapBatch)).toString();
    const supplierOptions = { account: supplier.account };
    await record("CompleteLinkedRedemption", core.write.withdraw([tick0, MAX, true, 0n, 0n, MAX], supplierOptions));
    assert.equal((await core.read.getTick([tick0])).totalShares, 0n);
    await record("RegularMaximumWithdrawal", core.write.withdraw([tick0, MAX, false, 0n, 0n, MAX], supplierOptions));
    assert.equal((await core.read.getTick([tick0])).regularPrincipalX36 < 10n ** 36n, true);
    console.log(JSON.stringify({ linkedGas: gas }));
  });

  it("measures maximum-depth market and range queries with occupied levels", async () => {
    const asset = await viem.deployContract("MockERC20", ["A", "A", 18]);
    const quote = await viem.deployContract("MockERC20", ["B", "B", 6]);
    const core = await deployCore(viem, fee.account.address);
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
              encodeFunctionData({
                abi: core.abi,
                functionName: "supply",
                args: [tick, 1_000n, false, 0n, (1n << 256n) - 1n, zeroAddress],
              }),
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
