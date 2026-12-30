import assert from "node:assert/strict";
import { it } from "node:test";
import { deadlines, exactOutput, fixture, rangeRef, rentLimits, SHARE, TERM, U } from "../fixture.js";

const zero = [0n, 0n] as const;

it("pools exact completed Yield across caller-sized claims while preserving payout priority", async () => {
  const f = await fixture();
  const { core, lens, market } = f;
  const owner = f.alice.account;
  const renter = f.renter.account;
  const lower = 900;
  const count = 64;
  const fraction = U / BigInt(count);
  const vested = async () => (await core.read.creditState([market, lower, owner.address])).vested[0];
  const refs = Array.from({ length: count }, (_, i) => ({ domain: 1, generation: BigInt(i + 1) }));
  const provider = (ref: (typeof refs)[number]) => core.read.providerState([market, lower, owner.address, ref]);

  await f.provide(f.owner.account, -100, 1n);
  await core.write.swap([market, 0, 1n, exactOutput(), deadlines], { account: renter });
  await f.provide(f.owner.account, 0, 0n, BigInt(count), true);
  for (const ref of refs) {
    // One raw unit of Yield shared over 64 equal shares gives the owner exactly 1/64.
    await f.provide(owner, lower, 1n, 0n, true);
    await f.provide(f.bob.account, lower, 63n, 0n, true);
    await core.write.rent([market, 0, 1n, rentLimits(1000), deadlines], { account: renter });
    await core.write.repay([ref.generation, 1n, 1n, deadlines], { account: renter });
    await core.write.swap([market, 0, 64n, exactOutput(), deadlines], { account: renter });
    await core.write.swap([market, 1, 1n, exactOutput(), deadlines], { account: renter });
  }
  await f.networkHelpers.time.increase(TERM);
  assert.deepEqual(
    await Promise.all(refs.map(async (ref) => (await provider(ref)).eligibleYieldX36[0])),
    refs.map(() => fraction),
  );
  const args = (ownership: typeof refs, tokenMask = 1, active = true) =>
    [market, lower, [], ownership, active, false, owner.address, tokenMask, zero] as const;
  const preview = (ownership: typeof refs, tokenMask = 1, active = true) =>
    lens.read.previewMaterializedClaim([
      market,
      lower,
      owner.address,
      { tickets: [], ownership, tokenMask, vested: true, active, principal: false },
    ]);
  const claim = async (ownership: typeof refs, expected: readonly [bigint, bigint], tokenMask = 1, active = true) => {
    assert.deepEqual((await preview(ownership, tokenMask, active))[0], expected);
    const call = args(ownership, tokenMask, active);
    assert.deepEqual((await core.simulate.collect(call, { account: owner.address })).result, expected);
    const balance = await f.token0.read.balanceOf([owner.address]);
    const receipt = await f.publicClient.waitForTransactionReceipt({
      hash: await core.write.collect(call, { account: owner }),
    });
    assert.equal(await f.token0.read.balanceOf([owner.address]), balance + expected[0]);
    return receipt.gasUsed;
  };

  for (const selection of [
    [refs[0], refs[0]],
    [refs[1], refs[0]],
  ]) {
    await assert.rejects(core.simulate.collect(args(selection), { account: owner.address }), /InvalidInput/);
    await assert.rejects(preview(selection), /InvalidInput/);
  }
  const whole = [1n, 0n] as const;
  const start = await f.networkHelpers.takeSnapshot();
  const fullGas = await claim(refs, whole);
  assert.equal(await vested(), 0n);
  assert.equal((await provider(refs[0])).account.completedPaid[0], fraction);
  await start.restore();

  const liability = () => core.read.tokenLiabilityX36([f.token0.address]);
  const before = await liability();
  const batchGas = await claim(refs.slice(0, 32), zero);
  if (process.env.YLD_REPORT_GAS)
    console.log(`Completed Yield claim, 32 refs: ${batchGas} gas; 64 refs: ${fullGas} gas`);
  assert.equal(await vested(), 32n * fraction);
  assert.equal(await liability(), before);
  const next = refs[32];
  await claim([next], zero, 2);
  assert.equal((await provider(next)).account.completedPaid[0], 0n);
  await core.write.withdraw([market, lower, owner.address, [], [next], owner.address, 3, zero], { account: owner });
  assert.equal((await provider(next)).account.completedPaid[0], 0n);
  assert.equal(await vested(), 32n * fraction);
  assert.equal(await liability(), before);

  await claim(refs.slice(32, 63), zero);
  const previous = await vested();
  assert.equal(previous, 63n * fraction);
  const finalGeneration = refs[63];
  const incremental = await f.networkHelpers.takeSnapshot();
  await claim([finalGeneration], whole);
  assert.equal(await vested(), 0n);
  assert.equal(await liability(), before - U);
  await claim([], zero);
  await f.backing();
  await incremental.restore();

  // A fully selected completed credit has priority over eligible Active Yield.
  await f.provide(owner, lower, 10n);
  await core.write.rent([market, 0, 1n, rentLimits(1000), deadlines], { account: renter });
  await core.write.repay([65n, 1n, 1n, deadlines], { account: renter });
  const active = await provider(rangeRef);
  assert.equal(active.fundedYieldX36[0], U);
  const exitTime = active.account.timestamp + TERM / 64n;
  await f.networkHelpers.time.increaseTo(exitTime - 1n);
  const mixed = await f.networkHelpers.takeSnapshot();
  await assert.rejects(preview([finalGeneration, rangeRef]), /InvalidInput/);
  await assert.rejects(
    core.simulate.collect(args([finalGeneration, rangeRef]), { account: owner.address }),
    /InvalidInput/,
  );
  await claim([rangeRef, finalGeneration], whole);
  const after = await provider(rangeRef);
  assert.equal(after.fundedYieldX36[0], U);
  assert.ok(after.account.timestamp > active.account.timestamp);
  assert.equal((await provider(finalGeneration)).account.completedPaid[0], fraction);
  await mixed.restore();

  // Manual Exit contributes the last fraction without paying it. Collect can then
  // recover the pooled completed Yield without selecting historical references.
  await f.networkHelpers.time.setNextBlockTimestamp(exitTime);
  await core.write.exit([market, lower, rangeRef, 10n * SHARE, zero, deadlines], { account: owner });
  assert.equal(await vested(), U);
  await claim([], whole, 1, false);
  assert.equal(await vested(), 0n);
  assert.equal((await provider(finalGeneration)).account.completedPaid[0], 0n);
  await f.backing();
});
