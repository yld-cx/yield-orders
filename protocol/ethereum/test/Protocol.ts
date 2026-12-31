import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, maxUint256 } from "viem";
import { rangeRef, deadlines, exactOutput, fixture, rentLimits, SHARE, TERM, U } from "./fixture.js";

const zero = [0n, 0n] as const;
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const exactQuote = (raw: bigint, tick: number) => {
  const n = BigInt(Math.abs(tick));
  const up = tick >= 0 ? 10001n : 10000n;
  const down = tick >= 0 ? 10000n : 10001n;
  return ceil(raw * up ** n, down ** n);
};

describe("Yield Orders v0.7", () => {
  it("uses an unordered market, best price, exact net output and per-fill fees", async () => {
    const f = await fixture();
    await assert.rejects(f.core.write.createMarket([f.token0.address, f.token1.address]));
    await f.provide(f.alice.account, 100, 100_000n);
    await f.provide(f.bob.account, -100, 100_000n);
    const result = await f.publicClient.simulateContract({
      address: f.core.address,
      abi: f.core.abi,
      functionName: "swap",
      args: [f.market, 0, 10_000n, { ...exactOutput(), exactOutput: false }, deadlines],
      account: f.renter.account,
    });
    const preview = await f.lens.read.previewMaterializedSwap([
      f.market,
      0,
      10_000n,
      { ...exactOutput(), exactOutput: false },
    ]);
    assert.deepEqual(preview.result, result.result);
    assert.equal(preview.meetsLimits, true);
    assert.equal(result.result.quote, 10_000n);
    assert.equal(result.result.asset, 9990n);
    await f.core.write.swap([f.market, 0, 10_000n, { ...exactOutput(), exactOutput: false }, deadlines], {
      account: f.renter.account,
    });
    const data = await f.core.read.cellState([f.market, -100]);
    assert.deepEqual(data.available, [90_000n * U, 9_999n * U]);
    assert.equal((await f.core.read.marketState([f.market])).refTick, 0);
    await f.core.write.collectFees([f.token0.address]);
    await f.core.write.collectFees([f.token1.address]);
    assert.equal(await f.token0.read.balanceOf([f.treasury.account.address]), 10n);
    assert.equal(await f.token1.read.balanceOf([f.treasury.account.address]), 1n);
    await f.backing();
  });

  it("traverses far to near and prices the selected intervals over global utilization", async () => {
    const f = await fixture();
    await f.provide(f.alice.account, 0, 1_000n);
    await f.provide(f.alice.account, 100, 1_000n);
    await f.provide(f.alice.account, 200, 1_000n);
    await assert.rejects(
      f.core.write.rent([f.market, 0, 1n, rentLimits(300), deadlines], { account: f.renter.account }),
    );
    await f.seedRef();
    const before = await f.core.read.marketState([f.market]);
    const preview = await f.lens.read.previewMaterializedRent([f.market, 0, 550n, rentLimits(300)]);
    assert.deepEqual(
      preview.result.fills.map((leg) => leg.asset),
      [300n, 200n, 50n],
    );
    assert.equal(preview.meetsLimits, true);
    let working = before.activeWorking[0] / U;
    const total = (before.activeWorking[0] + before.available[0]) / U;
    for (const [i, leg] of preview.result.fills.entries()) {
      const tick = 300 - i * 100;
      const x = leg.asset;
      const q = exactQuote(x, tick);
      const integral = (working + x) ** 4n - working ** 4n;
      const base = 4n * (1000n + BigInt(tick)) * total ** 3n;
      const yieldAmount = ceil(7n * (x * base + 99_000n * integral), 10_000n * base);
      assert.equal(leg.quote, q);
      assert.equal(leg.yieldAmount, yieldAmount);
      working += x;
    }
    await f.core.write.rent([f.market, 0, 550n, rentLimits(300), deadlines], { account: f.renter.account });
    const order = await f.core.read.orderState([1n]);
    assert.equal(order.live, true);
    const legs = await f.core.read.orderLegs([1n, 0n, 3n]);
    assert.equal(order.end - order.start, TERM);
    assert.equal(
      legs.reduce((sum, leg) => sum + leg.quote, 0n),
      preview.result.quote,
    );
    const far = await f.lens.read.cell([f.market, 200]);
    assert.equal(far.rentCapacity[0], 0n);
    assert.equal(far.materialized.available[1], 0n);
    assert.equal(far.materialized.locked[0], legs[0].quote);
    await f.backing();
  });

  it("synchronizes all selected Rent cells before pricing any fill", async () => {
    const f = await fixture();
    const account = f.renter.account;
    await f.seedRef();
    await f.provide(f.alice.account, 900, 1_000_000n);
    await f.provide(f.bob.account, 1000, 2_000n);
    await f.core.write.rent([f.market, 0, 600_000n, rentLimits(1000), deadlines], { account });
    const order = await f.core.read.orderState([1n]);
    await f.networkHelpers.time.increaseTo(order.end);

    const limits = rentLimits(1100);
    const preview = await f.lens.read.previewMaterializedRent([f.market, 0, 102_000n, limits]);
    assert.equal(preview.inspectedCellsHaveDueMaturities, true);
    assert.equal(preview.admission, 0);
    const before = await f.lens.read.cell([f.market, 900]);
    assert.deepEqual(before.materialized.available, (await f.core.read.cellState([f.market, 900])).available);
    assert.ok(before.projectedAvailable[1] > before.materialized.available[1]);
    const {
      request,
      result: [, simulation],
    } = await f.publicClient.simulateContract({
      address: f.core.address,
      abi: f.core.abi,
      functionName: "rent",
      args: [f.market, 0, 102_000n, limits, deadlines],
      account,
    });
    assert.deepEqual(
      simulation.fills.map((leg) => leg.asset),
      [2_000n, 100_000n],
    );
    assert.ok(simulation.fills[0].yieldAmount < preview.result.fills[0].yieldAmount);
    await f.renter.writeContract(request);
    const replacement = await f.core.read.orderLegs([2n, 0n, 2n]);
    assert.deepEqual(
      replacement.map((leg) => leg.fullYield),
      simulation.fills.map((leg) => leg.yieldAmount),
    );
    assert.equal((await f.core.read.cellState([f.market, 900])).dueAsset[0], 0n);
    await f.backing();
  });

  it("settles at the exact second and pays FIFO Exit principal first with domain fees", async () => {
    const f = await fixture();
    await f.seedRef();
    await f.provide(f.alice.account, 900, 20_000n);
    await f.provide(f.bob.account, 900, 20_000n);
    await f.core.write.rent([f.market, 0, 20_000n, rentLimits(1000), deadlines], { account: f.renter.account });
    const order = await f.core.read.orderState([1n]);
    await f.core.write.exit([f.market, 900, rangeRef, 20_000n * SHARE, zero, deadlines], { account: f.alice.account });
    await f.core.write.withdraw(
      [f.market, 900, f.alice.account.address, [], [], f.alice.account.address, 3, [10_000n, 0n]],
      {
        account: f.alice.account,
      },
    );
    await f.networkHelpers.time.increaseTo(order.end - 1n);
    assert.deepEqual((await f.core.read.cellState([f.market, 900])).dueAsset, [0n, 0n]);
    await f.networkHelpers.time.increaseTo(order.end);
    assert.deepEqual((await f.core.read.cellState([f.market, 900])).dueAsset, [20_000n, 0n]);
    assert.equal((await f.lens.read.materializedExit([1n])).quotePrincipalX36, 0n);
    await assert.rejects(f.core.write.repay([1n, 1n, 100n, deadlines], { account: f.renter.account }));
    const quoteX36 = (order.remainingQuote * U) / 2n;
    const expectedExit = quoteX36 - (quoteX36 / (1000n * U)) * U;
    const expectedActive = quoteX36 - (quoteX36 / (10_000n * U)) * U;
    await f.core.write.withdraw(
      [f.market, 900, f.alice.account.address, [1n], [], f.alice.account.address, 3, [0n, expectedExit / U]],
      {
        account: f.alice.account,
      },
    );
    assert.deepEqual((await f.core.read.cellState([f.market, 900])).available, [10_000n * U, expectedActive]);
    assert.equal((await f.lens.read.materializedExit([1n])).quotePrincipalX36, 0n);
    assert.equal(await f.core.read.fundingCount([f.market, 900, 0]), 1n);
    assert.equal((await f.core.read.orderState([1n])).live, false);
    await f.backing();
  });

  it("preserves exact partial Quote release and cumulative Yield, freezing Exit vesting", async () => {
    const f = await fixture();
    await f.seedRef();
    await f.provide(f.alice.account, 900, 4_000_000n);
    const position = await f.core.read.providerState([f.market, 900, f.alice.account.address, rangeRef]);
    await f.core.write.rent([f.market, 0, 4_000_000n, rentLimits(1000), deadlines], { account: f.renter.account });
    const order = await f.core.read.orderState([1n]);
    await f.networkHelpers.time.setNextBlockTimestamp(position.account.timestamp + TERM / 7n);
    await f.core.write.exit([f.market, 900, rangeRef, position.account.shares, zero, deadlines], {
      account: f.alice.account,
    });
    const ticket = await f.core.read.ticketState([1n]);
    assert.equal(ticket.age, TERM / 7n);
    const [leg] = await f.core.read.orderLegs([1n, 0n, 1n]);
    let recovered = 0n;
    let charged = 0n;
    let fundedYield = 0n;
    let exposure = 0n;
    for (const [i, amount] of [1_000_000n, 3_000_000n].entries()) {
      const at = order.start + (BigInt(i + 2) * TERM) / 7n;
      await f.networkHelpers.time.setNextBlockTimestamp(at);
      const before = await f.token1.read.balanceOf([f.renter.account.address]);
      await f.core.write.repay([1n, amount, 10n ** 8n, deadlines], { account: f.renter.account });
      const quote = (await f.token1.read.balanceOf([f.renter.account.address])) - before;
      assert.equal(quote, i === 0 ? leg.quote / 4n : leg.quote - recovered);
      recovered += quote;
      exposure += amount * (at - order.start);
      const cumulative = ceil(leg.fullYield * exposure, leg.initialAsset * TERM);
      const yieldAmount = cumulative - charged;
      charged = cumulative;
      fundedYield += (yieldAmount - yieldAmount / 100n) * U;
      await f.core.write.withdraw(
        [f.market, 900, f.alice.account.address, [1n], [], f.alice.account.address, 3, [amount, 0n]],
        {
          account: f.alice.account,
        },
      );
    }
    assert.equal(recovered, leg.quote);
    const after = await f.core.read.ticketState([1n]);
    assert.equal(after.vestedProcessed, fundedYield / 7n);
    assert.equal(after.forfeitedProcessed, fundedYield - fundedYield / 7n);
    const provider = await f.core.read.creditState([f.market, 900, f.alice.account.address]);
    assert.equal(provider.vested[0], fundedYield / 7n);
    await f.backing();
  });

  it("enforces minimum share balances and same-timestamp exits across Multicall", async () => {
    const f = await fixture();
    const provide = encodeFunctionData({
      abi: f.core.abi,
      functionName: "provide",
      args: [f.market, 0, [{ amount0: 2n, amount1: 0n, minOwnership: [1n, 0n] }], false, deadlines],
    });
    const exit = encodeFunctionData({
      abi: f.core.abi,
      functionName: "exit",
      args: [f.market, 0, rangeRef, 2n * SHARE, zero, deadlines],
    });
    await assert.rejects(f.core.write.multicall([[provide, exit]], { account: f.alice.account }));
    assert.equal((await f.core.read.cellState([f.market, 0])).rangeShares, 0n);
    await f.provide(f.alice.account, 0, 2n);
    await assert.rejects(
      f.core.write.exit([f.market, 0, rangeRef, SHARE + 1n, zero, deadlines], { account: f.alice.account }),
    );
    const collect = encodeFunctionData({
      abi: f.core.abi,
      functionName: "collect",
      args: [f.market, 0, [], [rangeRef], true, false, f.alice.account.address, 3, zero],
    });
    await assert.rejects(f.core.write.multicall([[collect, exit]], { account: f.alice.account }));
    await f.networkHelpers.time.increase(TERM);
    await f.core.write.multicall([[collect, exit]], { account: f.alice.account });
    await f.provide(f.bob.account, 0, 5n);
    assert.equal((await f.core.read.cellState([f.market, 0])).rangeShares, 5n * SHARE);
    await f.core.write.withdraw([f.market, 0, f.alice.account.address, [], [], f.alice.account.address, 3, [2n, 0n]], {
      account: f.alice.account,
    });
    await f.backing();
  });

  it("renews using ordinary replacement liquidity and rolls back if FIFO consumes it", async () => {
    const f = await fixture();
    await f.seedRef();
    await f.provide(f.alice.account, 900, 1_000n);
    await f.core.write.rent([f.market, 0, 1_000n, rentLimits(1000), deadlines], { account: f.renter.account });
    const first = await f.core.read.orderState([1n]);
    await f.core.write.exit([f.market, 900, rangeRef, 1_000n * SHARE, zero, deadlines], { account: f.alice.account });
    await assert.rejects(
      f.core.write.renew([1n, 1_000n, rentLimits(1000), 0n, 10n, deadlines], { account: f.renter.account }),
    );
    assert.deepEqual(await f.core.read.orderState([1n]), first);
    await f.provide(f.bob.account, 1000, 1_000n);
    await assert.rejects(
      f.core.write.renew([1n, 1_000n, rentLimits(1100), 0n, 10n, deadlines], { account: f.renter.account }),
      /LimitExceeded/,
    );
    assert.deepEqual(await f.core.read.orderState([1n]), first);
    await f.core.write.renew([1n, 1_000n, rentLimits(1100), maxUint256, 10n, deadlines], { account: f.renter.account });
    const renewed = await f.core.read.orderState([2n]);
    assert.ok(renewed.end > first.end);
    const old = await f.core.read.orderState([1n]);
    assert.equal(old.end, first.end);
    assert.equal(old.live, false);
    assert.equal(old.cursor, 1);
    const [oldLeg] = await f.core.read.orderLegs([1n, 0n, 1n]);
    const [newLeg] = await f.core.read.orderLegs([2n, 0n, 1n]);
    assert.equal(newLeg.cell, oldLeg.cell + 1);
    await f.core.write.withdraw(
      [f.market, 900, f.alice.account.address, [1n], [], f.alice.account.address, 3, [1_000n, 0n]],
      {
        account: f.alice.account,
      },
    );
    await f.backing();
  });
  it("uses the bid side and preserves a wide funded gain index at minimum share supply", async () => {
    const f = await fixture();
    const lower = 660_000;
    await f.provide(f.alice.account, lower, 1n);
    await f.token1.write.mint([f.renter.account.address, 10n ** 29n]);
    await f.core.write.swap([f.market, 0, 1n, exactOutput(), deadlines], { account: f.renter.account });
    assert.equal((await f.core.read.marketState([f.market])).refTick, lower + 100);
    const amount = 3n * 10n ** 27n;
    await f.core.write.rent([f.market, 1, amount, rentLimits(lower), deadlines], { account: f.renter.account });
    const order = await f.core.read.orderState([1n]);
    await f.networkHelpers.time.setNextBlockTimestamp(order.start + (6n * TERM) / 7n);
    await f.core.write.repay([1n, amount, 10n ** 27n, deadlines], { account: f.renter.account });
    const cell = await f.core.read.cellState([f.market, lower]);
    assert.equal(cell.rangeShares, SHARE);
    assert.ok(cell.index[1].hi > 0n);
    const [leg] = await f.core.read.orderLegs([1n, 0n, 1n]);
    const payment = ceil(leg.fullYield * 6n, 7n);
    const view = await f.lens.read.provider([f.market, lower, f.alice.account.address, rangeRef]);
    assert.equal(view.fundedYieldX36[1], (payment - payment / 100n) * U);
    await f.core.write.exit([f.market, lower, rangeRef, SHARE, zero, deadlines], { account: f.alice.account });
    assert.equal((await f.core.read.cellState([f.market, lower])).index[1].hi, 0n);
    await f.backing();
  });

  it("keeps overlapping FIFO deadlines independent of later Rent and Exit requests", async () => {
    const f = await fixture();
    await f.seedRef();
    await f.provide(f.alice.account, 900, 1000n);
    await f.core.write.rent([f.market, 0, 1000n, rentLimits(1000), deadlines], { account: f.renter.account });
    const first = await f.core.read.orderState([1n]);
    await f.core.write.exit([f.market, 900, rangeRef, 1000n * SHARE, zero, deadlines], { account: f.alice.account });
    await f.networkHelpers.time.increase((4n * TERM) / 7n);
    await f.provide(f.bob.account, 900, 1000n);
    await f.core.write.rent([f.market, 0, 1000n, rentLimits(1000), deadlines], { account: f.renter.account });
    const second = await f.core.read.orderState([2n]);
    await f.core.write.exit([f.market, 900, rangeRef, 1000n * SHARE, zero, deadlines], { account: f.bob.account });
    await f.networkHelpers.time.increaseTo(first.end);
    await f.core.write.sync([f.market, 900]);
    const a = await f.lens.read.materializedExit([1n]);
    const b = await f.lens.read.materializedExit([2n]);
    assert.equal(a.fundedThrough.lo, 1000n * U);
    assert.equal(b.quotePrincipalX36, 0n);
    await f.core.write.withdraw(
      [f.market, 900, f.alice.account.address, [1n], [], f.alice.account.address, 3, [0n, 1n]],
      {
        account: f.alice.account,
      },
    );
    await f.networkHelpers.time.increaseTo(second.end);
    await f.core.write.withdraw([f.market, 900, f.bob.account.address, [2n], [], f.bob.account.address, 3, [0n, 1n]], {
      account: f.bob.account,
    });
    assert.equal((await f.core.read.ticketState([2n])).processed.lo, 2000n * U);
    await f.backing();
  });

  it("traverses bids inward across negative bitmap words with explicit partial fills", async () => {
    const f = await fixture();
    await f.seedRef();
    for (const lower of [-25_700, -25_600, -500, -400, -300]) {
      await f.provide(f.alice.account, lower, 0n, 1000n);
    }
    const limits = rentLimits(-25_700, {
      partialFill: true,
      minAsset: 2000n,
      price: { minTick: -25_700, maxTick: -400 },
    });
    const preview = await f.lens.read.previewMaterializedRent([f.market, 1, 4000n, limits]);
    assert.deepEqual(
      preview.result.fills.map((leg) => leg.asset),
      [1000n, 1000n, 500n, 400n],
    );
    assert.equal(preview.meetsLimits, true);
    await f.core.write.rent([f.market, 1, 4000n, limits, deadlines], { account: f.renter.account });
    assert.equal((await f.core.read.cellState([f.market, -300])).working[1], 0n);
    assert.equal((await f.core.read.cellState([f.market, -400])).working[1], 400n * U);
    await f.backing();
  });
  it("uses the exact 49-unit ceiling in Core and Lens", async () => {
    const f = await fixture();
    await f.provide(f.alice.account, -100, 1n);
    await f.core.write.swap([f.market, 0, 1n, exactOutput(), deadlines], { account: f.renter.account });
    await f.provide(f.alice.account, 900, 144_000n);
    const limits = rentLimits(1000, { maxYield: 49n });
    const preview = await f.lens.read.previewMaterializedRent([f.market, 0, 48_000n, limits]);
    assert.equal(preview.meetsLimits, true);
    assert.equal(preview.result.yieldAmount, 49n);
    await f.core.write.rent([f.market, 0, 48_000n, limits, deadlines], { account: f.renter.account });
    assert.equal((await f.core.read.orderLegs([1n, 0n, 1n]))[0].fullYield, 49n);

    const invalid = rentLimits(1000, { maxQuote: 10n ** 30n + 1n });
    await assert.rejects(f.lens.read.previewMaterializedRent([f.market, 0, 1n, invalid]));
    await assert.rejects(f.core.write.rent([f.market, 0, 1n, invalid, deadlines], { account: f.renter.account }));

    await assert.rejects(f.provide(f.alice.account, 690_800, 2n));
    await assert.rejects(f.provide(f.alice.account, -690_900, 0n, 2n));
    await f.provide(f.alice.account, 690_700, 2n);
    assert.equal((await f.core.read.nextAvailable([f.market, 0, 690_700, true]))[0], true);
    await f.provide(f.alice.account, -690_800, 0n, 2n);
    assert.equal((await f.core.read.nextAvailable([f.market, 1, -690_800, false]))[0], true);
  });
});
