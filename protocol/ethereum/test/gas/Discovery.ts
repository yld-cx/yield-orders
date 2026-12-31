import assert from "node:assert/strict";
import { it } from "node:test";
import { encodeFunctionData, parseEventLogs, zeroHash } from "viem";
import { rangeRef, deadlines, exactOutput, fixture, marketId, rentLimits, SHARE, U } from "../fixture.js";

it("enumerates only successful owner-cell mints in stable, bounded pages", async () => {
  const f = await fixture();
  const alice = f.alice.account;
  const bob = f.bob.account;
  const token = await f.viem.deployContract("MockERC20", ["C", "C", 18]);
  const other = marketId(f.token0.address, token.address);
  await f.core.write.createMarket([f.token0.address, token.address]);
  const deposits = [
    { amount0: 2n, amount1: 0n, minOwnership: [1n, 0n] },
    { amount0: 2n, amount1: 2n, minOwnership: [1n, 1n] },
  ] as const;
  const refs = (offset: bigint, limit: bigint) => f.core.read.getProvidePositions([alice.address, offset, limit]);
  assert.deepEqual(await refs(0n, deadlines), []);
  await f.core.write.provide([f.market, 0, deposits, false, deadlines], { account: alice });
  await f.provide(alice, 0, 3n);
  await f.provide(bob, 0, 100n);
  const sameToken = f.token0.address.toLowerCase() < token.address.toLowerCase() ? 0 : 1;
  await f.core.write.provide(
    [
      other,
      0,
      [
        {
          amount0: sameToken === 0 ? 2n : 0n,
          amount1: sameToken === 1 ? 2n : 0n,
          minOwnership: [0n, 0n],
        },
      ],
      false,
      deadlines,
    ],
    { account: alice },
  );
  const shares = (await f.core.read.providerState([f.market, 0, alice.address, rangeRef])).account.shares;
  await f.core.write.exit([f.market, 0, rangeRef, shares, [0n, 0n], deadlines], { account: alice });
  assert.equal((await f.core.read.providerState([f.market, 0, alice.address, rangeRef])).account.shares, 0n);
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 0, 0n, deadlines]), []);
  await f.provide(alice, 0, 2n);
  await f.token0.write.approve([f.core.address, 0n], { account: alice });
  await assert.rejects(f.provide(alice, 200, 1n));
  await assert.rejects(
    f.core.write.provide(
      [f.market, 300, [{ amount0: 1n, amount1: 0n, minOwnership: [2n * SHARE, 0n] }], false, deadlines],
      {
        account: alice,
      },
    ),
  );
  assert.deepEqual(await refs(0n, 2n), [
    { market: f.market, lower: 0, ownership: rangeRef },
    { market: f.market, lower: 100, ownership: rangeRef },
  ]);
  assert.deepEqual(await refs(2n, deadlines), [{ market: other, lower: 0, ownership: rangeRef }]);
  for (const [offset, limit] of [
    [0n, 0n],
    [3n, deadlines],
    [deadlines, deadlines],
  ])
    assert.deepEqual(await refs(offset, limit), []);
  assert.deepEqual(await f.core.read.getProvidePositions([bob.address, 0n, deadlines]), [
    { market: f.market, lower: 0, ownership: rangeRef },
  ]);
  await assert.rejects(f.core.read.getExitTickets([alice.address, f.market, 1, 0n, 0n]));
  await assert.rejects(f.core.read.getExitTickets([alice.address, zeroHash, 0, 0n, deadlines]), /InvalidInput/);
  await assert.rejects(f.core.read.getExitTickets([alice.address, zeroHash, 0, deadlines, 0n]), /InvalidInput/);
  await f.backing();
});

it("recovers rental and claim rights through fixed-block Core and Lens reads", async () => {
  const f = await fixture();
  const alice = f.alice.account;
  const renter = f.renter.account;
  const ids = () => f.core.read.getRentPositions([renter.address, 0n, deadlines]);
  await f.seedRef();
  const state = await f.core.read.marketState([marketId(f.token1.address, f.token0.address)]);
  assert.deepEqual(
    state.tokens.map((address) => address.toLowerCase()),
    [f.token0.address, f.token1.address],
  );
  await f.provide(alice, 900, 12_000n);
  await f.provide(alice, 1000, 12_000n);
  const rent = rentLimits(1100);
  await assert.rejects(f.core.write.rent([f.market, 0, 25_000n, rent, deadlines], { account: renter }));
  await f.token1.write.approve([f.core.address, 0n], { account: renter });
  await assert.rejects(f.core.write.rent([f.market, 0, 20_000n, rent, deadlines], { account: renter }));
  assert.deepEqual(await ids(), []);
  await f.token1.write.approve([f.core.address, deadlines], { account: renter });
  await f.core.write.rent([f.market, 0, 20_000n, rent, deadlines], { account: renter });
  const header = await f.core.read.orderState([1n]);
  assert.equal(header.legCount, 2n);

  const estimateRepayment = async (amount: bigint) => {
    const { number: blockNumber, timestamp } = await f.publicClient.getBlock({ blockTag: "latest" });
    const [id] = await f.core.read.getRentPositions([renter.address, 0n, 1n], { blockNumber });
    const order = await f.core.read.orderState([id], { blockNumber });
    let remaining = amount;
    let quote = 0n;
    let yieldAmount = 0n;
    const elapsed = timestamp === order.start ? 1n : timestamp - order.start;
    for (let cursor = BigInt(order.cursor); remaining > 0n; ++cursor) {
      const [leg] = await f.core.read.orderLegs([id, cursor, 1n], { blockNumber });
      const asset = remaining < leg.asset ? remaining : leg.asset;
      quote += (leg.quote * asset) / leg.asset;
      const denominator = leg.initialAsset * (order.end - order.start);
      const exposure = leg.exposure + asset * elapsed;
      yieldAmount += (leg.fullYield * exposure + denominator - 1n) / denominator - leg.charged;
      remaining -= asset;
    }
    const { result } = await f.core.simulate.repay([id, amount, deadlines, deadlines], {
      account: renter.address,
      blockNumber,
    });
    assert.deepEqual(result, { asset: amount, quote, yieldAmount });
  };
  await estimateRepayment(13_000n);
  await f.networkHelpers.time.increase(123456);
  await f.core.write.repay([1n, 5000n, deadlines, deadlines], { account: renter });
  assert.deepEqual(await ids(), [1n]);
  await estimateRepayment(8000n);

  const renewal = rentLimits(1100, { price: { minTick: 1100, maxTick: 1100 } });
  await assert.rejects(
    f.core.simulate.renew([1n, 3000n, { ...renewal, maxYield: 0n }, 0n, 0n, deadlines], { account: renter.address }),
  );
  const before = await f.core.read.orderState([1n]);
  await f.token0.write.approve([f.core.address, 0n], { account: renter });
  await assert.rejects(f.core.write.renew([1n, 3000n, renewal, 1n, deadlines, deadlines], { account: renter }));
  assert.deepEqual(await f.core.read.orderState([1n]), before);
  assert.deepEqual(await ids(), [1n]);
  await f.token0.write.approve([f.core.address, deadlines], { account: renter });
  const partial = await f.core.simulate.renew([1n, 3000n, renewal, 1n, deadlines, deadlines], {
    account: renter.address,
  });
  await f.renter.writeContract(partial.request);
  assert.deepEqual(await ids(), [1n, 2n]);
  const pinned = (await f.publicClient.getBlock({ blockTag: "latest" })).number;
  await f.networkHelpers.time.increase(1);
  const renewed = await f.core.simulate.renew([2n, 3000n, renewal, 1n, deadlines, deadlines], {
    account: renter.address,
  });
  await f.renter.writeContract(renewed.request);
  assert.deepEqual(await ids(), [1n, 2n, 3n]);
  assert.equal((await f.core.read.orderState([2n])).live, false);
  assert.equal((await f.core.read.orderState([2n], { blockNumber: pinned })).live, true);
  assert.deepEqual(await f.core.read.getRentPositions([renter.address, 2n, 1n], { blockNumber: pinned }), []);
  assert.deepEqual(await f.core.read.getRentPositions([renter.address, 1n, 1n]), [2n]);
  assert.deepEqual(await f.core.read.getRentPositions([renter.address, deadlines, deadlines]), []);
  assert.deepEqual(await f.core.read.getRentPositions([alice.address, 0n, deadlines]), []);

  const {
    account: { shares },
  } = await f.core.read.providerState([f.market, 1000, alice.address, rangeRef]);
  for (const burn of [shares / 2n, shares - shares / 2n])
    await f.core.write.exit([f.market, 1000, rangeRef, burn, [0n, 0n], deadlines], { account: alice });
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 1000, 0n, deadlines]), [1n, 2n]);
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 900, 0n, deadlines]), []);
  assert.deepEqual(await f.core.read.getExitTickets([renter.address, f.market, 1000, 0n, deadlines]), []);
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 1000, deadlines, deadlines]), []);
  const maxDeadline = (await f.core.read.ticketState([2n])).deadline;
  await f.networkHelpers.time.increaseTo(header.end);
  await assert.rejects(f.core.simulate.repay([1n, 1n, deadlines, deadlines], { account: renter.address }));
  assert.equal((await f.core.read.orderState([1n])).redeemableQuote, 0n);
  assert.ok((await f.core.read.orderState([1n])).remainingQuote > 0n);
  const initial = await f.lens.read.provider([f.market, 1000, alice.address, rangeRef]);
  assert.equal(initial.account.shares, 0n);
  assert.equal(initial.cellHasDueMaturities, true);

  await f.networkHelpers.time.increaseTo(maxDeadline);
  const { number: blockNumber } = await f.publicClient.getBlock({ blockTag: "latest" });
  const [ref] = await f.core.read.getProvidePositions([alice.address, 1n, 1n], { blockNumber });
  const [ticketId] = await f.core.read.getExitTickets([alice.address, ref.market, ref.lower, 0n, 1n], { blockNumber });
  const estimate = await f.lens.read.materializedExit([ticketId], { blockNumber });
  const args = [ref.market, ref.lower, alice.address, [ticketId], [], alice.address, 2, [0n, 0n]] as const;
  const withdraw = await f.core.simulate.withdraw(args, { account: alice.address, blockNumber });
  assert.ok(withdraw.result[1] > estimate.quotePrincipalX36 / U);
  await f.alice.writeContract(withdraw.request);
  const processed = await f.lens.read.materializedExit([ticketId]);
  assert.deepEqual(processed.ticket.processed, processed.ticket.end);
  assert.equal(processed.quotePrincipalX36, 0n);
  assert.equal(processed.cellHasDueMaturities, false);
  assert.ok((await f.lens.read.materializedExit([2n])).quotePrincipalX36 > 0n);
  assert.deepEqual(await ids(), [1n, 2n, 3n]);
  await f.backing();
});

it("uses separate floors for Available and Working, including selected burn shares", async () => {
  const f = await fixture();
  await f.seedRef();
  const alice = f.alice.account;
  await f.provide(alice, 0, 4n);
  // Ten-percent capacity at the first positive tick must cover at least one unit.
  await f.provide(f.bob.account, 0, 7n);
  await f.core.write.rent([f.market, 0, 1n, rentLimits(100), deadlines], { account: f.renter.account });
  const account = await f.lens.read.provider([f.market, 0, alice.address, rangeRef]);
  const cell = await f.core.read.cellState([f.market, 0]);
  const { shares } = account.account;
  const [available, working] = await f.lens.read.previewExitPrincipal([f.market, 0, alice.address, rangeRef, shares]);
  assert.equal(available[0], (cell.available[0] * shares) / cell.rangeShares);
  assert.equal(working[0], ((cell.working[0] - cell.pending[0]) * shares) / cell.rangeShares);
  assert.equal(account.principalX36[0], available[0] + working[0]);
  assert.equal(((cell.available[0] + cell.working[0]) * shares) / cell.rangeShares - account.principalX36[0], 1n);
  const selected = shares / 2n;
  const [selectedAvailable, selectedWorking] = await f.lens.read.previewExitPrincipal([
    f.market,
    0,
    alice.address,
    rangeRef,
    selected,
  ]);
  const { result: tickets } = await f.publicClient.simulateContract({
    address: f.core.address,
    abi: f.core.abi,
    functionName: "exit",
    args: [f.market, 0, rangeRef, selected, selectedAvailable, deadlines],
    account: alice,
  });
  const hash = await f.core.write.exit([f.market, 0, rangeRef, selected, selectedAvailable, deadlines], {
    account: alice,
  });
  const receipt = await f.publicClient.waitForTransactionReceipt({ hash });
  const [event] = parseEventLogs({ abi: f.core.abi, eventName: "ExitRequested", logs: receipt.logs });
  assert.equal(event.args.ticket, tickets[0]);
  assert.equal(event.args.pendingX36, selectedWorking[0]);
  assert.equal((await f.core.read.creditState([f.market, 0, alice.address])).principal[0], selectedAvailable[0]);
  const empty = await f.lens.read.provider([f.market, 0, f.stranger.account.address, rangeRef]);
  assert.deepEqual(empty.principalX36, [0n, 0n]);

  await f.core.write.exit([f.market, 0, rangeRef, shares - selected, [0n, 0n], deadlines], { account: alice });
  const claim = [f.market, 0, alice.address, [], [], alice.address, 1, [0n, 0n]] as const;
  await f.core.write.withdraw(claim, { account: alice });
  const fractional = await f.core.read.creditState([f.market, 0, alice.address]);
  assert.equal((await f.core.read.providerState([f.market, 0, alice.address, rangeRef])).account.shares, 0n);
  assert.ok(fractional.principal[0] > 0n && fractional.principal[0] < U);
  assert.deepEqual((await f.core.simulate.withdraw(claim, { account: alice.address })).result, [0n, 0n]);
  assert.deepEqual(await f.core.read.getProvidePositions([alice.address, 0n, 1n]), [
    { market: f.market, lower: 0, ownership: rangeRef },
  ]);
  await f.backing();
});

it("associates both FIFO directions with one owner-cell and preserves crystallized credits", async () => {
  const f = await fixture();
  const alice = f.alice.account;
  const renter = f.renter.account;
  await f.provide(f.owner.account, -100, 1n);
  await f.core.write.swap([f.market, 0, 1n, exactOutput(), deadlines], { account: renter });
  await f.provide(alice, 900, 1000n, 1000n);
  await f.core.write.rent([f.market, 0, 1000n, rentLimits(1000), deadlines], { account: renter });
  await f.provide(f.owner.account, 1900, 1n);
  await f.core.write.swap([f.market, 0, 1n, exactOutput(), deadlines], { account: renter });
  await f.core.write.rent([f.market, 1, 1000n, rentLimits(900), deadlines], { account: renter });

  const position = await f.lens.read.provider([f.market, 900, alice.address, rangeRef]);
  const cell = await f.core.read.cellState([f.market, 900]);
  assert.equal(position.account.shares, cell.rangeShares);
  assert.deepEqual(position.availablePrincipalX36, cell.available);
  assert.deepEqual(position.workingPrincipalX36, cell.working);
  await f.core.write.exit([f.market, 900, rangeRef, cell.rangeShares, [0n, 0n], deadlines], { account: alice });
  assert.deepEqual(await f.core.read.getProvidePositions([alice.address, 0n, deadlines]), [
    { market: f.market, lower: 900, ownership: rangeRef },
  ]);
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 900, 0n, deadlines]), [1n, 2n]);
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 900, 1n, 1n]), [2n]);
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 900, 2n, 1n]), []);
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 900, 0n, 0n]), []);
  assert.equal((await f.core.read.ticketState([1n])).direction, 0);
  assert.equal((await f.core.read.ticketState([2n])).direction, 1);

  await f.core.write.repay([1n, 500n, deadlines, deadlines], { account: renter });
  const partial = await f.lens.read.materializedExit([1n]);
  assert.equal(partial.assetPrincipalX36, 500n * U);
  assert.notDeepEqual(partial.fundedThrough, partial.ticket.end);
  await f.core.write.withdraw([f.market, 900, alice.address, [1n], [], alice.address, 2, [0n, 0n]], { account: alice });
  const processed = await f.lens.read.materializedExit([1n]);
  assert.deepEqual(processed.ticket.processed, partial.fundedThrough);
  assert.equal(processed.assetPrincipalX36, 0n);
  assert.equal((await f.core.read.creditState([f.market, 900, alice.address])).principal[0], 500n * U);

  const emptyTicketClaim = [f.market, 900, alice.address, [], [], alice.address, 1, [500n, 0n]] as const;
  assert.deepEqual((await f.core.simulate.withdraw(emptyTicketClaim, { account: alice.address })).result, [500n, 0n]);
  await f.core.write.withdraw(emptyTicketClaim, { account: alice });
  assert.equal((await f.core.read.creditState([f.market, 900, alice.address])).principal[0], 0n);
  assert.deepEqual(await f.core.read.getExitTickets([alice.address, f.market, 900, 0n, deadlines]), [1n, 2n]);
  await f.backing();
});

it("reports admission failure for hypothetical Quote above the X36 multiplication range in both directions", async () => {
  const f = await fixture();
  await f.seedRef();
  for (const direction of [0, 1] as const) {
    const lower = direction === 0 ? 690700 : -690800;
    const target = direction === 0 ? 690800 : -690800;
    const depth = 10n ** 27n;
    await f.provide(f.alice.account, lower, direction === 0 ? depth : 0n, direction === 1 ? depth : 0n);
    const preview = await f.lens.read.previewMaterializedRent([f.market, direction, depth, rentLimits(target)]);
    assert.equal(preview.result.asset, depth);
    assert.ok(preview.result.quote > deadlines / U);
    assert.equal(preview.admission, 2);
    assert.equal(preview.meetsLimits, false);
  }
});

it("admits Rent at exact headroom and fails one raw Quote unit over independently of user limits", async () => {
  const f = await fixture();
  await f.seedRef();
  await f.provide(f.alice.account, 900, 10_000n);
  const limits = rentLimits(1000);
  const quote = (await f.lens.read.previewMaterializedRent([f.market, 0, 1000n, limits])).result.quote;
  const headroom = await f.lens.read.admissionHeadroomX36([f.token1.address]);
  const deposit = headroom / U - quote;
  await f.token1.write.mint([f.bob.account.address, deposit]);
  await f.provide(f.bob.account, -2000, 0n, deposit);
  const atCap = await f.lens.read.previewMaterializedRent([f.market, 0, 1000n, limits]);
  assert.equal(atCap.admission, 1);
  assert.equal(atCap.meetsLimits, true);
  const account = f.renter.account;
  const { result } = await f.core.simulate.rent([f.market, 0, 1000n, limits, deadlines], { account: account.address });
  assert.deepEqual(result[1], atCap.result);
  await f.provide(f.bob.account, -2000, 0n, 1n);
  const over = await f.lens.read.previewMaterializedRent([f.market, 0, 1000n, limits]);
  assert.equal(over.admission, 2);
  assert.equal(over.meetsLimits, true);
  await assert.rejects(
    f.core.simulate.rent([f.market, 0, 1000n, limits, deadlines], { account: account.address }),
    /LimitExceeded/,
  );
});

it("reads bounded Provide slices at either end of a long owner history", async () => {
  const f = await fixture();
  const account = f.alice.account;
  const allocations = Array.from({ length: 64 }, () => ({
    amount0: 2n,
    amount1: 0n,
    minOwnership: [1n, 0n] as const,
  }));
  for (let lower = 0; lower < 25_600; lower += 6400)
    await f.core.write.provide([f.market, lower, allocations, false, deadlines], { account });
  const estimate = (offset: bigint) =>
    f.publicClient.estimateGas({
      to: f.core.address,
      data: encodeFunctionData({
        abi: f.core.abi,
        functionName: "getProvidePositions",
        args: [account.address, offset, 8n],
      }),
      account,
    });
  const first = await estimate(0n);
  const last = await estimate(248n);
  assert.ok(last <= first + 100n);
  const refs = await f.core.read.getProvidePositions([account.address, 248n, 8n]);
  assert.deepEqual(
    refs.map((ref) => ref.lower),
    Array.from({ length: 8 }, (_, i) => (248 + i) * 100),
  );
  assert.deepEqual(await f.core.read.getProvidePositions([account.address, 256n, 8n]), []);
  if (process.env.YLD_REPORT_GAS)
    console.log(`Read 8 of 256 Provide refs: ${first} gas at offset 0, ${last} at offset 248`);
});

it("rolls back callback discovery when Flash repayment fails and preserves it on successful composition", async () => {
  const f = await fixture();
  await f.seedRef();
  const loan = await f.viem.deployContract("FlashHarness", [f.core.address]);
  const amount = 100_000n;
  const deposit = 500n;
  await f.token0.write.mint([loan.address, amount / 10_000n + deposit]);
  const action = encodeFunctionData({
    abi: f.core.abi,
    functionName: "provide",
    args: [f.market, 200, [{ amount0: deposit, amount1: 0n, minOwnership: [1n, 0n] }], false, deadlines],
  });
  // An exact Flash allowance can be used by Provide, leaving insufficient allowance for repayment.
  await assert.rejects(loan.write.borrow([f.token0.address, amount, true, [action]]));
  assert.deepEqual(await f.core.read.getProvidePositions([loan.address, 0n, deadlines]), []);
  assert.equal((await f.core.read.cellState([f.market, 200])).rangeShares, 0n);
  await loan.write.approveCore([f.token0.address, deadlines]);
  await loan.write.borrow([f.token0.address, amount, false, [action]]);
  assert.equal(await loan.read.sawLoan(), true);
  assert.deepEqual(await f.core.read.getProvidePositions([loan.address, 0n, deadlines]), [
    { market: f.market, lower: 200, ownership: rangeRef },
  ]);
  await f.backing();
});
