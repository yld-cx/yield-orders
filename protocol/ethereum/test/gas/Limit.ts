import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeAbiParameters, encodeFunctionData, parseEventLogs, type Hash } from "viem";
import { deadlines, exactOutput, fixture, marketId, rangeRef, rentLimits, SHARE, TERM, U } from "../fixture.js";

const zero = [0n, 0n] as const;
const limitRef = (direction: 0 | 1, generation = 1n) => ({ domain: direction + 1, generation });
const netQuote = (gross: bigint, divisor: bigint) => gross - (gross / (divisor * U)) * U;

describe("Limit ownership", () => {
  for (const dir of [0, 1] as const) {
    it(`splits partial Swap, Rent, Repay and maturity in direction ${dir}`, async () => {
      const f = await fixture();
      const { market, core, lens } = f;
      const owner = f.alice.account;
      const renter = f.renter.account;
      const lower = dir === 0 ? 900 : -1000;
      const tick = dir === 0 ? lower + 100 : lower;
      const ref = limitRef(dir);
      const amounts = (raw: bigint) => (dir === 0 ? [raw, 0n] : [0n, raw]) as [bigint, bigint];
      const read = () => core.read.providerState([market, lower, owner.address, ref]);
      const cell = () => core.read.cellState([market, lower]);
      const measure = async (label: string, hash: Promise<Hash>) => {
        const receipt = await f.publicClient.waitForTransactionReceipt({ hash: await hash });
        if (process.env.YLD_REPORT_GAS) console.log(`Mixed direction ${dir} ${label}: ${receipt.gasUsed} gas`);
        return receipt;
      };

      await f.provide(f.owner.account, dir === 0 ? -100 : 0, ...amounts(1n));
      await core.write.swap([market, dir, 1n, exactOutput(), deadlines], { account: renter });
      await f.provide(owner, lower, ...amounts(60_000n), true);
      await f.provide(owner, lower, ...amounts(40_000n));
      const swap = [market, dir, 19_980n, exactOutput(), deadlines] as const;
      const { result } = await core.simulate.swap(swap, { account: renter.address });
      const [fill] = result.fills;
      const limitAsset = (19_999n * U * 3n) / 5n;
      const limitGross = (fill.quote * U * 3n) / 5n;
      const limitQuote = netQuote(limitGross, 1000n);
      const rangeQuote = netQuote(fill.quote * U - limitGross, 10_000n);
      assert.deepEqual(
        [fill.limitAssetX36, fill.limitProceedsX36, fill.rangeProceedsX36],
        [limitAsset, limitQuote, rangeQuote],
      );
      assert.deepEqual((await lens.read.previewMaterializedSwap([market, dir, swap[2], swap[3]])).result, result);
      const receipt = await measure("Swap", core.write.swap(swap, { account: renter }));
      const [conversion] = parseEventLogs({ abi: core.abi, logs: receipt.logs, eventName: "Converted" });
      assert.equal(conversion.args.generation, 1n);
      assert.equal(conversion.args.limitProceedsX36, limitQuote);
      assert.equal((await cell()).available[1 - dir], rangeQuote);

      const before = await read();
      const selection = { tickets: [], ownership: [ref], tokenMask: 3, vested: false, active: false, principal: true };
      const [projected] = await lens.read.previewMaterializedClaim([market, lower, owner.address, selection]);
      const withdraw = [market, lower, owner.address, [], [ref], owner.address, 3, projected] as const;
      assert.equal(projected[1 - dir], before.proceedsX36 / U);
      assert.ok(projected[1 - dir] > 0n);
      await measure("Withdraw", core.write.withdraw(withdraw, { account: owner }));
      assert.deepEqual((await read()).availablePrincipalX36, before.availablePrincipalX36);
      assert.equal((await read()).account.shares, before.account.shares);

      // Trade at the opposite boundary to move REF one grid from the original direction.
      await core.write.swap([market, 1 - dir, 1n, exactOutput(), deadlines], { account: renter });
      const rent = [market, dir, 7000n, rentLimits(tick), deadlines] as const;
      const state = await cell();
      const expectedLimitRent = (rent[2] * U * state.limitAvailable[dir]) / state.available[dir];
      const preview = await lens.read.previewMaterializedRent([market, dir, rent[2], rent[3]]);
      assert.equal(preview.result.fills[0].limitAssetX36, expectedLimitRent);
      await measure("Rent", core.write.rent(rent, { account: renter }));
      assert.equal((await cell()).limitWorking[dir], expectedLimitRent);
      assert.equal((await core.read.orderState([1n])).legCount, 1n);

      await f.networkHelpers.time.increase(TERM / 3n);
      const repay = [1n, 1973n, 1000n, deadlines] as const;
      await measure("Repay", core.write.repay(repay, { account: renter }));
      const limitRepaid = (repay[1] * U * expectedLimitRent) / (rent[2] * U);
      const remaining = await cell();
      assert.equal(remaining.limitWorking[dir], expectedLimitRent - limitRepaid);
      assert.equal(remaining.limitAvailable[dir], state.limitAvailable[dir] - expectedLimitRent + limitRepaid);
      assert.ok((await read()).fundedYieldX36[dir] > 0n);
      assert.ok((await core.read.providerState([market, lower, owner.address, rangeRef])).fundedYieldX36[dir] > 0n);
      await f.networkHelpers.time.increaseTo((await core.read.orderState([1n])).end);
      const due = await lens.read.cell([market, lower]);
      const gross = due.materialized.dueQuote[dir] * U;
      const limitMaturedGross = (gross * remaining.limitWorking[dir]) / remaining.working[dir];
      const rangeMaturedQuote = netQuote(gross - limitMaturedGross, 10_000n);
      const liabilityToken = dir === 0 ? f.token1.address : f.token0.address;
      const liability = await core.read.tokenLiabilityX36([liabilityToken]);
      await measure("maturity", core.write.sync([market, lower]));
      assert.equal((await cell()).available[1 - dir], remaining.available[1 - dir] + rangeMaturedQuote);
      assert.equal((await cell()).available[1 - dir], due.projectedAvailable[1 - dir]);
      assert.equal((await cell()).limitWorking[dir], 0n);
      assert.equal(
        await core.read.tokenLiabilityX36([liabilityToken]),
        liability - gross + rangeMaturedQuote + netQuote(limitMaturedGross, 1000n),
      );
      await f.backing();
    });
  }

  it("isolates completed generations and pools fractional proceeds for delegated claims", async () => {
    const f = await fixture();
    const { market, core, lens } = f;
    const owner = f.alice.account;
    const next = f.bob.account;
    const renter = f.renter.account;
    const lower = 900;
    const first = limitRef(0);
    const second = limitRef(0, 2n);
    const third = limitRef(0, 3n);
    const otherDirection = limitRef(1);
    await f.provide(owner, lower, 3n, 8n, true);
    for (let generation = 1n; generation <= 2n; ++generation) {
      if (generation === 2n) await f.provide(owner, lower, 3n, 0n, true);
      await core.write.swap([market, 0, 3n, exactOutput(), deadlines], { account: renter });
      const state = await core.read.ownershipState([market, lower, limitRef(0, generation)]);
      assert.equal(state.completed, true);
      assert.deepEqual(state.available, zero);
    }
    await f.provide(next, lower, 50n, 0n, true);
    assert.deepEqual(await core.read.getProvidePositions([owner.address, 0n, 40n]), [
      { market, lower, ownership: first },
      { market, lower, ownership: otherDirection },
      { market, lower, ownership: second },
    ]);
    const active = await core.read.providerState([market, lower, next.address, third]);
    assert.deepEqual(active.availablePrincipalX36, [50n * U, 0n]);
    assert.equal(active.proceedsX36, 0n);
    assert.deepEqual(active.fundedYieldX36, zero);
    assert.equal(
      (await core.read.providerState([market, lower, owner.address, otherDirection])).account.shares,
      8n * SHARE,
    );

    const credits = await Promise.all(
      [first, second].map((ref) => core.read.providerState([market, lower, owner.address, ref])),
    );
    assert.deepEqual(
      credits.map((p) => p.proceedsX36),
      [4n * U - 1n, 4n * U - 1n],
    );
    assert.ok(credits.every((p) => p.proceedsRemainder !== 0n));
    await core.write.setExitRecipient([market, lower, next.address], { account: owner });
    const selection = {
      tickets: [],
      ownership: [first, second],
      tokenMask: 2,
      vested: false,
      active: false,
      principal: true,
    };
    const [projected] = await lens.read.previewMaterializedClaim([market, lower, owner.address, selection]);
    assert.deepEqual(projected, [0n, 7n]);
    const claim = (refs: readonly ReturnType<typeof limitRef>[]) =>
      [market, lower, owner.address, [], refs, next.address, 2, zero] as const;
    await assert.rejects(core.simulate.withdraw(claim([first, first]), { account: next.address }));
    await assert.rejects(core.simulate.withdraw(claim([third]), { account: next.address }));
    await assert.rejects(core.simulate.withdraw(claim([limitRef(0, 4n)]), { account: next.address }));
    await assert.rejects(
      core.simulate.exit([market, lower, first, 3n * SHARE, zero, deadlines], { account: owner.address }),
    );
    assert.deepEqual(
      (await core.simulate.withdraw(claim([first, second]), { account: next.address })).result,
      projected,
    );
    await core.write.withdraw(claim([first, second]), { account: next });
    assert.deepEqual((await core.simulate.withdraw(claim([]), { account: next.address })).result, zero);
    const pooled = await core.read.creditState([market, lower, owner.address]);
    assert.equal(pooled.principal[1], U - 1n);
    assert.ok(pooled.proceedsRemainder[1] > 0n);
    await core.write.swap([market, 1, 1n, exactOutput(), deadlines], { account: renter });
    await core.write.rent([market, 0, 4n, rentLimits(1000), deadlines], { account: renter });
    await core.write.repay([1n, 4n, 4n, deadlines], { account: renter });
    assert.equal((await core.read.providerState([market, lower, next.address, third])).fundedYieldX36[0], U);
    assert.deepEqual((await core.read.providerState([market, lower, owner.address, first])).fundedYieldX36, zero);
    await f.backing();
  });

  it("keeps the original clock and cumulative vested cap after natural completion", async () => {
    const f = await fixture();
    const { market, core } = f;
    const owner = f.alice.account;
    const renter = f.renter.account;
    const lower = 900;
    const ref = limitRef(0);
    await f.provide(f.owner.account, -100, 1n);
    await core.write.swap([market, 0, 1n, exactOutput(), deadlines], { account: renter });
    await f.provide(owner, lower, 4_000_001n, 0n, true);
    await core.write.rent([market, 0, 4_000_001n, rentLimits(1000), deadlines], { account: renter });
    await f.networkHelpers.time.increase(TERM / 3n);
    await core.write.repay([1n, 4_000_001n, 1_000_000n, deadlines], { account: renter });
    const state = () => core.read.providerState([market, lower, owner.address, ref]);
    const before = await state();
    await core.write.swap([market, 0, 3_996_001n, exactOutput(), deadlines], { account: renter });
    assert.equal((await core.read.ownershipState([market, lower, ref])).completed, true);
    const collect = [market, lower, [], [ref], true, false, owner.address, 1, zero] as const;
    const first = (await core.simulate.collect(collect, { account: owner.address })).result[0];
    assert.ok(first > 0n && first * U < before.fundedYieldX36[0]);
    const call = encodeFunctionData({ abi: core.abi, functionName: "collect", args: collect });
    const { result } = await core.simulate.multicall([[call, call]], { account: owner.address });
    const payoutTypes = [{ type: "uint256[2]" }] as const;
    assert.deepEqual(decodeAbiParameters(payoutTypes, result[0])[0], [first, 0n]);
    assert.deepEqual(decodeAbiParameters(payoutTypes, result[1])[0], zero);
    await core.write.multicall([[call, call]], { account: owner });
    const claimed = await state();
    assert.equal(claimed.account.timestamp, before.account.timestamp);
    assert.ok(claimed.account.completedPaid[0] > 0n);
    assert.equal(claimed.fundedYieldX36[0] + claimed.account.completedPaid[0], before.fundedYieldX36[0]);
    await f.networkHelpers.time.increaseTo(before.account.timestamp + TERM);
    await core.write.collect(collect, { account: owner });
    const fullyVested = await state();
    assert.equal(fullyVested.fundedYieldX36[0], 0n);
    assert.equal(fullyVested.account.completedPaid[0], before.fundedYieldX36[0]);
    assert.equal((await core.read.creditState([market, lower, owner.address])).vested[0], before.fundedYieldX36[0] % U);
    await f.backing();
  });

  it("completes a fully rented generation during lazy settlement before accepting fresh shares", async () => {
    const f = await fixture();
    const { market, core, lens } = f;
    const owner = f.alice.account;
    const exiting = f.bob.account;
    const renter = f.renter.account;
    const lower = 900;
    const ref = limitRef(0);
    await f.provide(f.owner.account, -100, 1n);
    await core.write.swap([market, 0, 1n, exactOutput(), deadlines], { account: renter });
    await f.provide(owner, lower, 3060n, 0n, true);
    await f.provide(exiting, lower, 1000n, 0n, true);
    await core.write.rent([market, 0, 4060n, rentLimits(1000), deadlines], { account: renter });
    await core.write.exit([market, lower, ref, 1000n * SHARE, zero, deadlines], { account: exiting });
    await f.networkHelpers.time.increaseTo((await core.read.orderState([1n])).end);
    const due = await lens.read.cell([market, lower]);
    const gross = due.materialized.dueQuote[0] * U;
    const fifoGross = (gross * 1000n) / 4060n;
    assert.deepEqual(due.dueExitProceedsX36, [0n, netQuote(fifoGross, 1000n)]);
    assert.deepEqual(due.dueLimitProceedsX36, [0n, netQuote(gross - fifoGross, 1000n)]);
    assert.deepEqual(due.projectedAvailable, zero);
    await f.provide(owner, lower, 11n, 0n, true);
    assert.equal((await core.read.ownershipState([market, lower, ref])).completed, true);
    assert.deepEqual((await core.read.ownershipState([market, lower, limitRef(0, 2n)])).available, [11n * U, 0n]);
    const historical = await core.read.providerState([market, lower, owner.address, ref]);
    const entitlement = ((due.dueLimitProceedsX36[1] * U) / (3060n * SHARE)) * (3060n * SHARE);
    assert.equal(historical.proceedsX36, entitlement / U);
    assert.equal(historical.proceedsRemainder, entitlement % U);
    const [ticketId] = await core.read.getExitTickets([exiting.address, market, lower, 0n, 1n]);
    const ticket = await lens.read.materializedExit([ticketId]);
    assert.deepEqual(ticket.ticket.ownership, ref);
    assert.equal(ticket.quotePrincipalX36, due.dueExitProceedsX36[1]);
    assert.equal(ticket.newVestedYieldX36, 0n);
    await f.backing();
  });

  it("prices late entry on unconverted principal and forfeits only the manual burn's unvested Yield", async () => {
    const f = await fixture();
    const { market, core } = f;
    const owner = f.alice.account;
    const entrant = f.bob.account;
    const renter = f.renter.account;
    const lower = 900;
    const ref = limitRef(0);
    await f.provide(f.owner.account, -100, 1n);
    await core.write.swap([market, 0, 1n, exactOutput(), deadlines], { account: renter });
    await f.provide(owner, lower, 4_000_001n, 0n, true);
    await core.write.rent([market, 0, 4_000_001n, rentLimits(1000), deadlines], { account: renter });
    await f.networkHelpers.time.increase(TERM / 3n);
    await core.write.repay([1n, 2_000_000n, 1_000_000n, deadlines], { account: renter });
    await core.write.swap([market, 0, 999_001n, exactOutput(), deadlines], { account: renter });
    const read = (address = owner.address) => core.read.providerState([market, lower, address, ref]);
    const before = await read();
    assert.ok(before.proceedsX36 > 0n && before.fundedYieldX36[0] > 0n);
    const deposit = 7001n;
    const principal = before.availablePrincipalX36[0] + before.workingPrincipalX36[0];
    await f.provide(entrant, lower, deposit, 0n, true);
    const entered = await read(entrant.address);
    assert.equal(entered.account.shares, (deposit * U * before.account.shares) / principal);
    assert.equal(entered.proceedsX36, 0n);
    assert.deepEqual(entered.fundedYieldX36, zero);

    const burn = before.account.shares / 2n;
    const now = before.account.timestamp + TERM / 2n;
    const attributable = (before.fundedYieldX36[0] * burn) / before.account.shares;
    const vested = (attributable * (now - before.account.timestamp)) / TERM;
    await f.networkHelpers.time.setNextBlockTimestamp(now);
    const liability = await core.read.tokenLiabilityX36([f.token0.address]);
    await core.write.exit([market, lower, ref, burn, zero, deadlines], { account: owner });
    assert.equal(await core.read.tokenLiabilityX36([f.token0.address]), liability - attributable + vested);
    const after = await read();
    assert.equal(after.fundedYieldX36[0], before.fundedYieldX36[0] - attributable);
    assert.equal(after.proceedsX36, before.proceedsX36);
    assert.equal(after.account.timestamp, before.account.timestamp);
    const [ticketId] = await core.read.getExitTickets([owner.address, market, lower, 0n, 10n]);
    const ticket = await core.read.ticketState([ticketId]);
    assert.deepEqual(ticket.ownership, ref);
    assert.equal(ticket.age, TERM / 2n);
    const credits = await core.read.creditState([market, lower, owner.address]);
    assert.ok(credits.principal[0] > 0n && credits.vested[0] > 0n && after.eligibleYieldX36[0] > 0n);
    const collect = [market, lower, [], [ref], true, true, owner.address, 1, zero] as const;
    const expected = (credits.principal[0] + credits.vested[0] + after.eligibleYieldX36[0]) / U;
    assert.equal((await core.simulate.collect(collect, { account: owner.address })).result[0], expected);
    await core.write.collect(collect, { account: owner });
    const remaining = await core.read.creditState([market, lower, owner.address]);
    assert.equal(remaining.vested[0], 0n);
    assert.ok(remaining.principal[0] < U);
    await f.backing();
  });

  it("limits the combined share supply and preserves a wide proceeds index", async () => {
    const f = await fixture();
    const { market, core } = f;
    const owner = f.alice.account;
    const renter = f.renter.account;
    const cap = 10n ** 30n;
    await f.token0.write.mint([owner.address, cap]);
    await f.provide(owner, 0, cap, 0n, true);
    await assert.rejects(f.provide(owner, 0, 0n, 1n));
    await assert.rejects(f.provide(owner, 0, 0n, 1n, true));

    // A second market keeps the high-price execution independent of the lower ask.
    const token = await f.viem.deployContract("MockERC20", ["Third", "T", 18]);
    await core.write.createMarket([f.token1.address, token.address]);
    const id = marketId(f.token1.address, token.address);
    const { tokens } = await core.read.marketState([id]);
    const asset = await f.viem.getContractAt("MockERC20", tokens[0]);
    const quote = await f.viem.getContractAt("MockERC20", tokens[1]);
    await asset.write.mint([owner.address, 1n]);
    await asset.write.approve([core.address, deadlines], { account: owner });
    await quote.write.mint([renter.address, 10n ** 29n]);
    await quote.write.approve([core.address, deadlines], { account: renter });
    const lower = 660_000;
    const ref = limitRef(0);
    await core.write.provide([id, lower, [{ amount0: 1n, amount1: 0n, minShares: [SHARE, 0n] }], true, deadlines], {
      account: owner,
    });
    const { result } = await core.simulate.swap([id, 0, 1n, exactOutput(), deadlines], { account: renter.address });
    await core.write.swap([id, 0, 1n, exactOutput(), deadlines], { account: renter });
    const state = await core.read.ownershipState([id, lower, ref]);
    assert.equal(state.completed, true);
    assert.ok(state.proceedsIndex.hi > 0n);
    const provider = await core.read.providerState([id, lower, owner.address, ref]);
    assert.equal(provider.proceedsX36, netQuote(result.quote * U, 1000n));
    await core.write.withdraw([id, lower, owner.address, [], [ref], owner.address, 2, [0n, provider.proceedsX36 / U]], {
      account: owner,
    });
    assert.equal(await core.read.tokenLiabilityX36([quote.address]), 0n);
    await f.backing();
  });
});
