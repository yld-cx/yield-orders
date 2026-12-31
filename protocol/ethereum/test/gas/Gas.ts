import assert from "node:assert/strict";
import { encodeFunctionData, parseEventLogs, type Hash } from "viem";
import { describe, it } from "node:test";
import { rangeRef, deadlines, exactOutput, fixture, rentLimits, SHARE, U } from "../fixture.js";

describe("Settlement gas paths", () => {
  it("measures repeated Provide and Exit with zero, one and two tickets", async () => {
    const f = await fixture();
    const alice = f.alice.account;
    const renter = f.renter.account;
    const measure = async (label: string, hash: Promise<Hash>) => {
      const { gasUsed } = await f.publicClient.waitForTransactionReceipt({ hash: await hash });
      if (process.env.YLD_REPORT_GAS) console.log(`${label}: ${gasUsed} gas`);
    };
    for (const width of [1, 4]) {
      const args = [
        f.market,
        2500 + width * 1000,
        Array.from({ length: width }, () => ({
          amount0: 1000n,
          amount1: 0n,
          minOwnership: [1n, 0n] as const,
        })),
        false,
        deadlines,
      ] as const;
      const provide = () => f.core.write.provide(args, { account: alice });
      await measure(`First Provide, ${width} cell(s)`, provide());
      await measure(`Repeated Provide, ${width} cell(s)`, provide());
    }

    await f.provide(f.owner.account, -100, 1n);
    await f.core.write.swap([f.market, 0, 1n, exactOutput(), deadlines], { account: renter });
    await f.provide(alice, 900, 1000n, 1000n);
    await f.provide(alice, 1000, 1000n, 1000n);
    await measure(
      "Rent one fresh leg",
      f.core.write.rent([f.market, 0, 1000n, rentLimits(1000), deadlines], { account: renter }),
    );
    await f.core.write.rent([f.market, 0, 1000n, rentLimits(1100), deadlines], { account: renter });
    await f.provide(f.owner.account, 1900, 1n);
    await f.core.write.swap([f.market, 0, 1n, exactOutput(), deadlines], { account: renter });
    await f.core.write.rent([f.market, 1, 1000n, rentLimits(900), deadlines], { account: renter });
    for (const [lower, count] of [
      [3500, 0],
      [1000, 1],
      [900, 2],
    ]) {
      const {
        account: { shares },
      } = await f.core.read.providerState([f.market, lower, alice.address, rangeRef]);
      const args = [f.market, lower, rangeRef, shares, [0n, 0n], deadlines] as const;
      const { result } = await f.core.simulate.exit(args, { account: alice.address });
      assert.equal(result.filter((id) => id !== 0n).length, count);
      await measure(`Exit with ${count} ticket(s)`, f.core.write.exit(args, { account: alice }));
    }
    await f.backing();
  });

  it("measures Ranges through 64 cells, four fresh Rent legs and deadline sync", async () => {
    const f = await fixture();
    await f.seedRef();
    for (const width of [1, 4, 8, 16, 64]) {
      const tx = await f.core.write.provide(
        [
          f.market,
          900 + width * 2000,
          Array.from({ length: width }, () => ({
            amount0: 100_000n,
            amount1: 0n,
            minOwnership: [1n, 0n],
          })),
          false,
          deadlines,
        ],
        { account: f.alice.account },
      );
      const { gasUsed } = await f.publicClient.waitForTransactionReceipt({ hash: tx });
      if (process.env.YLD_REPORT_GAS) console.log(`Provide ${width} cell(s): ${gasUsed} gas`);
      assert.ok(gasUsed < 16_000_000n);
    }
    const tx = await f.core.write.rent([f.market, 0, 350_000n, rentLimits(17_700), deadlines], {
      account: f.renter.account,
    });
    const { gasUsed } = await f.publicClient.waitForTransactionReceipt({ hash: tx });
    if (process.env.YLD_REPORT_GAS) console.log(`Rent four cells: ${gasUsed} gas`);
    assert.ok(gasUsed < 5_000_000n);
    const order = await f.core.read.orderState([1n]);
    assert.equal(order.legCount, 4n);
    await f.networkHelpers.time.increaseTo(order.end);
    const sync = await f.core.write.sync([f.market, 17_600]);
    const receipt = await f.publicClient.waitForTransactionReceipt({ hash: sync });
    if (process.env.YLD_REPORT_GAS) console.log(`Single-cell maturity sync: ${receipt.gasUsed} gas`);
    await f.backing();
  });
  it("measures the reachable twelve-candidate path with nine saturated levels", async () => {
    const f = await fixture();
    await f.seedRef();
    await f.core.write.provide(
      [
        f.market,
        0,
        Array.from({ length: 12 }, () => ({
          amount0: 10_000n,
          amount1: 0n,
          minOwnership: [1n, 0n],
        })),
        false,
        deadlines,
      ],
      { account: f.alice.account },
    );
    for (let tick = 900; tick >= 100; tick -= 100) {
      await f.core.write.rent(
        [f.market, 0, BigInt(tick * 10), rentLimits(tick, { price: { minTick: tick, maxTick: tick } }), deadlines],
        { account: f.renter.account },
      );
    }
    const limits = rentLimits(1200, { partialFill: true, minAsset: 30_000n });
    await assert.rejects(
      f.core.write.rent([f.market, 0, 39_000n, { ...limits, partialFill: false }, deadlines], {
        account: f.renter.account,
      }),
    );
    const tx = await f.core.write.rent([f.market, 0, 39_000n, limits, deadlines], { account: f.renter.account });
    const receipt = await f.publicClient.waitForTransactionReceipt({ hash: tx });
    const [traversal] = parseEventLogs({ abi: f.core.abi, eventName: "RentTraversal", logs: receipt.logs });
    assert.equal(traversal.args.inspected, 12n);
    assert.equal(traversal.args.fills, 3n);
    if (process.env.YLD_REPORT_GAS) console.log(`Rent, 12 inspected / 9 skipped / 3 fills: ${receipt.gasUsed} gas`);
    await f.backing();
  });
  it("measures multi-cell Swap, partial and full Repay, Renew, Exit and selected claims", async () => {
    const f = await fixture();
    const measure = async (label: string, hash: Promise<Hash>) => {
      const receipt = await f.publicClient.waitForTransactionReceipt({ hash: await hash });
      if (process.env.YLD_REPORT_GAS) console.log(`${label}: ${receipt.gasUsed} gas`);
      return receipt;
    };
    for (let i = 0; i < 8; ++i) await f.provide(f.alice.account, i * 100 - 100, 10_000n);
    const swap = await measure(
      "Eight-fill exact-output Swap",
      f.core.write.swap([f.market, 0, 79_920n, exactOutput(), deadlines], { account: f.renter.account }),
    );
    const [swapped] = parseEventLogs({ abi: f.core.abi, eventName: "Swapped", logs: swap.logs });
    assert.equal(swapped.args.refTick, 700);
    await f.provide(f.alice.account, 1600, 10_000n);
    await f.core.write.rent([f.market, 0, 10_000n, rentLimits(1700), deadlines], { account: f.renter.account });
    await measure("Partial Repay", f.core.write.repay([1n, 4000n, 1000n, deadlines], { account: f.renter.account }));
    await f.provide(f.bob.account, 1700, 10_000n);
    await measure(
      "Renew into a different cell",
      f.core.write.renew([1n, 6000n, rentLimits(1800), 200n, 1000n, deadlines], { account: f.renter.account }),
    );
    await measure("Full Repay", f.core.write.repay([2n, 6000n, 1000n, deadlines], { account: f.renter.account }));

    await f.provide(f.alice.account, 1100, 10_000n, 10_000n);
    const [alice, bob] = [f.alice.account, f.bob.account];
    await f.provide(bob, 1200, 5000n, 5000n);
    const shares = (await f.core.read.providerState([f.market, 1100, alice.address, rangeRef])).account.shares;
    await measure(
      "Exit",
      f.core.write.exit([f.market, 1100, rangeRef, shares, [0n, 0n], deadlines], { account: alice }),
    );
    await measure(
      "Selected-token Withdraw",
      f.core.write.withdraw([f.market, 1100, alice.address, [], [], alice.address, 1, [1n, 0n]], { account: alice }),
    );
    await measure(
      "Both-token Collect",
      f.core.write.collect([f.market, 1200, [], [rangeRef], true, false, bob.address, 3, [0n, 0n]], { account: bob }),
    );
    const state = await f.core.read.providerState([f.market, 1200, bob.address, rangeRef]);
    await f.core.write.exit([f.market, 1200, rangeRef, state.account.shares, [0n, 0n], deadlines], { account: bob });
    await measure(
      "Both-token Withdraw",
      f.core.write.withdraw([f.market, 1200, bob.address, [], [], bob.address, 3, [1n, 1n]], { account: bob }),
    );
    await f.backing();
  });

  it("measures a direct FIFO claim that appends maturity to 1,024 funding records", async () => {
    const f = await fixture();
    await f.seedRef();
    await f.provide(f.alice.account, 900, 800n);
    await f.provide(f.bob.account, 900, 2700n);
    await f.core.write.rent([f.market, 0, 3500n, rentLimits(1000), deadlines], { account: f.renter.account });
    const order = await f.core.read.orderState([1n]);
    await f.core.write.exit([f.market, 900, rangeRef, 800n * SHARE, [0n, 0n], deadlines], { account: f.alice.account });
    await f.core.write.exit([f.market, 900, rangeRef, 2700n * SHARE, [0n, 0n], deadlines], { account: f.bob.account });
    const repay = encodeFunctionData({ abi: f.core.abi, functionName: "repay", args: [1n, 1n, 10n, deadlines] });
    let measured = 0n;
    for (let i = 0; i < 64; ++i) {
      const tx = await f.core.write.multicall([Array.from({ length: 16 }, () => repay)], { account: f.renter.account });
      const receipt = await f.publicClient.waitForTransactionReceipt({ hash: tx });
      if (receipt.gasUsed > measured) measured = receipt.gasUsed;
    }
    assert.equal(await f.core.read.fundingCount([f.market, 900, 0]), 1024n);
    await f.networkHelpers.time.increaseTo(order.end);
    const tx = await f.core.write.withdraw(
      [f.market, 900, f.bob.account.address, [2n], [], f.bob.account.address, 3, [224n, 1n]],
      { account: f.bob.account },
    );
    const receipt = await f.publicClient.waitForTransactionReceipt({ hash: tx });
    assert.equal(await f.core.read.fundingCount([f.market, 900, 0]), 1025n);
    assert.equal((await f.lens.read.materializedExit([2n])).quotePrincipalX36, 0n);
    if (process.env.YLD_REPORT_GAS) {
      console.log(`Multicall of sixteen one-unit Repays: ${measured} gas (maximum observed)`);
      console.log(`Withdraw with due maturity and 1,024 prior funding records: ${receipt.gasUsed} gas`);
    }
    await f.backing();
  });
  it("measures exact-integer Yield fallback against the fixed-point fast path", async () => {
    const f = await fixture();
    const grid = await f.viem.deployContract("GridHarness");
    const measure = (principal: bigint) =>
      f.publicClient.estimateGas({
        to: grid.address,
        data: encodeFunctionData({
          abi: grid.abi,
          functionName: "fullYield",
          args: [0n, principal * U, 48_000n, 1000n],
        }),
        account: f.renter.account,
      });
    const exact = await measure(144_000n);
    const ordinary = await measure(144_001n);
    assert.ok(exact > ordinary);
    if (process.env.YLD_REPORT_GAS) {
      console.log(`Full-term Yield fast path: ${ordinary} gas (isolated estimate)`);
      console.log(`Full-term Yield exact-integer fallback: ${exact} gas (isolated estimate)`);
    }
  });
});
