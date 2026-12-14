import { wide } from "./reference.js";
import { withdrawal as withdrawalResult } from "./helpers/results.js";
import { directionalEarn } from "./helpers/positions.js";
import { deployCore } from "./helpers/deploy.js";
import { surplus } from "./helpers/custody.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, keccak256, parseEventLogs, zeroAddress, maxUint256 } from "viem";

const M = 10n ** 30n;
const X = 10n ** 36n;
const DAY = 86_400n;
const UNLIMITED = (1n << 256n) - 1n;

describe("Withdraw Unvested Yield fee reclassification across the accounting amount bound", async () => {
  const { viem, networkHelpers } = await network.create();
  const [fee, alice, bob, taker] = await viem.getWalletClients();
  const client = await viem.getPublicClient();

  async function reproduction() {
    const asset = await viem.deployContract("MockERC20", ["Asset", "AST", 18]);
    const quote = await viem.deployContract("MockERC20", ["Quote", "QUO", 18]);
    const market = await deployCore(viem, fee.account.address);
    await market.write.createPair([asset.address, quote.address, 100, 300n]);
    const [pair] = await market.read.getPair([asset.address, quote.address, 100, 300n]);
    const direction = asset.address.toLowerCase() < quote.address.toLowerCase() ? 0 : 1;
    const id = BigInt(
      keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }, { type: "int32" }], [pair, direction, 0])),
    );
    await market.write.createTick([pair, direction, 0]);
    for (const actor of [alice, bob, taker]) {
      await asset.write.mint([actor.account.address, 10n ** 33n]);
      await quote.write.mint([actor.account.address, 10n ** 33n]);
      await asset.write.approve([market.address, UNLIMITED], { account: actor.account });
      await quote.write.approve([market.address, UNLIMITED], { account: actor.account });
    }
    await market.write.supply([id, M - 2n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    await market.write.supply([id, 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: bob.account });
    for (let i = 0; i < 2; i++) {
      const positionId = await market.read.nextPositionId();
      await market.write.use([id, M - 1n, M, UNLIMITED, zeroAddress], { account: taker.account });
      const p = await market.read.getPosition([positionId]);
      await networkHelpers.time.setNextBlockTimestamp(Number(p.openedAt + 299n * DAY));
      await market.write.repay([positionId, maxUint256, M], { account: taker.account });
    }
    await market.write.supply([id, 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    const position = await directionalEarn(market, client, alice.account.address, id);
    assert.ok(position.outstandingActiveYieldAsset > M);
    const nextTime = (await client.getBlock()).timestamp + 1n;
    const unvestedYield = (amount: bigint) => {
      const attributable = (wide(position.exact.outstandingYield) * amount * X) / position.activePrincipalX36;
      const vested = (attributable * (nextTime - position.timestamp)) / (300n * DAY);
      return attributable - vested;
    };
    const amountAtLeast = (target: bigint) => {
      let low = 1n,
        high = position.activePrincipal;
      while (low < high) {
        const middle = (low + high) / 2n;
        if (unvestedYield(middle) >= target * X) high = middle;
        else low = middle + 1n;
      }
      return low;
    };
    return { asset, quote, market, id, position, nextTime, unvestedYield, amountAtLeast };
  }

  for (const boundary of ["below", "equal", "above"] as const) {
    it(`${boundary} MAX_ACCOUNTING_AMOUNT`, async () => {
      const { asset, quote, market, id, position, nextTime, unvestedYield, amountAtLeast } =
        await networkHelpers.loadFixture(reproduction);
      const amount =
        boundary === "above"
          ? position.activePrincipal
          : boundary === "equal"
            ? amountAtLeast(M)
            : amountAtLeast(M) - 1n;
      assert.ok(amount > 0n);
      const expected = unvestedYield(amount);
      if (boundary === "below") assert.ok(expected < M * X);
      if (boundary === "equal") {
        assert.ok(expected >= M * X);
        assert.ok(unvestedYield(amount - 1n) < M * X);
      }
      if (boundary === "above") assert.ok(expected > M * X);
      await networkHelpers.time.setNextBlockTimestamp(Number(nextTime));
      const sumBefore = (await market.read.getDomain([id, 0])).sums.yield;
      const feeBefore = await surplus(market, asset);
      const liabilityBefore = wide(await market.read.tokenLiabilityX36([asset.address]));
      const quoteLiabilityBefore = await market.read.tokenLiability([quote.address]);
      const hash = await market.write.withdraw([id, amount, false, 0n, 0n, UNLIMITED], { account: alice.account });
      const event = withdrawalResult(
        parseEventLogs({
          abi: market.abi,
          logs: (await client.getTransactionReceipt({ hash })).logs,
          eventName: "Withdrawn",
        })[0].args,
      );
      assert.equal(event.unvestedYieldX36, expected);
      assert.deepEqual((await market.read.getDomain([id, 0])).sums.yield, sumBefore);
      assert.equal(
        (await surplus(market, asset)) - feeBefore,
        (liabilityBefore + X - 1n) / X - (liabilityBefore - expected + X - 1n) / X,
      );
      assert.equal(
        wide(await market.read.tokenLiabilityX36([asset.address])),
        liabilityBefore - (event.availableAssetOut + event.yieldAssetOut) * X - expected,
      );
      assert.equal(await market.read.tokenLiability([quote.address]), quoteLiabilityBefore);
      await networkHelpers.time.increase(Number(300n * DAY));
      const claim = await directionalEarn(market, client, alice.account.address, id);
      assert.equal(
        claim.claimableActiveYieldAsset,
        (wide(claim.exact.outstandingYield) + claim.exact.vestedCredit) / X,
      );
      const aliceBefore = (await asset.read.balanceOf([alice.account.address])) as bigint;
      await market.write.collect([id, false], { account: alice.account });
      assert.equal(
        ((await asset.read.balanceOf([alice.account.address])) as bigint) - aliceBefore,
        claim.claimableActiveYieldAsset,
      );
      assert.equal((await directionalEarn(market, client, alice.account.address, id)).outstandingActiveYieldAsset, 0n);
    });
  }
});
