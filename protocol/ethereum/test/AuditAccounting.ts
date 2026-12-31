import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deadlines, exactOutput, fixture, rangeRef, rentLimits, SHARE, U } from "./fixture.js";

const zero = [0n, 0n] as const;
const limitRef = (dir: number) => ({ domain: dir + 1, generation: 1n });
const sides = (dir: number, amount: bigint) => (dir === 0 ? [amount, 0n] : [0n, amount]) as [bigint, bigint];
const at = (minTick: number, maxTick = minTick) => ({ minTick, maxTick });

describe("v0.7 defensive accounting regressions", () => {
  for (const dir of [0, 1] as const) {
    it(`keeps sub-raw Limit dust backed and accepts deposits in direction ${dir}`, async () => {
      const f = await fixture();
      const { core, lens, market } = f;
      const alice = f.alice.account;
      const lower = dir === 0 ? -100 : 0;
      const ref = limitRef(dir);
      const read = () => core.read.providerState([market, lower, alice.address, ref]);
      await f.provide(alice, lower, ...sides(dir, 100n), true);
      await f.networkHelpers.mine();
      const [immediate, pending] = await lens.read.previewExitPrincipal([market, lower, alice.address, ref, 1n]);
      assert.deepEqual(immediate, sides(dir, 1n));
      assert.deepEqual(pending, zero);
      await core.write.exit([market, lower, ref, 1n, immediate, deadlines], { account: alice });
      await core.write.swap([market, dir, 99n, exactOutput(), deadlines], { account: f.renter.account });

      const original = await read();
      assert.equal(original.completed, false);
      assert.ok(original.account.principalX36 <= U - 1n);
      assert.ok(original.account.principalX36 >= U - 2n);
      assert.ok(original.proceedsX36 >= 99n * U - 1n);
      let active = U - 1n;
      for (const deposit of [10n ** 18n, 10n ** 12n, 10n ** 9n]) {
        await f.provide(f.bob.account, lower, ...sides(dir, deposit), true);
        active += deposit * U;
        assert.equal((await core.read.ownershipState([market, lower, ref])).limitPrincipalX36, active);
        assert.equal((await read()).proceedsX36, original.proceedsX36);
      }
      const claim = [market, lower, alice.address, [], [ref], alice.address, 3, zero] as const;
      const { result } = await core.simulate.withdraw(claim, { account: alice.address });
      assert.equal(result[1 - dir], original.proceedsX36 / U);
      await core.write.withdraw(claim, { account: alice });
      assert.equal((await read()).account.principalX36, original.account.principalX36);
      await f.backing();
    });

    it(`handles six and one hundred 99% depletion cycles in direction ${dir}`, async () => {
      const f = await fixture();
      const { core, market } = f;
      const alice = f.alice.account;
      const bob = f.bob.account;
      const lower = -100;
      const ref = limitRef(dir);
      const read = (owner: typeof alice) => core.read.providerState([market, lower, owner.address, ref]);
      await f.provide(alice, lower, ...sides(dir, 50n), true);
      await f.provide(bob, lower, ...sides(dir, 50n), true);
      const quotePerSwap = dir === 0 ? 99n : 100n;
      const claim = [market, lower, bob.address, [], [ref], bob.address, 3, zero] as const;
      const quote = dir === 0 ? f.token1 : f.token0;
      const quoteBefore = await quote.read.balanceOf([bob.address]);
      for (let cycle = 1; cycle <= 100; ++cycle) {
        const { result } = await core.simulate.swap([market, dir, 99n, exactOutput(), deadlines], {
          account: f.renter.account.address,
        });
        assert.equal(result.quote, quotePerSwap);
        await core.write.swap([market, dir, 99n, exactOutput(), deadlines], { account: f.renter.account });
        await f.provide(bob, lower, ...sides(dir, 99n), true);
        if (cycle % 5 === 0) await core.write.withdraw(claim, { account: bob });
        if (cycle !== 1 && cycle !== 6 && cycle !== 100) continue;

        const a = await read(alice);
        const b = await read(bob);
        const denom = 100n ** BigInt(cycle);
        const exactAlicePrincipal = (50n * U) / denom;
        const exactAliceProceeds = (quotePerSwap * U * (denom - 1n) * 50n) / (99n * denom);
        const exactBobProceeds = BigInt(cycle) * quotePerSwap * U - exactAliceProceeds;
        const bobCredit = await core.read.creditState([market, lower, bob.address]);
        const paid = ((await quote.read.balanceOf([bob.address])) - quoteBefore) * U;
        const accountedBob = b.proceedsX36 + bobCredit.principal[1 - dir] + paid;

        assert.ok(a.account.principalX36 <= exactAlicePrincipal);
        assert.ok(a.account.principalX36 + b.account.principalX36 <= 100n * U);
        assert.ok(exactAliceProceeds - a.proceedsX36 >= 0n && exactAliceProceeds - a.proceedsX36 <= BigInt(cycle));
        assert.ok(exactBobProceeds - accountedBob >= 0n && exactBobProceeds - accountedBob <= 2n * BigInt(cycle));
        assert.equal((await core.read.cellState([market, lower])).rangeShares, 0n);
      }
      const exhausted = await read(alice);
      assert.equal(exhausted.completed, false);
      assert.equal(exhausted.account.principalX36, 0n);
      const live = await f.networkHelpers.takeSnapshot();
      await core.write.collect([market, lower, [], [ref], true, false, alice.address, 3, zero], { account: alice });
      assert.equal((await read(alice)).account.timestamp, exhausted.account.timestamp);
      await live.restore();

      await core.write.swap([market, dir, 100n, exactOutput(), deadlines], { account: f.renter.account });
      assert.equal((await read(alice)).completed, true);
      const historic = [market, lower, alice.address, [], [ref], alice.address, 3, zero] as const;
      const receipt = await f.publicClient.waitForTransactionReceipt({
        hash: await core.write.withdraw(historic, { account: alice }),
      });
      if (process.env.YLD_REPORT_GAS) console.log(`19-scale Limit history, direction ${dir}: ${receipt.gasUsed} gas`);
      await f.provide(alice, lower, ...sides(dir, 10n));
      await f.provide(alice, lower, ...sides(1 - dir, 10n), true);
      assert.equal((await core.read.cellState([market, lower])).rangeShares, 10n * SHARE);
      await f.backing();
    });

    it(`distinguishes integer rounding from exhausted exact-input depth in direction ${dir}`, async () => {
      const f = await fixture();
      const { core, lens, market } = f;
      const account = f.renter.account;
      const tick = dir === 0 ? 300_000 : -300_000;
      const lower = tick - (dir === 0 ? 100 : 0);
      const n = 10001n ** 300_000n;
      const d = 10000n ** 300_000n;
      const cost = (gross: bigint) => (gross * n + d - 1n) / d;
      const budgetFor = (gross: bigint) => cost(gross) + n / (2n * d);
      const one = budgetFor(1n);
      const three = budgetFor(3n);
      const limits = { price: at(tick), minAsset: 1n, maxQuote: three, exactOutput: false, partialFill: false };
      const simulate = (amount: bigint, guards = limits) =>
        core.simulate.swap([market, dir, amount, guards, deadlines], { account: account.address });
      const preview = (amount: bigint, guards = limits) =>
        lens.read.previewMaterializedSwap([market, dir, amount, guards]);
      const initial = await f.networkHelpers.takeSnapshot();
      await f.provide(f.alice.account, lower, ...sides(dir, 100n), true);
      for (const gross of [1n, 2n, 3n]) {
        const budget = budgetFor(gross);
        const result = await simulate(budget);
        assert.equal(result.result.asset, gross);
        assert.equal(result.result.quote, cost(gross));
        const projected = await preview(budget);
        assert.equal(projected.meetsLimits, true);
        assert.deepEqual(projected.result, result.result);
      }
      const unaffordable = cost(1n) - 1n;
      await assert.rejects(simulate(unaffordable), /InsufficientLiquidity/);
      assert.equal((await preview(unaffordable)).meetsLimits, false);
      await assert.rejects(simulate(three + 1n), /InvalidInput/);
      await assert.rejects(preview(three + 1n), /InvalidInput/);
      await assert.rejects(simulate(one, { ...limits, minAsset: 2n }), /InsufficientLiquidity/);
      const partial = { ...limits, partialFill: true, maxQuote: one };
      assert.equal((await preview(three, partial)).meetsLimits, true);
      assert.equal((await simulate(three, partial)).result.quote, cost(1n));
      await initial.restore();

      await f.provide(f.alice.account, lower, ...sides(dir, 1n), true);
      assert.equal((await preview(one)).meetsLimits, true);
      assert.equal((await simulate(one)).result.quote, cost(1n));
      assert.equal((await preview(three)).meetsLimits, false);
      await assert.rejects(simulate(three), /InsufficientLiquidity/);

      const nextTick = dir === 0 ? 350_000 : -350_000;
      await f.provide(f.alice.account, nextTick - (dir === 0 ? 100 : 0), ...sides(dir, 1n), true);
      const wide = { ...limits, price: at(Math.min(tick, nextTick), Math.max(tick, nextTick)) };
      assert.equal((await preview(three, wide)).meetsLimits, true);
      assert.equal((await preview(three, { ...wide, price: at(nextTick) })).meetsLimits, false);
      await assert.rejects(simulate(three, { ...wide, price: at(nextTick) }), /LimitExceeded/);
      const quote = dir === 0 ? f.token1 : f.token0;
      const before = await quote.read.balanceOf([account.address]);
      await core.write.swap([market, dir, three, wide, deadlines], { account });
      assert.equal(before - (await quote.read.balanceOf([account.address])), cost(1n));
      await f.backing();
    });
  }

  it("preserves fractional Working and funds old FIFO tickets after a manual generation rollover", async () => {
    const f = await fixture();
    const { core, lens, market } = f;
    const owner = f.alice.account;
    const lower = 900;
    const ref = limitRef(0);
    await f.seedRef();
    await f.provide(owner, lower, 3n, 0n, true);
    await core.write.rent([market, 0, 2n, rentLimits(1000), deadlines], { account: f.renter.account });
    await assert.rejects(lens.read.previewExitPrincipal([market, lower, owner.address, ref, 0n]), /InvalidInput/);
    const firstAmount = 3n * U - 2n;
    const [available, pending] = await lens.read.previewExitPrincipal([market, lower, owner.address, ref, firstAmount]);
    assert.deepEqual(available, [U - 1n, 0n]);
    assert.deepEqual(pending, [2n * U - 1n, 0n]);
    await assert.rejects(
      core.simulate.exit([market, lower, ref, firstAmount, [U, 0n], deadlines], { account: owner.address }),
      /LimitExceeded/,
    );
    await core.write.exit([market, lower, ref, firstAmount, available, deadlines], { account: owner });
    const dust = await core.read.ownershipState([market, lower, ref]);
    assert.equal(dust.completed, false);
    assert.deepEqual(dust.available, [1n, 0n]);
    assert.deepEqual(dust.working, [1n, 0n]);

    const snapshot = await f.networkHelpers.takeSnapshot();
    const end = (await core.read.orderState([1n])).end;
    await f.networkHelpers.time.increaseTo(end);
    await core.write.sync([market, lower]);
    const settled = await core.read.ownershipState([market, lower, ref]);
    assert.equal(settled.completed, false);
    assert.deepEqual(settled.working, zero);
    assert.deepEqual(settled.available, [1n, 0n]);
    await snapshot.restore();

    const [lastAvailable, lastPending] = await lens.read.previewExitPrincipal([
      market,
      lower,
      owner.address,
      ref,
      deadlines,
    ]);
    assert.deepEqual(lastAvailable, [1n, 0n]);
    assert.deepEqual(lastPending, [1n, 0n]);
    await core.write.exit([market, lower, ref, deadlines, lastAvailable, deadlines], { account: owner });
    assert.equal((await core.read.ownershipState([market, lower, ref])).completed, true);
    await f.provide(owner, lower, 11n, 0n, true);
    const next = { domain: 1, generation: 2n };
    assert.equal((await core.read.providerState([market, lower, owner.address, next])).account.principalX36, 11n * U);
    await f.networkHelpers.time.increaseTo(end);
    await core.write.sync([market, lower]);
    const later = await lens.read.materializedExit([2n]);
    assert.deepEqual(later.ticket.ownership, ref);
    assert.ok(later.quotePrincipalX36 >= 1n);
    assert.equal((await core.read.providerState([market, lower, owner.address, next])).proceedsX36, 0n);
    await f.backing();
  });

  it("applies the Range provider minimum to the final two-sided mint", async () => {
    const f = await fixture();
    const { core, market } = f;
    const owner = f.alice.account;
    const bob = f.bob.account;
    await f.provide(owner, 0, 1n, 1n);
    await assert.rejects(f.provide(bob, 0, 1n), /LimitExceeded/);
    const before = await core.read.cellState([market, 0]);
    const both = { amount0: 1n, amount1: 1n, minOwnership: [SHARE, 0n] } as const;
    await assert.rejects(core.write.provide([market, 0, [both], false, deadlines], { account: bob }), /LimitExceeded/);
    assert.deepEqual(await core.read.cellState([market, 0]), before);
    await f.provide(bob, 0, 1n, 1n);
    assert.ok((await core.read.providerState([market, 0, bob.address, rangeRef])).account.shares >= SHARE);
    await f.provide(bob, 0, 1n);
    await f.backing();
  });
  it("preserves fee-free indirect redistribution through ordinary Range Provide and Exit", async () => {
    const f = await fixture();
    const { core, market } = f;
    const bob = f.bob.account;
    await f.provide(f.alice.account, 0, 10_000n, 10_000n);
    await f.provide(bob, 0, 1000n);
    await f.networkHelpers.mine();
    const state = await core.read.cellState([market, 0]);
    const account = await core.read.providerState([market, 0, bob.address, rangeRef]);
    const amounts = state.available.map((balance) => (balance * account.account.shares) / state.rangeShares);
    assert.ok(amounts[1] > 400n * U);
    await core.write.exit([market, 0, rangeRef, deadlines, [amounts[0], amounts[1]], deadlines], { account: bob });
    const credit = await core.read.creditState([market, 0, bob.address]);
    assert.deepEqual(credit.principal, amounts);
    const raw = [amounts[0] / U, amounts[1] / U] as const;
    await core.write.withdraw([market, 0, bob.address, [], [], bob.address, 3, raw], { account: bob });
    for (const token of [f.token0, f.token1]) {
      assert.equal((await core.simulate.collectFees([token.address])).result, 0n);
    }
    await f.backing();
  });
});
