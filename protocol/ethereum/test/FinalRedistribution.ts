import { withdrawal as withdrawalResult } from "./helpers/results.js";
import { directionalEarn, tickAmounts } from "./helpers/positions.js";
import { wide } from "./reference.js";
import { deployCore } from "./helpers/deploy.js";
import { surplus } from "./helpers/custody.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, getContract, keccak256, parseEventLogs, zeroAddress, maxUint256 } from "viem";
import protocolAbiJson from "../abi/YieldOrders.json" with { type: "json" };
import type { YieldOrders$Type } from "../artifacts/contracts/YieldOrders.sol/artifacts.js";
import { mockERC20Abi } from "./abi/mocks.js";
import { TickModel, X } from "./reference.js";
import vectors from "../vectors/golden.json" with { type: "json" };
import type {} from "../artifacts/contracts/test/YieldMathHarness.sol/artifacts.js";

const abi = protocolAbiJson as unknown as YieldOrders$Type["abi"];
const MAX = 2n ** 256n - 1n;
const DAY = 86_400n;
const Q = 1n << 128n;
const TOTAL = 10n ** 30n;
const BOB = 25n * 10n ** 28n;

// A separate integer formulation of the one-day cubic yield integral.
function fullYield(amount: bigint): bigint {
  const u = (amount * Q) / TOTAL;
  const square = (u * u) / Q;
  const fourth = (square * square) / Q;
  const curve = 4n * u + 99n * fourth;
  return (TOTAL * curve + 4n * 10_000n * Q - 1n) / (4n * 10_000n * Q);
}

describe("X36 withdrawal Unvested Yield accounting", async () => {
  const { viem, networkHelpers } = await network.create();
  const [fee, alice, bob, taker] = await viem.getWalletClients();
  const client = await viem.getPublicClient();

  it("matches the X36 withdrawal and Exit-first Repay vectors against compiled YieldMath", async () => {
    const math = await viem.deployContract("YieldMathHarness");
    assert.equal(BigInt(vectors.principalPrecision), X);
    const v = vectors.withdrawal;
    const initial = BigInt(v.providerBeforeX36);
    const burn = BigInt(v.withdrawPrincipalX36);
    const owed = BigInt(v.owedActiveYieldX36);
    const credit = BigInt(v.priorVestedCreditX36);
    const [remaining, remainingCredit, forfeiture, payout] = await math.read.withdrawYield([
      owed,
      credit,
      burn,
      initial,
      BigInt(v.elapsedSeconds),
      BigInt(v.durationSeconds),
    ]);
    assert.equal(initial - burn, BigInt(v.remainingProviderX36));
    assert.equal(wide(remaining), BigInt(v.remainingActiveYieldX36));
    assert.equal(owed - wide(remaining), BigInt(v.attributableYieldX36));
    assert.equal(payout * X + remainingCredit - credit, BigInt(v.vestedYieldX36));
    assert.equal(remainingCredit, BigInt(v.remainingVestedCreditX36));
    assert.equal(wide(forfeiture), BigInt(v.forfeitedYieldX36));
    assert.equal(payout, BigInt(v.yieldOutRaw));

    const exit = vectors.exitFirstRepay;
    const fill = BigInt(exit.returnedAssetRaw) * X;
    const [exitFill, funded] = await math.read.repayAllocation([
      BigInt(exit.netYieldRaw) * X,
      fill,
      BigInt(exit.exitWorkingX36),
      BigInt(exit.linkedPrincipalX36),
      BigInt(exit.activePrincipalX36),
    ]);
    assert.equal(exitFill, BigInt(exit.exitFillX36));
    assert.equal(fill - exitFill, BigInt(exit.activeReturnX36));
    assert.deepEqual(funded, {
      exit: BigInt(exit.exitYieldX36),
      linked: BigInt(exit.linkedYieldX36),
      regular: BigInt(exit.regularYieldX36),
    });
    assert.equal(funded.linked + funded.regular, BigInt(exit.activeYieldX36));
  });

  async function setup() {
    const asset = await viem.deployContract("MockERC20", ["Asset", "AST", 18]);
    const quote = await viem.deployContract("MockERC20", ["Quote", "QUO", 6]);
    const market = getContract({
      address: (await deployCore(viem, fee.account.address)).address,
      abi,
      client: { public: client, wallet: fee },
    });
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
      await ast.write.mint([who.account.address, 10n ** 33n]);
      await quo.write.mint([who.account.address, 10n ** 33n]);
      await ast.write.approve([market.address, MAX], { account: who.account });
      await quo.write.approve([market.address, MAX], { account: who.account });
    }
    const time = async (hash: `0x${string}`) =>
      (await client.getBlock({ blockNumber: (await client.getTransactionReceipt({ hash })).blockNumber })).timestamp;
    const deadline = async () => (await client.getBlock()).timestamp + 2n * DAY;
    return { market, ast, quo, tickId, time, deadline };
  }

  it("keeps independent Quote-per-Asset prices for both directions with 18/6 decimals", async () => {
    const { market, ast, quo, deadline } = await networkHelpers.loadFixture(setup);
    const [pairId] = await market.read.getPair([ast.address, quo.address, 100, 1n]);
    const ids: bigint[] = [];
    for (const { direction, priceTick } of vectors.directions) {
      const id = BigInt(
        keccak256(
          encodeAbiParameters(
            [{ type: "uint256" }, { type: "uint8" }, { type: "int32" }],
            [pairId, direction, priceTick],
          ),
        ),
      );
      await market.write.createTick([pairId, direction, priceTick]);
      ids.push(id);
      await market.write.supply([id, 1_000_000_000n, false, 0n, (1n << 256n) - 1n, zeroAddress], {
        account: alice.account,
      });
    }
    const first = tickAmounts(await market.read.getTick([ids[0]]));
    const second = tickAmounts(await market.read.getTick([ids[1]]));
    assert.equal(first.asset, second.quote);
    assert.equal(first.quote, second.asset);
    assert.equal(first.priceX128, second.priceX128);
    assert.ok(first.priceX128 > Q);
    for (let i = 0; i < ids.length; i++) {
      assert.equal(
        (await market.read.quoteUse([ids[i], BigInt(vectors.directions[i].assetRaw)]))[0],
        BigInt(vectors.directions[i].quotePrincipalRaw),
      );
    }
    const quotes = await Promise.all(ids.map((id) => market.read.quoteUse([id, 100_000_000n])));
    assert.deepEqual(quotes[0], quotes[1]);
    assert.ok(quotes[0][0] > 100_000_000n);
    for (const [i, id] of ids.entries()) {
      const vector = vectors.directions[i];
      const hash = await market.write.swap(
        [id, BigInt(vector.assetRaw), BigInt(vector.quotePrincipalRaw), 0n, await deadline(), zeroAddress],
        {
          account: taker.account,
        },
      );
      const actual = parseEventLogs({
        abi,
        logs: (await client.getTransactionReceipt({ hash })).logs,
        eventName: "Swapped",
      })[0].args;
      assert.equal(actual.swap.quoteIn, BigInt(vector.quotePrincipalRaw));
      assert.equal(actual.swap.conversion.fees.regular, BigInt(vector.regularMakerFeeRaw));
      assert.equal(actual.swap.takerFee, BigInt(vector.takerFeeRaw));
      assert.equal(actual.swap.assetOut, BigInt(vector.netAssetOutRaw));
    }
    assert.equal(await surplus(market, ast), 2_105n);
    assert.equal(await surplus(market, quo), 2_105n);
  });

  it("resolves out-of-order Repay and Close through the pooled Exit before advancing the cursor", async () => {
    const { market, tickId, deadline } = await networkHelpers.loadFixture(setup);
    await market.write.supply([tickId, 1_000_000_000n, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    for (const amount of [100_000_000n, 100_000_000n, 50_000_000n]) {
      const [, full] = await market.read.quoteUse([tickId, amount]);
      await market.write.use([tickId, amount, full, await deadline(), zeroAddress], { account: taker.account });
    }
    const withdrawHash = await market.write.withdraw([tickId, 300_000_000n, false, 0n, 0n, MAX], {
      account: alice.account,
    });
    const w = withdrawalResult(
      parseEventLogs({
        abi,
        logs: (await client.getTransactionReceipt({ hash: withdrawHash })).logs,
        eventName: "Withdrawn",
      })[0].args,
    );
    assert.equal(w.availableAssetOut, 225_000_000n);
    assert.equal(w.workingToExit, 75_000_000n);
    const third = await market.read.getPosition([3n]);
    const repaid = await market.write.repay([3n, maxUint256, third.fullTermYieldAsset], { account: taker.account });
    const r = parseEventLogs({
      abi,
      logs: (await client.getTransactionReceipt({ hash: repaid })).logs,
      eventName: "TermRepaid",
    })[0].args;
    assert.equal(r.settlement.exitFillX36 / X, 50_000_000n);
    assert.equal((r.assetPrincipal * X - r.settlement.exitFillX36) / X, 0n);
    assert.equal((await market.read.getTick([tickId])).settleCursor, 0n);
    assert.equal(tickAmounts(await market.read.getTick([tickId])).exitWorking, 25_000_000n);
    await networkHelpers.time.increase(Number(DAY));
    const closeHash = await market.write.close([2n], { account: fee.account });
    const closed = parseEventLogs({
      abi,
      logs: (await client.getTransactionReceipt({ hash: closeHash })).logs,
      eventName: "Closed",
    });
    assert.equal(closed.length, 2);
    assert.equal(closed[0].args.positionId, 1n);
    assert.equal(closed[0].args.conversion.fillX36.exit / X, 25_000_000n);
    assert.equal(closed[1].args.positionId, 2n);
    assert.equal(closed[1].args.conversion.fillX36.exit / X, 0n);
    assert.equal((await market.read.getTick([tickId])).settleCursor, 1n);
    await market.write.settle([tickId]);
    assert.equal((await market.read.getTick([tickId])).settleCursor, 2n);
    await market.write.settle([tickId]);
    assert.equal((await market.read.getTick([tickId])).settleCursor, 3n);
    assert.equal((await market.read.getDomain([tickId, 1])).generation, 1n);
  });

  async function historicalYield(remaining: bigint, bobAmount = BOB) {
    const f = await networkHelpers.loadFixture(setup);
    const { market, tickId, time, deadline } = f;
    const model = new TickModel();
    const bobSupply = await market.write.supply([tickId, bobAmount, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: bob.account,
    });
    model.supply(bob.account.address, bobAmount, await time(bobSupply));
    await networkHelpers.time.increase(1_000);
    const aliceAmount = TOTAL - bobAmount;
    const aliceSupply = await market.write.supply([tickId, aliceAmount, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    model.supply(alice.account.address, aliceAmount, await time(aliceSupply));
    const useAmount = TOTAL / 2n;
    const expectedFull = fullYield(useAmount);
    assert.deepEqual(await market.read.quoteUse([tickId, useAmount]), [useAmount, expectedFull]);
    model.use(useAmount);
    const useHash = await market.write.use([tickId, useAmount, expectedFull, await deadline(), zeroAddress], {
      account: taker.account,
    });
    const opened = await time(useHash);
    await networkHelpers.time.increase(3_600);
    const repayHash = await market.write.repay([1n, maxUint256, expectedFull], { account: taker.account });
    const elapsed = (await time(repayHash)) - opened;
    const gross = (expectedFull * elapsed + DAY - 1n) / DAY;
    const repayFee = gross / 100n;
    model.assetFees += repayFee;
    model.repay(useAmount, gross - repayFee);
    await assert.rejects(market.read.getPosition([1n]), /NotFound/);
    assert.equal(await surplus(market, f.ast), repayFee);
    const swapAmount = TOTAL - remaining;
    const swapFee = swapAmount / 1000n;
    model.swap(swapAmount, swapAmount - swapFee);
    model.quoteFees += swapFee;
    model.assetFees += swapFee;
    await market.write.swap([tickId, swapAmount, swapAmount, 0n, await deadline(), zeroAddress], {
      account: taker.account,
    });
    assert.equal((await market.read.getDomain([tickId, 0])).P, model.active.P);
    assert.equal(
      (await directionalEarn(market, client, alice.account.address, tickId)).activePrincipalX36,
      model.active.principalX36(model.get(alice.account.address).active),
    );
    assert.equal(
      (await directionalEarn(market, client, bob.account.address, tickId)).activePrincipalX36,
      model.active.principalX36(model.get(bob.account.address).active),
    );
    return { ...f, model, repayFee };
  }

  it("accrues Unvested Yield with fractional principal and keeps the older wallet's vesting", async () => {
    const { market, ast, tickId, model, time, deadline, repayFee } = await historicalYield(6n);
    assert.equal(model.active.principalX36(model.get(alice.account.address).active), (45n * X) / 10n);
    assert.equal(model.active.principalX36(model.get(bob.account.address).active), (15n * X) / 10n);
    const beforeSum = model.active.sums.yield;
    const hash = await market.write.withdraw([tickId, 4n, false, 0n, 0n, MAX], { account: alice.account });
    const predicted = model.withdraw(alice.account.address, 4n, await time(hash));
    const event = withdrawalResult(
      parseEventLogs({
        abi,
        logs: (await client.getTransactionReceipt({ hash })).logs,
        eventName: "Withdrawn",
      })[0].args,
    );
    assert.equal(event.yieldAssetOut, predicted.yieldOut);
    assert.equal(event.unvestedYield, predicted.unvested);
    assert.ok(predicted.unvested > 0n);
    assert.equal(model.active.sums.yield, beforeSum);
    assert.equal(await surplus(market, ast), model.assetFees);
    assert.equal(wide((await market.read.getDomain([tickId, 0])).sums.yield), model.active.sums.yield);
    assert.equal((await directionalEarn(market, client, alice.account.address, tickId)).activePrincipalX36, X / 2n);
    assert.equal(
      (await directionalEarn(market, client, alice.account.address, tickId)).outstandingActiveYieldAsset,
      model.get(alice.account.address).owedActiveYield,
    );
    const bobView = await directionalEarn(market, client, bob.account.address, tickId);
    const bobModel = model.get(bob.account.address);
    assert.equal(
      bobView.outstandingActiveYieldAsset,
      bobModel.owedActiveYield +
        model.active.gainWithFraction(bobModel.active, "yield", bobModel.activeFractions.yield),
    );
    assert.equal(bobView.timestamp, bobModel.timestamp);
    assert.ok(
      bobView.vestingElapsedSeconds >
        (await directionalEarn(market, client, alice.account.address, tickId)).vestingElapsedSeconds,
    );
    assert.equal(
      bobView.claimableActiveYieldAsset,
      (bobView.outstandingActiveYieldAsset * bobView.vestingElapsedSeconds) / DAY,
    );

    model.swap(2n, 2n);
    await market.write.swap([tickId, 2n, 2n, 0n, await deadline(), zeroAddress], { account: taker.account });
    assert.equal((await market.read.getDomain([tickId, 0])).generation, 1n);
    await networkHelpers.time.increase(Number(DAY));
    for (const who of [bob, alice]) {
      const claim = await market.write.collect([tickId, false], { account: who.account });
      const expected = model.collect(who.account.address, await time(claim));
      const receipt = await client.getTransactionReceipt({ hash: claim });
      const actual = parseEventLogs({ abi, logs: receipt.logs, eventName: "Collected" })[0].args;
      assert.equal(actual.assetOut, expected.assetOut);
      assert.equal(actual.quoteOut, expected.quoteOut);
    }
    const remainingYield = model.fundedYield - model.paidYield - model.unvestedYieldFees;
    assert.ok(remainingYield >= 0n && remainingYield <= 3n, `unassigned funded Yield: ${remainingYield}`);
    assert.equal(await market.read.tokenLiability([ast.address]), model.available + remainingYield);
    assert.equal(await surplus(market, ast), model.assetFees);
    assert.equal(await ast.read.balanceOf([market.address]), model.assetLiability() + model.assetFees);
  });

  for (const [remaining, withdrawal] of [
    [4n, 2n],
    [3n, 2n],
  ] as const) {
    it(`accrues Unvested Yield with ${remaining} remaining raw units`, async () => {
      const { market, ast, tickId, model, time, repayFee } = await historicalYield(remaining);
      const beforeSum = model.active.sums.yield;
      const hash = await market.write.withdraw([tickId, withdrawal, false, 0n, 0n, MAX], { account: alice.account });
      const expected = model.withdraw(alice.account.address, withdrawal, await time(hash));
      const actual = withdrawalResult(
        parseEventLogs({
          abi,
          logs: (await client.getTransactionReceipt({ hash })).logs,
          eventName: "Withdrawn",
        })[0].args,
      );
      assert.equal(actual.unvestedYield, expected.unvested);
      assert.ok(expected.unvested > 0n);
      assert.equal(wide((await market.read.getDomain([tickId, 0])).sums.yield), model.active.sums.yield);
      assert.equal(model.active.sums.yield, beforeSum);
      assert.equal(await surplus(market, ast), model.assetFees);
      assert.equal(model.assetFees, (TOTAL - remaining) / 1000n + repayFee + expected.unvested);
      assert.equal(
        await market.read.tokenLiability([ast.address]),
        model.available + model.fundedYield - model.paidYield - model.unvestedYieldFees,
      );
    });
  }

  for (const [remaining, aboveOneRaw] of [
    [10n ** 12n + 1n, true],
    [10n ** 12n - 1n, false],
  ] as const) {
    it(`accrues Unvested Yield with other ownership just ${aboveOneRaw ? "above" : "below"} one raw unit`, async () => {
      const { market, ast, tickId, model, time } = await historicalYield(remaining, 10n ** 18n);
      const bobX36 = model.active.principalX36(model.get(bob.account.address).active);
      assert.equal(bobX36 >= X, aboveOneRaw);
      const before = model.active.sums.yield;
      const hash = await market.write.withdraw([tickId, MAX, false, 0n, 0n, MAX], { account: alice.account });
      const expected = model.withdraw(alice.account.address, MAX, await time(hash));
      assert.ok(expected.unvested > 0n);
      assert.equal(wide((await market.read.getDomain([tickId, 0])).sums.yield), model.active.sums.yield);
      assert.equal(model.active.sums.yield, before);
      assert.equal(model.unvestedYieldFees, expected.unvested);
      assert.equal(await surplus(market, ast), model.assetFees);
      assert.equal(await market.read.tokenLiability([ast.address]), model.assetLiability());
    });
  }
});
