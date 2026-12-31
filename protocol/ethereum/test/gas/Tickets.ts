import assert from "node:assert/strict";
import { it } from "node:test";
import { deadlines, fixture, marketId, rangeRef, rentLimits, SHARE, U } from "../fixture.js";

const zero = [0n, 0n] as const;

it("validates ordered issued tickets consistently, and measures 16 to 128 ticket claims", async () => {
  const f = await fixture();
  const { core, lens, market } = f;
  const owner = f.alice.account;
  const renter = f.renter.account;
  const lower = 900;
  const size = 128;
  await f.seedRef();
  await f.provide(owner, lower, BigInt(size));
  await core.write.rent([market, 0, BigInt(size), rentLimits(1000), deadlines], { account: renter });
  await f.networkHelpers.mine();
  for (let i = 0; i < size; ++i) {
    await core.write.exit([market, lower, rangeRef, SHARE, zero, deadlines], { account: owner });
  }
  const ids = await core.read.getExitTickets([owner.address, market, lower, 0n, BigInt(size)]);
  assert.deepEqual(
    ids,
    Array.from({ length: size }, (_, i) => BigInt(i + 1)),
  );
  const args = (tickets: readonly bigint[], account = owner, at = lower) =>
    [market, at, account.address, tickets, [], account.address, 3, zero] as const;
  const preview = (tickets: readonly bigint[], account = owner, at = lower) =>
    lens.read.previewMaterializedClaim([
      market,
      at,
      account.address,
      { tickets, ownership: [], tokenMask: 3, vested: false, active: false, principal: true },
    ]);
  const simulate = (tickets: readonly bigint[], account = owner, at = lower) =>
    core.simulate.withdraw(args(tickets, account, at), { account: account.address });
  for (const ids of [[1n, 1n], [2n, 1n], [0n], [BigInt(size + 1)]]) {
    await assert.rejects(simulate(ids), /InvalidInput/);
    await assert.rejects(preview(ids), /InvalidInput/);
  }
  for (const make of [simulate, preview]) {
    await assert.rejects(make([1n], f.bob.account), /Unauthorized/);
    await assert.rejects(make([1n], owner, 0), /Unauthorized/);
  }
  for (const id of [0n, 500n]) {
    for (const pending of [
      () => core.read.ticketState([id]),
      () => core.read.materializedTicket([id]),
      () => lens.read.materializedExit([id]),
      () => core.read.orderState([id]),
      () => core.read.orderLegs([id, 100n, 0n]),
      () => lens.read.order([id]),
      () => lens.read.orderLegs([id, 100n, 0n]),
      () => core.simulate.repay([id, 1n, 1n, deadlines], { account: renter.address }),
      () => core.simulate.renew([id, 1n, rentLimits(1000), 0n, 1n, deadlines], { account: renter.address }),
    ])
      await assert.rejects(pending(), /InvalidInput/);
  }
  await assert.rejects(core.simulate.repay([1n, 1n, 1n, deadlines], { account: owner.address }), /Unauthorized/);
  assert.deepEqual(await core.read.orderLegs([1n, 100n, 2n]), []);
  await core.write.repay([1n, BigInt(size), BigInt(size), deadlines], { account: renter });
  assert.equal((await core.read.orderState([1n])).live, false);
  assert.equal((await lens.read.order([1n])).owner.toLowerCase(), renter.address.toLowerCase());

  for (const count of [16, 32, 64, 128]) {
    const snapshot = await f.networkHelpers.takeSnapshot();
    const selected = ids.slice(0, count);
    assert.deepEqual((await preview(selected))[0], [BigInt(count), 0n]);
    assert.deepEqual((await simulate(selected)).result, [BigInt(count), 0n]);
    const receipt = await f.publicClient.waitForTransactionReceipt({
      hash: await core.write.withdraw(args(selected), { account: owner }),
    });
    if (process.env.YLD_REPORT_GAS) console.log(`FIFO claim, ${count} tickets: ${receipt.gasUsed} gas`);
    assert.deepEqual((await simulate(selected)).result, zero);
    assert.deepEqual((await preview([]))[0], zero);
    await snapshot.restore();
  }
  await f.backing();
});

it("reserves settlement capacity at a shared token's admission cap", async () => {
  const f = await fixture();
  const { core, lens, market } = f;
  const owner = f.alice.account;
  const renter = f.renter.account;
  const cap = 10n ** 30n;
  const lower = 900;
  await f.seedRef();
  await f.provide(owner, lower, 400n, 0n, true);
  await core.write.rent([market, 0, 100n, rentLimits(1000), deadlines], { account: renter });
  await core.write.rent([market, 0, 100n, rentLimits(1000), deadlines], { account: renter });
  const fillHeadroom = async () => {
    const headroom = await lens.read.admissionHeadroomX36([f.token0.address]);
    assert.equal(headroom % U, 0n);
    if (headroom !== 0n) await f.provide(owner, 2000, headroom / U, 0n, true);
    assert.equal(await lens.read.admissionHeadroomX36([f.token0.address]), 0n);
  };
  await f.token0.write.mint([owner.address, cap]);
  await fillHeadroom();

  const third = await f.viem.deployContract("MockERC20", ["Shared", "S", 18]);
  await core.write.createMarket([f.token0.address, third.address]);
  const second = marketId(f.token0.address, third.address);
  const { tokens } = await core.read.marketState([second]);
  const dir = tokens[0].toLowerCase() === f.token0.address.toLowerCase() ? 0 : 1;
  await assert.rejects(
    core.simulate.provide(
      [
        second,
        0,
        [{ amount0: dir === 0 ? 1n : 0n, amount1: dir === 1 ? 1n : 0n, minOwnership: zero }],
        false,
        deadlines,
      ],
      { account: owner.address },
    ),
    /LimitExceeded/,
  );

  await core.write.repay([1n, 100n, 100n, deadlines], { account: renter });
  await fillHeadroom();
  await f.networkHelpers.time.increaseTo((await core.read.orderState([2n])).end);
  await core.write.sync([market, lower]);
  await fillHeadroom();
  const ref = { domain: 1, generation: 1n };
  await core.write.exit([market, lower, ref, deadlines, zero, deadlines], { account: owner });
  await fillHeadroom();
  await core.write.withdraw([market, lower, owner.address, [], [ref], owner.address, 3, [300n, 1n]], {
    account: owner,
  });
  await fillHeadroom();
  await core.write.collect([market, lower, [], [ref], true, false, owner.address, 3, [1n, 0n]], { account: owner });
  assert.equal((await core.read.orderState([2n])).live, false);
  assert.equal(await core.read.tokenWorkingX36([f.token0.address]), 0n);
  assert.ok((await lens.read.admissionHeadroomX36([f.token0.address])) >= U);
  await f.backing();
});
