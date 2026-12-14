import { wide } from "./reference.js";
import { withdrawal as withdrawalResult } from "./helpers/results.js";
import { directionalEarn, tickAmounts } from "./helpers/positions.js";
import { deployCore, deployLibraries } from "./helpers/deploy.js";
import { surplus } from "./helpers/custody.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, getContract, getContractAddress, keccak256, parseEventLogs, zeroAddress, maxUint256 } from "viem";
import protocolAbiJson from "../abi/YieldOrders.json" with { type: "json" };
import type { YieldOrders$Type } from "../artifacts/contracts/YieldOrders.sol/artifacts.js";
import { mockERC20Abi } from "./abi/mocks.js";

const abi = protocolAbiJson as unknown as YieldOrders$Type["abi"];
const MAX = 2n ** 256n - 1n;
const E = 10n ** 18n;
const DAY = 86_400n;

describe("audit regressions", async () => {
  const { viem, networkHelpers } = await network.create();
  const [fee, alice, bob, taker, keeper] = await viem.getWalletClients();
  const client = await viem.getPublicClient();

  it("rejects zero and self fee recipients", async () => {
    const libraries = await deployLibraries(viem);
    await assert.rejects(viem.deployContract("YieldOrders", [zeroAddress], { libraries }));
    const nonce = await client.getTransactionCount({ address: fee.account.address });
    const ownAddress = getContractAddress({ from: fee.account.address, nonce: BigInt(nonce) });
    await assert.rejects(viem.deployContract("YieldOrders", [ownAddress], { libraries }));
  });

  async function setup(blocked: "quote" | "asset" | "none" | "reducingQuote" = "none") {
    const makeToken = async (name: string, symbol: string, shouldBlock: boolean) =>
      shouldBlock
        ? viem.deployContract("BlockingRecipientToken", [fee.account.address])
        : viem.deployContract("MockERC20", [name, symbol, 18]);
    const asset: any = await makeToken("Asset", "AST", blocked === "asset");
    const quote: any =
      blocked === "reducingQuote"
        ? await viem.deployContract("BalanceReducingToken")
        : await makeToken("Quote", "QUO", blocked === "quote");
    const market = getContract({
      address: (await deployCore(viem, fee.account.address)).address,
      abi,
      client: { public: client, wallet: fee },
    });
    const direction = asset.address.toLowerCase() < quote.address.toLowerCase() ? 0 : 1;
    const createTick = async (days: bigint) => {
      await market.write.createPair([asset.address, quote.address, 100, days]);
      const [pairId] = await market.read.getPair([asset.address, quote.address, 100, days]);
      const id = BigInt(
        keccak256(
          encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }, { type: "int32" }], [pairId, direction, 0]),
        ),
      );
      await market.write.createTick([pairId, direction, 0]);
      return id;
    };
    const tickId = await createTick(1n);
    const secondTick = await createTick(2n);
    for (const actor of [alice, bob, taker]) {
      await asset.write.mint([actor.account.address, 10n ** 27n]);
      await quote.write.mint([actor.account.address, 10n ** 27n]);
      await asset.write.approve([market.address, MAX], { account: actor.account });
      await quote.write.approve([market.address, MAX], { account: actor.account });
    }
    const deadline = async () => (await client.getBlock()).timestamp + 3n * DAY;
    const backed = async () => {
      assert.ok((await asset.read.balanceOf([market.address])) >= (await market.read.tokenLiability([asset.address])));
      assert.ok((await quote.read.balanceOf([market.address])) >= (await market.read.tokenLiability([quote.address])));
    };
    return { market, asset, quote, tickId, secondTick, deadline, backed };
  }

  it("accrues all Unvested Yield despite unowned principal and exhausts funded Yield claims", async () => {
    const { market, asset, quote, tickId } = await setup();
    const M = 10n ** 30n;
    const X = 10n ** 36n;
    for (const actor of [alice, taker]) {
      await asset.write.mint([actor.account.address, 10n ** 33n]);
      await quote.write.mint([actor.account.address, 10n ** 33n]);
    }
    await market.write.supply([tickId, M - 123n, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await market.write.swap([tickId, M - 123n - 2n * 10n ** 21n, MAX, 0n, MAX, zeroAddress], {
      account: taker.account,
    });
    await market.write.supply([tickId, M - 2n * 10n ** 21n, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    for (let i = 0; i < 4; i++) {
      const { availableSupply } = await market.read.getTick([tickId]);
      await market.write.swap([tickId, availableSupply / 100n + BigInt(i * 199 + 1), MAX, 0n, MAX, zeroAddress], {
        account: taker.account,
      });
    }
    const tick = tickAmounts(await market.read.getTick([tickId]));
    const principal = await directionalEarn(market, client, alice.account.address, tickId);
    const roundingGap = tick.activePrincipal * X - principal.activePrincipalX36;
    assert.ok(
      roundingGap > 0n && roundingGap <= 5n * 10n ** 9n,
      "sub-raw rounding stays within the five Product updates at P >= P_MIN",
    );

    // Independently calculate funding at full utilization and its elapsed Repay fee.
    const fullYield = (tick.availableSupply * 103n + 39_999n) / 40_000n;
    const positionId = await market.read.nextPositionId();
    await market.write.use([tickId, tick.availableSupply, fullYield, MAX, zeroAddress], { account: taker.account });
    const position = await market.read.getPosition([positionId]);
    assert.equal(position.fullTermYieldAsset, fullYield);
    await networkHelpers.time.increase(3_600);
    const swapFees = await surplus(market, asset);
    const repay = await market.write.repay([positionId, maxUint256, fullYield], { account: taker.account });
    const repayReceipt = await client.getTransactionReceipt({ hash: repay });
    const elapsed = (await client.getBlock({ blockNumber: repayReceipt.blockNumber })).timestamp - position.openedAt;
    const grossYield = (fullYield * elapsed + DAY - 1n) / DAY;
    const repayFee = grossYield / 100n;
    const netYield = grossYield - repayFee;
    assert.equal(await surplus(market, asset), swapFees + repayFee);
    assert.equal(
      (await market.read.tokenLiability([asset.address])) - (await market.read.getTick([tickId])).availableSupply,
      netYield,
    );
    await assert.rejects(market.read.getPosition([positionId]), /NotFound/);
    assert.deepEqual(await market.read.getUsePositions([taker.account.address, 0n, 10n]), []);

    const sumBefore = (await market.read.getDomain([tickId, 0])).sums.yield;
    const aliceBefore = await asset.read.balanceOf([alice.account.address]);
    const withdraw = await market.write.withdraw([tickId, MAX, false, 0n, 0n, MAX], { account: alice.account });
    const w = withdrawalResult(
      parseEventLogs({
        abi,
        logs: (await client.getTransactionReceipt({ hash: withdraw })).logs,
        eventName: "Withdrawn",
      })[0].args,
    );
    assert.ok(w.unvestedYield > 0n);
    assert.equal((await surplus(market, asset)) - swapFees - repayFee, w.unvestedYield);
    assert.deepEqual((await market.read.getDomain([tickId, 0])).sums.yield, sumBefore);
    assert.equal(w.principalAmount, principal.activePrincipal);
    assert.equal(w.availableAssetOut, principal.activePrincipal);
    assert.equal(w.workingToExit, 0n);
    await networkHelpers.time.increase(Number(DAY));
    await market.write.collect([tickId, false], { account: alice.account });
    const paid = BigInt(await asset.read.balanceOf([alice.account.address])) - BigInt(aliceBefore);
    const claim = await directionalEarn(market, client, alice.account.address, tickId);
    assert.equal(claim.activePrincipal, 0n);
    assert.equal(claim.resolvingPrincipal, 0n);
    assert.equal(claim.outstandingActiveYieldAsset + claim.outstandingExitYieldAsset, 0n);
    assert.equal(claim.claimableExitAsset + claim.claimableActiveQuote + claim.claimableExitQuote, 0n);
    const fees = await surplus(market, asset);
    const feeBalanceBefore = await asset.read.balanceOf([fee.account.address]);
    if ((await surplus(market, asset)) > 0n)
      await market.write.collectProtocolFees([asset.address, await surplus(market, asset)]);
    if ((await surplus(market, quote)) > 0n)
      await market.write.collectProtocolFees([quote.address, await surplus(market, quote)]);
    assert.equal((await asset.read.balanceOf([fee.account.address])) - feeBalanceBefore, fees);
    assert.equal(await surplus(market, asset), 0n);

    // Principal and Yield fractions can combine in Collect. Check conservation jointly and bound exact residual dust.
    const terminal = await market.read.getTick([tickId]);
    assert.equal(terminal.workingSupply, 0n);
    assert.equal(terminal.exitWorkingX36, 0n);
    assert.equal(terminal.availableX36, roundingGap);
    const residual = await asset.read.balanceOf([market.address]);
    assert.equal(tick.availableSupply + netYield, paid + (fees - swapFees - repayFee) + residual);
    const liabilityX36 = wide(await market.read.tokenLiabilityX36([asset.address]));
    assert.ok(liabilityX36 - terminal.availableX36 < 2n * X, "only exact fractional Exit and Yield claims remain");
    assert.equal(await market.read.tokenLiability([asset.address]), residual);
    assert.ok((await quote.read.balanceOf([market.address])) <= 6n, "only per-swap Quote rounding dust remains");
  });

  it("preserves half-raw Quote proceeds across zero-value Collects and generation rollover", async () => {
    const run = async (checkpoint: boolean) => {
      const { market, quote, tickId, deadline } = await setup();
      await market.write.supply([tickId, 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
      await market.write.supply([tickId, 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: bob.account });
      await market.write.swap([tickId, 1n, 1n, 0n, await deadline(), zeroAddress], { account: taker.account });
      if (checkpoint) {
        for (const actor of [alice, bob]) {
          const before = await quote.read.balanceOf([actor.account.address]);
          await market.write.collect([tickId, false], { account: actor.account });
          await market.write.collect([tickId, false], { account: actor.account });
          assert.equal(await quote.read.balanceOf([actor.account.address]), before);
        }
      }
      await market.write.swap([tickId, 1n, 1n, 0n, await deadline(), zeroAddress], { account: taker.account });
      assert.equal((await market.read.getDomain([tickId, 0])).generation, 1n);
      const results: bigint[] = [];
      for (const actor of [alice, bob]) {
        const before = await quote.read.balanceOf([actor.account.address]);
        await market.write.collect([tickId, false], { account: actor.account });
        results.push(BigInt(await quote.read.balanceOf([actor.account.address])) - BigInt(before));
      }
      return results;
    };
    const checkpointed = await run(true);
    assert.deepEqual(checkpointed, [1n, 1n]);
    assert.deepEqual(await run(false), checkpointed);
  });

  it("keeps earned fractions when a supplier adds principal without giving new funds historical gains", async () => {
    const { market, quote, tickId, deadline } = await setup();
    await market.write.supply([tickId, 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    await market.write.supply([tickId, 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: bob.account });
    await market.write.swap([tickId, 1n, 1n, 0n, await deadline(), zeroAddress], { account: taker.account });
    await market.write.collect([tickId, false], { account: alice.account });
    await market.write.supply([tickId, 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    await market.write.swap([tickId, 1n, 1n, 0n, await deadline(), zeroAddress], { account: taker.account });
    await market.write.collect([tickId, false], { account: alice.account });
    await market.write.collect([tickId, false], { account: bob.account });
    assert.equal(await quote.read.balanceOf([alice.account.address]), 10n ** 27n + 1n);
    assert.equal(await quote.read.balanceOf([bob.account.address]), 10n ** 27n);
    await market.write.swap([tickId, 1n, 1n, 0n, await deadline(), zeroAddress], { account: taker.account });
    await market.write.collect([tickId, false], { account: alice.account });
    await market.write.collect([tickId, false], { account: bob.account });
    assert.equal(await quote.read.balanceOf([alice.account.address]), 10n ** 27n + 2n);
    assert.equal(await quote.read.balanceOf([bob.account.address]), 10n ** 27n + 1n);
  });

  it("collects backed protocol fees permissionlessly while preserving supplier liabilities", async () => {
    const { market, quote, tickId, deadline, backed } = await setup();
    await market.write.supply([tickId, 10_000n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    await market.write.swap([tickId, 10_000n, 10_000n, 0n, await deadline(), zeroAddress], { account: taker.account });
    assert.equal(await surplus(market, quote), 10n);
    assert.equal(await market.read.tokenLiability([quote.address]), 9_990n);
    const before = await quote.read.balanceOf([fee.account.address]);
    await market.write.collectProtocolFees([quote.address, await surplus(market, quote)], { account: keeper.account });
    assert.equal(await quote.read.balanceOf([fee.account.address]), before + 10n);
    assert.equal(await quote.read.balanceOf([market.address]), 9_990n);
    assert.equal(await market.read.tokenLiability([quote.address]), 9_990n);
    assert.equal(await surplus(market, quote), 0n);
    await backed();
  });

  it("reverts fee collection under a backing deficit and rolls back accounting and transfers", async () => {
    const { market, quote, tickId, deadline } = await setup("reducingQuote");
    await market.write.supply([tickId, 10_000n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    await market.write.swap([tickId, 10_000n, 10_000n, 0n, await deadline(), zeroAddress], { account: taker.account });
    await quote.write.reduceBalance([market.address, 11n]);
    const balances = async () => ({
      fees: await surplus(market, quote),
      liability: await market.read.tokenLiability([quote.address]),
      protocol: await quote.read.balanceOf([market.address]),
      recipient: await quote.read.balanceOf([fee.account.address]),
      caller: await quote.read.balanceOf([keeper.account.address]),
      supply: await quote.read.totalSupply(),
    });
    const before = await balances();
    assert.equal(before.fees, -1n);
    assert.equal(before.liability, 9_990n);
    assert.equal(before.protocol, 9_989n);
    await assert.rejects(
      market.write.collectProtocolFees([quote.address, 1n], { account: keeper.account, gas: 1_000_000n }),
      /Invariant/,
    );
    assert.deepEqual(await balances(), before);
  });

  it("keeps Close, automatic settlement, Withdraw and Collect live when Quote fee transfers fail", async () => {
    const { market, asset, quote, tickId, secondTick, deadline, backed } = await setup("quote");
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    await market.write.supply([secondTick, 500n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: bob.account,
    });
    await market.write.swap([secondTick, 100n * E, 100n * E, 0n, await deadline(), zeroAddress], {
      account: taker.account,
    });
    for (let i = 0; i < 2; i++) {
      const [, maxYield] = await market.read.quoteUse([tickId, 100n * E]);
      await market.write.use([tickId, 100n * E, maxYield, await deadline(), zeroAddress], { account: taker.account });
    }
    await networkHelpers.time.increase(Number(DAY));
    await market.write.close([1n], { account: keeper.account });
    await assert.rejects(market.read.getPosition([1n]), /NotFound/);
    const withdrawalHash = await market.write.withdraw([tickId, 100n * E, false, 0n, 0n, MAX], {
      account: alice.account,
    });
    await assert.rejects(market.read.getPosition([2n]), /NotFound/);
    assert.equal((await market.read.getTick([tickId])).settleCursor, 2n);
    assert.equal(
      parseEventLogs({
        abi,
        logs: (await client.getTransactionReceipt({ hash: withdrawalHash })).logs,
        eventName: "Withdrawn",
      }).length,
      1,
    );
    await market.write.collect([tickId, false], { account: alice.account });
    assert.equal(await surplus(market, quote), (3n * E) / 10n);
    await backed();
    const liability = await market.read.tokenLiability([quote.address]);
    await assert.rejects(market.write.collectProtocolFees([quote.address, await surplus(market, quote)]));
    assert.equal(await market.read.tokenLiability([quote.address]), liability);
    assert.equal(await surplus(market, quote), (3n * E) / 10n);
    await market.write.supply([secondTick, 1n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: bob.account,
    });
    await backed();
    await quote.write.setBlocking([false]);
    const before = await quote.read.balanceOf([fee.account.address]);
    if ((await surplus(market, quote)) > 0n)
      await market.write.collectProtocolFees([quote.address, await surplus(market, quote)]);
    assert.equal((await quote.read.balanceOf([fee.account.address])) - before, (3n * E) / 10n);
    assert.equal(await surplus(market, quote), 0n);
    await backed();
    assert.ok((await asset.read.balanceOf([market.address])) >= (await market.read.tokenLiability([asset.address])));
  });

  it("accrues backed Asset Repay fees and Unvested Yield without requiring the fee recipient", async () => {
    const { market, asset, tickId, deadline, backed } = await setup("asset");
    await market.write.supply([tickId, 1_000n * E, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: alice.account,
    });
    const [, maxYield] = await market.read.quoteUse([tickId, 500n * E]);
    await market.write.use([tickId, 500n * E, maxYield, await deadline(), zeroAddress], { account: taker.account });
    await networkHelpers.time.increase(3_600);
    const repayHash = await market.write.repay([1n, maxUint256, maxYield], { account: taker.account });
    const feeOnRepay = parseEventLogs({
      abi,
      logs: (await client.getTransactionReceipt({ hash: repayHash })).logs,
      eventName: "TermRepaid",
    })[0].args.settlement.yieldFeeAsset;
    assert.ok(feeOnRepay > 0n);
    const withdrawalHash = await market.write.withdraw([tickId, MAX, false, 0n, 0n, MAX], { account: alice.account });
    const unvested = withdrawalResult(
      parseEventLogs({
        abi,
        logs: (await client.getTransactionReceipt({ hash: withdrawalHash })).logs,
        eventName: "Withdrawn",
      })[0].args,
    ).unvestedYield;
    assert.ok(unvested > 0n);
    assert.equal(await surplus(market, asset), feeOnRepay + unvested);
    await backed();
    await assert.rejects(market.write.collectProtocolFees([asset.address, await surplus(market, asset)]));
    await market.write.collect([tickId, false], { account: alice.account });
    await backed();
    await asset.write.setBlocking([false]);
    const before = await asset.read.balanceOf([fee.account.address]);
    if ((await surplus(market, asset)) > 0n)
      await market.write.collectProtocolFees([asset.address, await surplus(market, asset)]);
    assert.equal((await asset.read.balanceOf([fee.account.address])) - before, feeOnRepay + unvested);
    await backed();
  });
});
