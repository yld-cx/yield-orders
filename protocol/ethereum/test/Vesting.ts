import { wide } from "./reference.js";
import { withdrawal as withdrawalResult } from "./helpers/results.js";
import { directionalEarn, tickAmounts } from "./helpers/positions.js";
import { deployCore } from "./helpers/deploy.js";
import { surplus } from "./helpers/custody.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, encodeFunctionData, getContract, keccak256, parseEventLogs, zeroAddress, maxUint256 } from "viem";
import protocolAbiJson from "../abi/YieldOrders.json" with { type: "json" };
import type { YieldOrders$Type } from "../artifacts/contracts/YieldOrders.sol/artifacts.js";
import { mockERC20Abi } from "./abi/mocks.js";
import { withSimulatedActions } from "./helpers/simulation.js";

const abi = protocolAbiJson as unknown as YieldOrders$Type["abi"];
const E = 10n ** 18n;
const DAY = 86_400n;
const MAX = 2n ** 256n - 1n;
const X = 10n ** 36n;

describe("provider Yield vesting", async () => {
  const { viem, networkHelpers } = await network.create();
  const [fee, alice, bob, taker] = await viem.getWalletClients();
  const client = await viem.getPublicClient();

  async function setup() {
    const asset = await viem.deployContract("MockERC20", ["Asset", "AST", 18]);
    const quote = await viem.deployContract("MockERC20", ["Quote", "QUO", 18]);
    const deployed = await deployCore(viem, fee.account.address);
    const market = withSimulatedActions(
      getContract({ address: deployed.address, abi, client: { public: client, wallet: fee } }),
      client,
      abi,
      alice.account.address,
      taker.account.address,
    );
    const ast = getContract({ address: asset.address, abi: mockERC20Abi, client: { public: client, wallet: fee } });
    const quo = getContract({ address: quote.address, abi: mockERC20Abi, client: { public: client, wallet: fee } });
    await market.write.createPair([ast.address, quo.address, 100, 1n]);
    const [pairId] = await market.read.getPair([ast.address, quo.address, 100, 1n]);
    const direction = ast.address.toLowerCase() < quo.address.toLowerCase() ? 0 : 1;
    const tickId = BigInt(
      keccak256(
        encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }, { type: "int32" }], [pairId, direction, 0]),
      ),
    );
    await market.write.createTick([pairId, direction, 0]);
    for (const who of [alice, bob, taker]) {
      await ast.write.mint([who.account.address, 10n ** 30n]);
      await quo.write.mint([who.account.address, 10n ** 30n]);
      await ast.write.approve([market.address, MAX], { account: who.account });
      await quo.write.approve([market.address, MAX], { account: who.account });
    }
    const deadline = async () => (await client.getBlock()).timestamp + 2n * DAY;
    const fund = async (amount = 100n * E) => {
      const q = await market.simulate.previewUse([tickId, amount]);
      await market.write.use([tickId, amount, q.fullTermYieldAsset, await deadline(), zeroAddress], {
        account: taker.account,
      });
      await networkHelpers.time.increase(3_600);
      await market.write.repay([(await market.read.nextPositionId()) - 1n, maxUint256, q.fullTermYieldAsset], {
        account: taker.account,
      });
    };
    const checkAsset = async () => {
      const t = tickAmounts(await market.read.getTick([tickId]));
      assert.ok((await market.read.tokenLiability([ast.address])) >= t.availableSupply);
      assert.ok((await ast.read.balanceOf([market.address])) >= (await market.read.tokenLiability([ast.address])));
    };
    const withdrawn = async (hash: `0x${string}`) =>
      withdrawalResult(
        parseEventLogs({ abi, logs: (await client.getTransactionReceipt({ hash })).logs, eventName: "Withdrawn" })[0]
          .args,
      );
    const collected = async (hash: `0x${string}`) =>
      parseEventLogs({ abi, logs: (await client.getTransactionReceipt({ hash })).logs, eventName: "Collected" });
    return { market, ast, tickId, deadline, fund, checkAsset, withdrawn, collected };
  }

  it("resets Supply and Collect timestamps and blocks same-timestamp Withdraw", async () => {
    const { market, tickId, collected } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 100n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    let p = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(p.timestamp, (await client.getBlock()).timestamp);
    assert.equal(p.vestingElapsedSeconds, 0n);
    await assert.rejects(
      market.write.multicall(
        [
          [
            encodeFunctionData({ abi, functionName: "collect", args: [tickId, false] }),
            encodeFunctionData({ abi, functionName: "withdraw", args: [tickId, 1n, false, 0n, 0n, MAX] }),
          ],
        ],
        { account: alice.account },
      ),
    );
    const hash = await market.write.collect([tickId, false], { account: alice.account });
    assert.equal((await collected(hash)).length, 1);
    p = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(p.timestamp, (await client.getBlock()).timestamp);
    await market.write.withdraw([tickId, 1n, false, 0n, 0n, (1n << 256n) - 1n], { account: alice.account });
    assert.equal((await directionalEarn(market, client, alice.account.address, tickId)).timestamp, p.timestamp);
  });

  it("collects zero, partial-term and full-term Yield while retaining unpaid Yield", async () => {
    const { market, tickId, fund, collected, checkAsset } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await fund();
    let p = await directionalEarn(market, client, alice.account.address, tickId);
    assert.ok(p.outstandingActiveYieldAsset > 0n);
    assert.equal(
      p.claimableActiveYieldAsset,
      (BigInt(p.outstandingActiveYieldAsset) * BigInt(p.vestingElapsedSeconds)) / DAY,
    );
    const before = await market.simulate.previewCollect([tickId, alice.account.address]);
    assert.equal(before.totalAssetOut, (wide(p.exact.outstandingYield) * p.vestingElapsedSeconds) / DAY / X);
    const hash = await market.write.multicall(
      [
        [
          encodeFunctionData({ abi, functionName: "collect", args: [tickId, false] }),
          encodeFunctionData({ abi, functionName: "collect", args: [tickId, false] }),
        ],
      ],
      { account: alice.account },
    );
    const paid = await collected(hash);
    assert.ok(paid[0].args.assetOut > 0n);
    assert.equal(paid[1].args.assetOut, 0n);
    p = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(p.claimableActiveYieldAsset, 0n);
    assert.ok(p.outstandingActiveYieldAsset > 0n);
    assert.deepEqual(await market.read.getEarnPositions([alice.account.address, 0n, 10n]), [{ tickId, linked: false }]);
    await networkHelpers.time.increase(Number(DAY));
    const full = await market.simulate.previewCollect([tickId, alice.account.address]);
    assert.equal(full.activeYieldAsset, p.outstandingActiveYieldAsset);
    assert.equal(full.totalAssetOut, full.activeYieldAsset);
    await market.write.collect([tickId, false], { account: alice.account });
    assert.equal(
      (await directionalEarn(market, client, alice.account.address, tickId)).outstandingActiveYieldAsset,
      0n,
    );
    await checkAsset();
  });

  it("vests newly repaid Yield from the provider timestamp and restarts after a zero-value Collect", async () => {
    const { market, tickId, deadline, collected, checkAsset } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    const supplied = await directionalEarn(market, client, alice.account.address, tickId);
    const [, full] = await market.read.quoteUse([tickId, 100n * E]);
    await market.write.use([tickId, 100n * E, full, await deadline(), zeroAddress], { account: taker.account });
    await networkHelpers.time.increase(12 * 3_600);
    await market.write.repay([1n, maxUint256, full], { account: taker.account });
    const funded = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(funded.timestamp, supplied.timestamp);
    assert.ok(funded.outstandingActiveYieldAsset > 0n);
    assert.equal(
      funded.claimableActiveYieldAsset,
      (BigInt(funded.outstandingActiveYieldAsset) * BigInt(funded.vestingElapsedSeconds)) / DAY,
    );
    assert.ok(funded.vestingElapsedSeconds >= DAY / 2n);
    const first = await market.write.multicall(
      [
        [
          encodeFunctionData({ abi, functionName: "collect", args: [tickId, false] }),
          encodeFunctionData({ abi, functionName: "collect", args: [tickId, false] }),
        ],
      ],
      { account: alice.account },
    );
    const events = await collected(first);
    const firstEvent = events[0].args;
    assert.equal(
      firstEvent.assetOut,
      (funded.outstandingActiveYieldAsset * ((await client.getBlock()).timestamp - supplied.timestamp)) / DAY,
    );
    assert.equal(events[1].args.assetOut, 0n);
    const remaining = await directionalEarn(market, client, alice.account.address, tickId);
    assert.ok(remaining.outstandingActiveYieldAsset > 0n);
    const afterReset = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(afterReset.timestamp, (await client.getBlock()).timestamp);
    assert.equal(afterReset.claimableActiveYieldAsset, 0n);
    assert.equal(afterReset.outstandingActiveYieldAsset, remaining.outstandingActiveYieldAsset);
    await networkHelpers.time.increase(Number(DAY));
    assert.equal(
      (await directionalEarn(market, client, alice.account.address, tickId)).claimableActiveYieldAsset,
      remaining.outstandingActiveYieldAsset,
    );
    await market.write.collect([tickId, false], { account: alice.account });
    await checkAsset();
  });

  it("restarts outstanding Yield on additional Supply with and without preceding Collect", async () => {
    const { market, tickId, fund } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await fund();
    const old = await directionalEarn(market, client, alice.account.address, tickId);
    await market.write.supply([tickId, 10n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    let p = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(p.outstandingActiveYieldAsset, old.outstandingActiveYieldAsset);
    assert.equal(p.claimableActiveYieldAsset, 0n);
    await networkHelpers.time.increase(3_600);
    const claim = await market.simulate.previewCollect([tickId, alice.account.address]);
    const hash = await market.write.collect([tickId, false], { account: alice.account });
    assert.ok(hash);
    p = await directionalEarn(market, client, alice.account.address, tickId);
    assert.ok(p.outstandingActiveYieldAsset < old.outstandingActiveYieldAsset);
    assert.ok(claim.activeYieldAsset > 0n);
    await market.write.supply([tickId, 10n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    assert.equal((await directionalEarn(market, client, alice.account.address, tickId)).claimableActiveYieldAsset, 0n);
  });

  it("releases attributable Yield and accrues every Unvested Yield as protocol fees", async () => {
    const { market, ast, tickId, fund, withdrawn, checkAsset } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: bob.account,
    });
    await fund();
    const before = await directionalEarn(market, client, alice.account.address, tickId);
    const sumBefore = (await market.read.getDomain([tickId, 0])).sums.yield;
    const feeBefore = await surplus(market, ast);
    const bobBefore = await directionalEarn(market, client, bob.account.address, tickId);
    const balanceBefore = await ast.read.balanceOf([alice.account.address]);
    const hash = await market.write.withdraw([tickId, 500n * E, false, 0n, 0n, (1n << 256n) - 1n], {
      account: alice.account,
    });
    const w = await withdrawn(hash);
    const block = await client.getBlock({ blockNumber: (await client.getTransactionReceipt({ hash })).blockNumber });
    const elapsed = block.timestamp - before.timestamp;
    const outstanding = wide(before.exact.outstandingYield);
    const attributable = outstanding / 2n;
    const vested = (attributable * elapsed) / DAY;
    assert.equal(w.yieldAssetOut, vested / X);
    assert.equal(w.unvestedYieldX36, attributable - vested);
    assert.equal((await ast.read.balanceOf([alice.account.address])) - balanceBefore, w.assetOut);
    const after = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(wide(after.exact.outstandingYield), outstanding - attributable);
    assert.equal(after.exact.vestedCredit, vested % X);
    assert.deepEqual((await market.read.getDomain([tickId, 0])).sums.yield, sumBefore);
    assert.equal((await surplus(market, ast)) - feeBefore, w.unvestedYield);
    assert.equal(
      (await directionalEarn(market, client, bob.account.address, tickId)).outstandingActiveYieldAsset,
      bobBefore.outstandingActiveYieldAsset,
    );
    assert.ok(
      (await directionalEarn(market, client, bob.account.address, tickId)).outstandingActiveYieldAsset >
        (await directionalEarn(market, client, bob.account.address, tickId)).claimableActiveYieldAsset,
    );
    const second = await market.write.withdraw([tickId, MAX, false, 0n, 0n, (1n << 256n) - 1n], {
      account: alice.account,
    });
    const secondEvent = await withdrawn(second);
    assert.ok(secondEvent.unvestedYield > 0n);
    assert.equal(secondEvent.unvestedYield + secondEvent.yieldAssetOut, after.outstandingActiveYieldAsset);
    assert.equal((await directionalEarn(market, client, alice.account.address, tickId)).activePrincipal, 0n);
    assert.equal(
      (await directionalEarn(market, client, alice.account.address, tickId)).outstandingActiveYieldAsset,
      0n,
    );
    assert.equal((await surplus(market, ast)) - feeBefore, w.unvestedYield + secondEvent.unvestedYield);
    await checkAsset();
  });

  it("accrues Unvested Yield with only Working liquidity and with a sole provider", async () => {
    const { market, ast, tickId, fund, deadline, withdrawn, checkAsset } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 100n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await market.write.supply([tickId, 100n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: bob.account });
    await fund(100n * E);
    const q = await market.simulate.previewUse([tickId, 200n * E]);
    await market.write.use([tickId, 200n * E, q.fullTermYieldAsset, await deadline(), zeroAddress], {
      account: taker.account,
    });
    assert.equal((await market.read.getTick([tickId])).availableSupply, 0n);
    const liabilityBefore = await market.read.tokenLiability([ast.address]);
    const feeBeforeWorking = await surplus(market, ast);
    const sumBeforeWorking = (await market.read.getDomain([tickId, 0])).sums.yield;
    const hash = await market.write.withdraw([tickId, 100n * E, false, 0n, 0n, (1n << 256n) - 1n], {
      account: alice.account,
    });
    const w = await withdrawn(hash);
    assert.equal(w.availableAssetOut, 0n);
    assert.equal(w.workingToExit, 100n * E);
    assert.ok(w.unvestedYield > 0n);
    assert.equal((await surplus(market, ast)) - feeBeforeWorking, w.unvestedYield);
    assert.deepEqual((await market.read.getDomain([tickId, 0])).sums.yield, sumBeforeWorking);
    assert.equal(await market.read.tokenLiability([ast.address]), liabilityBefore - w.yieldAssetOut - w.unvestedYield);
    assert.ok((await directionalEarn(market, client, bob.account.address, tickId)).outstandingActiveYieldAsset > 0n);
    await checkAsset();
    const p = await market.read.getPosition([2n]);
    await market.write.repay([2n, maxUint256, p.fullTermYieldAsset], { account: taker.account });
    assert.ok((await market.simulate.previewCollect([tickId, alice.account.address])).exitAsset > 0n);
    assert.ok((await directionalEarn(market, client, alice.account.address, tickId)).outstandingExitYieldAsset > 0n);
    await market.write.collect([tickId, false], { account: alice.account });
    assert.ok((await directionalEarn(market, client, alice.account.address, tickId)).outstandingExitYieldAsset > 0n);
    await networkHelpers.time.increase(Number(DAY));
    await market.write.collect([tickId, false], { account: alice.account });
    assert.equal((await directionalEarn(market, client, alice.account.address, tickId)).outstandingExitYieldAsset, 0n);
    await checkAsset();
    // A separate Tick state with only one supplier sends Unvested Yield to the immutable fee recipient.
    const solo = await networkHelpers.loadFixture(setup);
    await solo.market.write.supply([solo.tickId, 100n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await solo.fund(50n * E);
    const feeBefore = await surplus(solo.market, solo.ast);
    const soloHash = await solo.market.write.withdraw([solo.tickId, MAX, false, 0n, 0n, (1n << 256n) - 1n], {
      account: alice.account,
    });
    const unvested = (await solo.withdrawn(soloHash)).unvestedYield;
    assert.ok(unvested > 0n);
    assert.equal((await surplus(solo.market, solo.ast)) - feeBefore, unvested);
    await solo.checkAsset();
  });

  it("retains funded Yield through complete Swap and Active generation rollover", async () => {
    const { market, tickId, fund, deadline, checkAsset } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await fund();
    const originalTimestamp = (await directionalEarn(market, client, alice.account.address, tickId)).timestamp;
    await market.write.swap([tickId, 1_000n * E, 1_000n * E, 0n, await deadline(), zeroAddress], {
      account: taker.account,
    });
    assert.equal((await market.read.getDomain([tickId, 0])).generation, 1n);
    const p = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(p.timestamp, originalTimestamp);
    assert.equal(p.activePrincipal, 0n);
    assert.ok(p.outstandingActiveYieldAsset > 0n);
    assert.deepEqual(await market.read.getEarnPositions([alice.account.address, 0n, 10n]), [{ tickId, linked: false }]);
    await networkHelpers.time.increase(Number(DAY));
    assert.equal(
      (await market.simulate.previewCollect([tickId, alice.account.address])).activeYieldAsset,
      p.outstandingActiveYieldAsset,
    );
    await market.write.collect([tickId, false], { account: alice.account });
    await checkAsset();
  });

  it("retains previously allocated Yield after complete Close", async () => {
    const { market, tickId, fund, deadline, checkAsset } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await fund();
    const original = await directionalEarn(market, client, alice.account.address, tickId);
    const q = await market.simulate.previewUse([tickId, 1_000n * E]);
    await market.write.use([tickId, 1_000n * E, q.fullTermYieldAsset, await deadline(), zeroAddress], {
      account: taker.account,
    });
    const position = await market.read.getPosition([2n]);
    await networkHelpers.time.setNextBlockTimestamp(Number(position.maturity));
    await market.write.close([2n], { account: taker.account });
    const p = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(p.timestamp, original.timestamp);
    assert.equal(p.activePrincipal, 0n);
    assert.equal(p.outstandingActiveYieldAsset, original.outstandingActiveYieldAsset);
    assert.equal(p.claimableActiveYieldAsset, p.outstandingActiveYieldAsset);
    await market.write.collect([tickId, false], { account: alice.account });
    assert.equal(
      (await directionalEarn(market, client, alice.account.address, tickId)).outstandingActiveYieldAsset,
      0n,
    );
    await checkAsset();
  });

  it("accrues Unvested Yield without changing Active Yield sums with fractional principal", async () => {
    const { market, ast, tickId, fund, deadline, withdrawn, checkAsset } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 2n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    await market.write.supply([tickId, 1n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: bob.account });
    await fund(1n * E);
    await market.write.swap([tickId, 1n * E, 1n * E, 0n, await deadline(), zeroAddress], { account: taker.account });
    const prior = await directionalEarn(market, client, alice.account.address, tickId);
    assert.notEqual(prior.activePrincipalX36 % X, 0n);
    const feeBefore = await ast.read.balanceOf([fee.account.address]);
    const accruedBefore = await surplus(market, ast);
    const liabilityBefore = await market.read.tokenLiability([ast.address]);
    const sumBefore = (await market.read.getDomain([tickId, 0])).sums.yield;
    const hash = await market.write.withdraw([tickId, 1n * E, false, 0n, 0n, (1n << 256n) - 1n], {
      account: alice.account,
    });
    const w = await withdrawn(hash);
    const after = await directionalEarn(market, client, alice.account.address, tickId);
    const d = await market.read.getDomain([tickId, 0]);
    assert.ok(w.unvestedYield > 0n);
    assert.deepEqual(d.sums.yield, sumBefore);
    assert.equal((await surplus(market, ast)) - accruedBefore, w.unvestedYield);
    assert.equal(after.activePrincipalX36, prior.activePrincipalX36 - E * X);
    assert.equal(await ast.read.balanceOf([fee.account.address]), feeBefore);
    assert.equal(
      await market.read.tokenLiability([ast.address]),
      liabilityBefore - w.availableAssetOut - w.yieldAssetOut - w.unvestedYield,
    );
    await checkAsset();
  });
});
