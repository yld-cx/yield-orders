import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { maxUint256 as MAX, parseEventLogs, zeroAddress } from "viem";
import { deployCore } from "./helpers/deploy.js";
import { wide, X } from "./reference.js";
import vectors from "../vectors/golden.json" with { type: "json" };
import type {} from "../artifacts/contracts/test/MockERC20.sol/artifacts.js";
import type {} from "../artifacts/contracts/periphery/YieldOrdersLens.sol/artifacts.js";

describe("partial Repay", async () => {
  const { viem, networkHelpers } = await network.create();
  const client = await viem.getPublicClient();
  const [fee, maker, taker] = await viem.getWalletClients();
  const supplier = { account: maker.account };
  const owner = { account: taker.account };

  async function setup() {
    const first = await viem.deployContract("MockERC20", ["A", "A", 18]);
    const second = await viem.deployContract("MockERC20", ["B", "B", 18]);
    const [asset, quote] = first.address.toLowerCase() < second.address.toLowerCase() ? [first, second] : [second, first];
    const core = await deployCore(viem, fee.account.address);
    for (const token of [asset, quote]) {
      for (const user of [supplier, owner]) {
        await token.write.mint([user.account.address, 100_000n]);
        await token.write.approve([core.address, MAX], user);
      }
    }
    const pairArgs = [asset.address, quote.address, 100, 200n] as const;
    await core.write.createPair(pairArgs);
    const [pair] = await core.read.getPair(pairArgs);
    const createTick = async (direction: 0 | 1, price: number) => {
      const { result } = await core.simulate.createTick([pair, direction, price]);
      await core.write.createTick([pair, direction, price]);
      return result;
    };
    const repay = async (id: bigint, amount: bigint, cap = MAX) => {
      const hash = await core.write.repay([id, amount, cap], owner);
      const receipt = await client.getTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      const [{ args }] = parseEventLogs({ abi: core.abi, logs: receipt.logs, eventName: "TermRepaid" });
      const { timestamp } = await client.getBlock({ blockNumber: receipt.blockNumber });
      return { args, timestamp };
    };
    return { core, asset, quote, createTick, repay };
  }

  function accrued(full: bigint, original: bigint, part: bigint, elapsed: bigint, term: bigint) {
    return (full * part * (elapsed === 0n ? 1n : elapsed) + original * term - 1n) / (original * term);
  }

  it("rounds refunds against the remaining escrow and keeps partial positions in the cursor and Lens", async () => {
    const { core, asset, quote, createTick, repay } = await networkHelpers.loadFixture(setup);
    const tick = await createTick(0, -10_000);
    const lens = await viem.deployContract("YieldOrdersLens", [core.address]);
    const vector = vectors.partialRepay;
    const originalAsset = BigInt(vector.originalAssetRaw);
    await core.write.supply([tick, 17n, false, 0n, MAX, zeroAddress], supplier);
    await core.write.use([tick, originalAsset, MAX, MAX, zeroAddress], owner);
    await core.write.use([tick, 2n, MAX, MAX, zeroAddress], owner);
    const opened = await core.read.getPosition([1n]);
    assert.equal(opened.quotePrincipal, BigInt(vector.originalQuoteRaw));
    assert.equal(opened.originalAssetAmount, originalAsset);
    assert.equal(opened.fullTermYieldAsset, BigInt(vector.originalFullTermYieldRaw));

    const repayVector = async (index: number, cap = MAX) => {
      const step = vector.actions[index];
      const result = await repay(1n, BigInt(step.requestedAssetRaw), cap);
      assert.equal(result.args.quoteUnlocked, BigInt(step.quoteUnlockedRaw));
      assert.equal(result.args.remainingAssetPrincipal, BigInt(step.remainingAssetRaw));
      return result;
    };

    await assert.rejects(core.write.repay([1n, 0n, MAX], owner), /InvalidInput/);
    await assert.rejects(core.write.repay([1n, 1n, MAX], supplier), /Unauthorized/);
    await assert.rejects(core.write.repay([1n, 1n, 0n], owner), /Slippage/);
    const simulated = await client.simulateContract({
      address: core.address,
      abi: core.abi,
      functionName: "repay",
      args: [1n, 1n, 1n],
      account: taker.account.address,
    });
    assert.deepEqual(simulated.result, [2n, 0n]);

    const first = await repayVector(0, 1n);
    assert.equal(first.args.assetPrincipal, 1n);
    assert.equal(first.args.settlement.grossYieldAsset, 1n);
    assert.equal(first.args.settlement.yieldFeeAsset, 0n);
    assert.equal(await core.read.tokenLiability([asset.address]), 4n);
    assert.equal(await core.read.tokenLiability([quote.address]), 6n);

    const second = await repayVector(1);
    const current = await core.read.getPosition([1n]);
    assert.deepEqual(current, {
      ...opened,
      assetAmount: 8n,
      quotePrincipal: 4n,
      remainingYieldAsset: accrued(
        opened.fullTermYieldAsset,
        originalAsset,
        8n,
        second.timestamp - opened.openedAt,
        opened.maturity - opened.openedAt,
      ),
    });
    const portfolio = await lens.read.getPortfolio([taker.account.address, 0n, 2]);
    assert.deepEqual(portfolio.terms[0], { positionId: 1n, position: current });

    await repay(2n, 1n);
    await core.write.settle([tick]);
    assert.equal((await core.read.getTick([tick])).settleCursor, 0n);
    assert.equal(await core.read.tickPositionId([tick, 0n]), 1n);
    assert.equal(await core.read.tickPositionId([tick, 1n]), 2n);
    assert.deepEqual(await core.read.getUsePositions([taker.account.address, 0n, 2n]), [1n, 2n]);

    const capped = await repayVector(2);
    assert.equal(capped.args.assetPrincipal, 8n);
    await assert.rejects(core.read.getPosition([1n]), /NotFound/);
    assert.equal((await core.read.getTick([tick])).settleCursor, 1n);
    assert.equal(await core.read.tickPositionId([tick, 0n]), 0n);
    assert.deepEqual(await core.read.getUsePositions([taker.account.address, 0n, 2n]), [2n]);
    const full = await repay(2n, MAX);
    assert.equal(full.args.assetPrincipal, 1n);
    assert.equal(full.args.quoteUnlocked, 1n);
    assert.equal(full.args.remainingAssetPrincipal, 0n);
    assert.equal((await core.read.getTick([tick])).settleCursor, 2n);
    assert.deepEqual(await core.read.getUsePositions([taker.account.address, 0n, 2n]), []);
    assert.equal(await asset.read.balanceOf([core.address]), 22n);
    assert.equal(await core.read.tokenLiability([asset.address]), 22n);
    assert.equal(await quote.read.balanceOf([core.address]), 0n);
    assert.equal(await core.read.tokenLiability([quote.address]), 0n);
  });

  it("reconciles consecutive Exit-first repayments and closes only the residual in a mixed market", async () => {
    const { core, asset, quote, createTick, repay } = await networkHelpers.loadFixture(setup);
    const tick = await createTick(0, 0);
    const reverse = await createTick(1, 100);
    await core.write.supply([tick, 8_000n, false, 0n, MAX, zeroAddress], supplier);
    await core.write.supply([tick, 4_000n, true, 0n, MAX, zeroAddress], supplier);
    await core.write.supply([reverse, 2_000n, true, 0n, MAX, zeroAddress], supplier);
    await core.write.use([reverse, 500n, MAX, MAX, zeroAddress], owner);
    await core.write.use([tick, 9_000n, MAX, MAX, zeroAddress], owner);
    await core.write.withdraw([tick, 3_000n, false, 0n, 0n, MAX], supplier);
    const original = await core.read.getPosition([2n]);
    const term = original.maturity - original.openedAt;
    const exactAsset = async () => wide(await core.read.tokenLiabilityX36([asset.address]));
    const exactQuote = async () => wide(await core.read.tokenLiabilityX36([quote.address]));
    assert.equal(await exactAsset(), (3_000n - 750n + 506n) * X);
    assert.equal(await exactQuote(), (1_500n + 9_000n) * X);
    let surplus = 0n;

    await networkHelpers.time.setNextBlockTimestamp(original.openedAt + term / 2n);
    for (const part of [1_000n, 4_000n]) {
      const [before, backingAsset, backingQuote] = await Promise.all([core.read.getTick([tick]), exactAsset(), exactQuote()]);
      const fill = part * X;
      const exit = fill < before.exitWorkingX36 ? fill : before.exitWorkingX36;
      const { args, timestamp } = await repay(2n, part);
      const gross = accrued(original.fullTermYieldAsset, 9_000n, part, timestamp - original.openedAt, term);
      const fee = gross / 100n;
      assert.ok(fee > 0n);
      surplus += fee;
      const net = (gross - fee) * X;
      const exitYield = (net * exit) / fill;
      const linkedYield =
        ((net - exitYield) * before.linkedPrincipalX36) / (before.regularPrincipalX36 + before.linkedPrincipalX36);
      assert.deepEqual(args.settlement, {
        grossYieldAsset: gross,
        yieldFeeAsset: fee,
        exitFillX36: exit,
        fundedYieldX36: { exit: exitYield, linked: linkedYield, regular: net - exitYield - linkedYield },
      });
      assert.equal(args.quoteUnlocked, part);
      assert.equal(args.remainingAssetPrincipal, before.workingSupply - part);
      const after = await core.read.getTick([tick]);
      assert.equal(after.workingSupply, before.workingSupply - part);
      assert.equal(after.exitWorkingX36, before.exitWorkingX36 - exit);
      assert.equal(after.availableX36, before.availableX36 + fill - exit);
      assert.equal(after.settleCursor, 0n);
      assert.equal(await exactAsset(), backingAsset + fill + net);
      assert.equal(await exactQuote(), backingQuote - fill);
      assert.equal(await asset.read.balanceOf([core.address]), (await core.read.tokenLiability([asset.address])) + surplus);
      assert.equal(await quote.read.balanceOf([core.address]), await core.read.tokenLiability([quote.address]));
    }

    assert.equal((await core.read.getTick([tick])).exitWorkingX36, 0n);
    await networkHelpers.time.increaseTo(original.maturity);
    const mature = await core.read.getPosition([2n]);
    assert.equal(mature.assetAmount, 4_000n);
    assert.equal(mature.quotePrincipal, 4_000n);
    assert.equal(mature.remainingYieldAsset, 0n);
    assert.equal(await core.read.pendingSettlement([tick]), true);
    await assert.rejects(core.write.repay([2n, 1n, MAX], owner), /InvalidState/);
    const assetBefore = await exactAsset();
    const quoteBefore = await exactQuote();
    const closeHash = await core.write.settle([tick]);
    const receipt = await client.getTransactionReceipt({ hash: closeHash });
    const [{ args: closed }] = parseEventLogs({ abi: core.abi, logs: receipt.logs, eventName: "Closed" });
    assert.equal(closed.positionId, 2n);
    assert.equal(closed.quotePrincipal, 4_000n);
    assert.equal(closed.conversion.fillX36.regular + closed.conversion.fillX36.linked, 4_000n * X);
    assert.equal(await exactAsset(), assetBefore);
    const fees = closed.conversion.fees.regular + closed.conversion.fees.linked;
    assert.equal(await exactQuote(), quoteBefore - fees * X);
    assert.equal(await quote.read.balanceOf([core.address]), (await core.read.tokenLiability([quote.address])) + fees);
    assert.equal(await asset.read.balanceOf([core.address]), (await core.read.tokenLiability([asset.address])) + surplus);
    assert.equal((await core.read.getTick([tick])).workingSupply, 0n);
    assert.equal((await core.read.getTick([tick])).settleCursor, 1n);
    assert.deepEqual(await core.read.getUsePositions([taker.account.address, 0n, 2n]), [1n]);
    await assert.rejects(core.read.getPosition([2n]), /NotFound/);
  });
});
