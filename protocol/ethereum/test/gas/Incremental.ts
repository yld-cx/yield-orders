import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, parseEventLogs } from "viem";
import { rangeRef, bounds, deadlines, exactOutput, fixture, rentLimits, SHARE, TERM, U } from "../fixture.js";

describe("Incremental execution and settlement", () => {
  for (const dir of [0, 1] as const) {
    it(`walks a 64-cell book and returns exactly the executed fills in direction ${dir}`, async () => {
      const f = await fixture();
      const lower = -3200;
      const allocations = Array.from({ length: 64 }, () => ({
        amount0: dir === 0 ? 1n : 0n,
        amount1: dir === 1 ? 1n : 0n,
        minOwnership: [0n, 0n] as const,
      }));
      await f.core.write.provide([f.market, lower, allocations, false, deadlines], { account: f.alice.account });
      const ascending = dir === 0;
      const [first, hasMore, next] = await f.lens.read.book([
        f.market,
        dir,
        ascending ? bounds.minTick : bounds.maxTick - 100,
        ascending,
        17n,
      ]);
      assert.equal(first.length, 17);
      assert.equal(hasMore, true);
      const [last, more] = await f.lens.read.book([f.market, dir, next, ascending, 64n]);
      assert.equal(last.length, 47);
      assert.equal(more, false);
      const order = Array.from({ length: 64 }, (_, i) => lower + (ascending ? i : 63 - i) * 100);
      assert.deepEqual(
        [...first, ...last].map((cell) => cell.lower),
        order,
      );

      const args = [f.market, dir, 64n, exactOutput(), deadlines] as const;
      const preview = await f.lens.read.previewMaterializedSwap([f.market, dir, 64n, exactOutput()]);
      assert.equal(preview.meetsLimits, true);
      assert.equal(preview.admission, 1);
      const simulation = await f.publicClient.simulateContract({
        address: f.core.address,
        abi: f.core.abi,
        functionName: "swap",
        args,
        account: f.renter.account,
      });
      assert.deepEqual(simulation.result, preview.result);
      assert.deepEqual(
        preview.result.fills.map((fill) => bounds.minTick + 100 * fill.cell),
        order,
      );
      const hash = await f.renter.writeContract(simulation.request);
      const receipt = await f.publicClient.waitForTransactionReceipt({ hash });
      if (process.env.YLD_REPORT_GAS) console.log(`Swap 64 cells, direction ${dir}: ${receipt.gasUsed} gas`);
      const extreme = order[63] + (dir === 0 ? 100 : 0);
      assert.equal((await f.core.read.marketState([f.market])).refTick, extreme);

      // Trade against the converted side at the best materialized boundary.
      const reverse = (1 - dir) as 0 | 1;
      const reverseCell = order[63];
      await f.core.write.swap([f.market, reverse, 1n, exactOutput(), deadlines], { account: f.renter.account });
      assert.equal((await f.core.read.marketState([f.market])).refTick, reverseCell + (reverse === 0 ? 100 : 0));
      await f.backing();
    });

    it(`keeps an initialized zero REF on a fill against directional pressure ${dir}`, async () => {
      const f = await fixture();
      const account = f.renter.account;
      await f.provide(f.alice.account, -100, 1n);
      await f.core.write.swap([f.market, 0, 1n, exactOutput(), deadlines], { account });
      const lower = dir === 0 ? -200 : 100;
      await f.provide(f.alice.account, lower, dir === 0 ? 2n : 0n, dir === 1 ? 2n : 0n);
      const call = (amount: bigint) =>
        encodeFunctionData({
          abi: f.core.abi,
          functionName: "swap",
          args: [f.market, dir, amount, exactOutput(), deadlines],
        });
      const snapshot = await f.core.read.marketState([f.market]);
      await assert.rejects(f.core.write.multicall([[call(1n), call(9n)]], { account }));
      assert.deepEqual(await f.core.read.marketState([f.market]), snapshot);
      await f.core.write.multicall([[call(1n)]], { account });
      const state = await f.core.read.marketState([f.market]);
      assert.equal(state.refInitialized, true);
      assert.equal(state.refTick, 0);
    });
  }

  it("settles only the outstanding prefix and links a partial replacement with its own maturity", async () => {
    const f = await fixture();
    const account = f.renter.account;
    await f.seedRef();
    await f.core.write.provide(
      [
        f.market,
        900,
        Array.from({ length: 20 }, () => ({
          amount0: 1000n,
          amount1: 0n,
          minOwnership: [1n, 0n] as const,
        })),
        false,
        deadlines,
      ],
      { account: f.alice.account },
    );
    const limits = rentLimits(2900);
    const preview = await f.lens.read.previewMaterializedRent([f.market, 0, 20_000n, limits]);
    assert.equal(preview.inspected, 20n);
    assert.equal(preview.result.fills.length, 20);
    const opened = await f.core.write.rent([f.market, 0, 20_000n, limits, deadlines], { account });
    const openReceipt = await f.publicClient.waitForTransactionReceipt({ hash: opened });
    if (process.env.YLD_REPORT_GAS) console.log(`Rent 20 legs: ${openReceipt.gasUsed} gas`);

    const original = await f.core.read.orderState([1n]);
    const initial = await f.core.read.orderLegs([1n, 0n, 20n]);
    assert.equal(original.legCount, 20n);
    assert.equal(original.redeemableQuote, preview.result.quote);
    const repay = async (amount: bigint, label: string) => {
      const tx = await f.core.write.repay([1n, amount, 1000n, deadlines], { account });
      const receipt = await f.publicClient.waitForTransactionReceipt({ hash: tx });
      if (process.env.YLD_REPORT_GAS) console.log(`${label}: ${receipt.gasUsed} gas`);
    };
    await repay(1n, "One raw unit in a 20-leg order");
    assert.equal((await f.core.read.orderState([1n])).cursor, 0);
    await repay(999n, "First complete leg in a 20-leg order");
    await repay(16_000n, "16-leg repayment");
    await repay(1000n, "Complete leg after 17 closed legs");
    const before = await f.core.read.orderState([1n]);
    assert.equal(before.cursor, 18);
    assert.equal(before.remainingAsset, 2000n);
    assert.deepEqual(await f.core.read.orderLegs([1n, 18n, deadlines]), initial.slice(18));
    assert.deepEqual(await f.core.read.orderLegs([1n, deadlines, deadlines]), []);

    // Only the just-settled cursor cell can supply the replacement at this bound.
    const renewal = rentLimits(1100, { price: { minTick: 1100, maxTick: 1100 } });
    const hash = await f.core.write.renew([1n, 1000n, renewal, 0n, 1000n, deadlines], { account });
    const receipt = await f.publicClient.waitForTransactionReceipt({ hash });
    const [linked] = parseEventLogs({ abi: f.core.abi, logs: receipt.logs, eventName: "Renewed" });
    const old = await f.core.read.orderState([1n]);
    const replacement = await f.core.read.orderState([2n]);
    assert.deepEqual(linked.args, { oldId: 1n, newId: 2n, amount: 1000n, newEnd: replacement.end });
    assert.equal(old.end, original.end);
    assert.equal(old.start, original.start);
    assert.equal(old.cursor, 19);
    assert.ok(replacement.end > old.end);
    assert.equal(old.remainingQuote, initial[19].quote);
    assert.equal(replacement.remainingQuote, initial[18].quote);
    await f.networkHelpers.time.increaseTo(old.end);
    const historical = await f.core.read.orderState([1n]);
    assert.equal(historical.redeemableQuote, 0n);
    assert.equal(historical.remainingQuote, old.remainingQuote);
    assert.equal((await f.core.read.orderState([2n])).live, true);
    await f.backing();
  });
});

it("reports caller limits and admission independently at the same state", async () => {
  const f = await fixture();
  const cap = 10n ** 30n;
  await f.token1.write.mint([f.alice.account.address, cap]);
  await f.provide(f.alice.account, 0, 0n, cap);
  await f.provide(f.alice.account, -100, 1n);
  assert.equal(await f.lens.read.admissionHeadroomX36([f.token1.address]), 0n);
  const preview = await f.lens.read.previewMaterializedSwap([f.market, 0, 1n, exactOutput()]);
  assert.equal(preview.meetsLimits, true);
  assert.equal(preview.admission, 2);
  await assert.rejects(
    f.publicClient.simulateContract({
      address: f.core.address,
      abi: f.core.abi,
      functionName: "swap",
      args: [f.market, 0, 1n, exactOutput(), deadlines],
      account: f.renter.account,
    }),
    /LimitExceeded/,
  );
});

it("consumes intermediate fee plateaus and uses minimum gross for the final cell in either direction", async () => {
  for (const dir of [0, 1] as const) {
    for (const depth of [999n, 1000n, 1001n]) {
      const f = await fixture();
      const first = dir === 0 ? -100 : 0;
      const second = dir === 0 ? 0 : -100;
      const qty = (amount: bigint): readonly [bigint, bigint] =>
        dir === 0 ? ([amount, 0n] as const) : ([0n, amount] as const);
      await f.provide(f.alice.account, first, ...qty(depth));
      await f.provide(f.alice.account, second, ...qty(1000n));
      const firstNet = depth - depth / 1000n;
      const amount = firstNet + 999n;
      const limits = exactOutput(depth + 1010n);
      const preview = await f.lens.read.previewMaterializedSwap([f.market, dir, amount, limits]);
      const simulation = await f.publicClient.simulateContract({
        address: f.core.address,
        abi: f.core.abi,
        functionName: "swap",
        args: [f.market, dir, amount, limits, deadlines],
        account: f.renter.account,
      });
      assert.deepEqual(simulation.result, preview.result);
      assert.deepEqual(
        preview.result.fills.map(({ asset, quote }) => [asset, quote]),
        [
          [firstNet, depth],
          [999n, 1010n],
        ],
      );
      await assert.rejects(
        f.publicClient.simulateContract({
          address: f.core.address,
          abi: f.core.abi,
          functionName: "swap",
          args: [f.market, dir, amount, exactOutput(limits.maxQuote - 1n), deadlines],
          account: f.renter.account,
        }),
      );
    }
  }
});

it("claims more than 16 funded tickets from the same cell", async () => {
  const f = await fixture();
  const provider = f.alice.account;
  await f.seedRef();
  await f.provide(provider, 900, 17_000n);
  await f.core.write.rent([f.market, 0, 17_000n, rentLimits(1000), deadlines], { account: f.renter.account });
  const order = await f.core.read.orderState([1n]);
  const tickets = Array.from({ length: 17 }, (_, i) => BigInt(i + 1));
  for (const _ticket of tickets) {
    await f.core.write.exit([f.market, 900, rangeRef, 1000n * SHARE, [0n, 0n], deadlines], { account: provider });
  }
  await f.networkHelpers.time.increaseTo(order.end);
  const before = await f.token1.read.balanceOf([provider.address]);
  const args = [f.market, 900, provider.address, tickets, [], provider.address, 2, [0n, 1n]] as const;
  const simulation = await f.publicClient.simulateContract({
    address: f.core.address,
    abi: f.core.abi,
    functionName: "withdraw",
    args,
    account: provider,
  });
  const expectedQuote = order.remainingQuote - order.remainingQuote / 1000n;
  assert.deepEqual(simulation.result, [0n, expectedQuote]);
  await f.alice.writeContract(simulation.request);
  assert.equal(await f.token1.read.balanceOf([provider.address]), before + expectedQuote);
  await f.backing();
});

it("materializes opposite-side executable inventory at both ends of the grid", async () => {
  for (const dir of [0, 1] as const) {
    const f = await fixture();
    const account = f.renter.account;
    const edge = dir === 0 ? bounds.maxTick : bounds.minTick;
    const lower = dir === 0 ? edge - 100 : edge;
    const asset = dir === 0 ? f.token0 : f.token1;
    const quote = dir === 0 ? f.token1 : f.token0;
    await quote.write.mint([account.address, 10n ** 30n]);
    await f.seedRef();
    await f.provide(f.alice.account, lower, dir === 0 ? 1n : 0n, dir === 1 ? 1n : 0n);
    await f.core.write.rent([f.market, dir, 1n, rentLimits(edge), deadlines], { account });
    const order = await f.core.read.orderState([1n]);
    await f.networkHelpers.time.increaseTo(order.end);
    await f.core.write.sync([f.market, lower]);
    const reverse = dir === 0 ? 1 : 0;
    const reverseTick = dir === 0 ? lower : lower + 100;
    const price = { minTick: reverseTick, maxTick: reverseTick };
    const before = await quote.read.balanceOf([account.address]);
    const assetBefore = await asset.read.balanceOf([account.address]);
    await f.core.write.swap([f.market, reverse, 1n, { ...exactOutput(1n), price }, deadlines], { account });
    assert.equal(await quote.read.balanceOf([account.address]), before + 1n);
    assert.equal(await asset.read.balanceOf([account.address]), assetBefore - 1n);
    await f.backing();
  }
});

it("preserves gross Yield and exact Quote when splitting elapsed repayment at one timestamp", async () => {
  for (const dir of [0, 1] as const) {
    const f = await fixture();
    const account = f.renter.account;
    await f.seedRef();
    const target = dir === 0 ? 1200 : -1200;
    const assetToken = dir === 0 ? f.token0 : f.token1;
    const quoteToken = dir === 0 ? f.token1 : f.token0;
    const cells = dir === 0 ? [900, 1000, 1100] : [-1200, -1100, -1000];
    for (const lower of cells) {
      await f.provide(f.alice.account, lower, dir === 0 ? 1_000_000n : 0n, dir === 1 ? 1_000_000n : 0n);
    }
    await f.core.write.rent([f.market, dir, 3_000_000n, rentLimits(target), deadlines], { account });
    const order = await f.core.read.orderState([1n]);
    const elapsed = 300_000n;
    const at = order.start + elapsed;
    const legs = await f.core.read.orderLegs([1n, 0n, 3n]);
    const expectedGross = legs.reduce((sum, leg) => sum + (leg.fullYield * elapsed + TERM - 1n) / TERM, 0n);
    const quoteBefore = await quoteToken.read.balanceOf([account.address]);
    const liabilityBefore = await f.core.read.tokenLiabilityX36([assetToken.address]);
    const snapshot = await f.networkHelpers.takeSnapshot();
    const settle = async (parts: bigint[]) => {
      const calls = parts.map((amount) =>
        encodeFunctionData({ abi: f.core.abi, functionName: "repay", args: [1n, amount, 1_000_000n, deadlines] }),
      );
      await f.networkHelpers.time.setNextBlockTimestamp(at);
      const tx = await f.core.write.multicall([calls], { account });
      const { logs } = await f.publicClient.waitForTransactionReceipt({ hash: tx });
      const repayments = parseEventLogs({ abi: f.core.abi, eventName: "Repaid", logs });
      const gross = repayments.reduce((sum, { args }) => sum + args.yieldAmount, 0n);
      const fee = repayments.reduce((sum, { args }) => sum + args.yieldAmount / 100n, 0n);
      assert.equal(gross, expectedGross);
      assert.ok(gross > 100n);
      assert.equal(await quoteToken.read.balanceOf([account.address]), quoteBefore + order.remainingQuote);
      assert.equal(
        await f.core.read.tokenLiabilityX36([assetToken.address]),
        liabilityBefore + (order.remainingAsset + gross - fee) * U,
      );
      const settled = await f.core.read.orderState([1n]);
      assert.equal(settled.cursor, 3);
      assert.equal(settled.remainingQuote, 0n);
      assert.equal(settled.remainingAsset, 0n);
      await f.backing();
      return fee;
    };
    const whole = await settle([3_000_000n]);
    await snapshot.restore();
    const parts = [1n, 999_999n, 1_003_333n, 996_667n];
    const split = await settle(parts);
    assert.ok(whole >= split && whole - split <= BigInt(parts.length - 1));
  }
});
