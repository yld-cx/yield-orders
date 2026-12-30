import assert from "node:assert/strict";
import { it } from "node:test";
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, maxUint256, zeroAddress } from "viem";
import { deadlines, fixture, rentLimits } from "./fixture.js";

it("borrows locked Quote only through Flash and requires distinct exact repayment", async () => {
  const f = await fixture();
  await f.seedRef();
  await f.provide(f.alice.account, 900, 20_000n);
  await f.core.write.rent([f.market, 0, 20_000n, rentLimits(1000), deadlines], { account: f.renter.account });
  const locked = (await f.core.read.cellState([f.market, 900])).locked[0];
  const loan = await f.viem.deployContract("FlashHarness", [f.core.address]);
  const fee = locked / 10_000n;
  await f.token1.write.mint([loan.address, fee]);
  const before = await f.token1.read.balanceOf([f.core.address]);
  const sync = encodeFunctionData({ abi: f.core.abi, functionName: "sync", args: [f.market, 900] });
  await assert.rejects(loan.write.borrow([f.token1.address, locked, false, [sync]]));
  assert.equal(await loan.read.sawLoan(), false);
  assert.equal(await f.token1.read.balanceOf([f.core.address]), before);
  await loan.write.borrow([f.token1.address, locked, true, [sync]]);
  assert.equal(await loan.read.sawLoan(), true);
  assert.equal(await f.token1.read.balanceOf([f.core.address]), before + fee);
  assert.equal((await f.core.read.cellState([f.market, 900])).locked[0], locked);
  assert.equal((await f.core.read.flashContext()).initiator.toLowerCase(), zeroAddress);
  await f.backing();
});

it("preserves the caller's allowance across fund and Multicall", async () => {
  const f = await fixture();
  const amount = 25n;
  const from = f.alice.account.address;
  const recipient = f.bob.account.address;
  const calldata = encodeFunctionData({
    abi: f.core.abi,
    functionName: "fund",
    args: [f.token0.address, recipient, amount],
  });
  const before = await f.token0.read.balanceOf([from]);
  await f.token0.write.approve([f.core.address, 0n], { account: f.stranger.account });
  await assert.rejects(f.core.write.multicall([[calldata]], { account: f.stranger.account }));
  assert.equal(await f.token0.read.balanceOf([from]), before);
  const oldLiability = await f.core.read.tokenLiabilityX36([f.token0.address]);
  await f.core.write.multicall([[calldata]], { account: f.alice.account });
  assert.equal(await f.token0.read.balanceOf([from]), before - amount);
  assert.equal(await f.token0.read.allowance([from, f.core.address]), maxUint256);
  assert.equal(await f.core.read.tokenLiabilityX36([f.token0.address]), oldLiability);
});

it("lets only the approved recipient withdraw principal from the scoped owner and cell", async () => {
  const f = await fixture();
  const owner = f.alice.account;
  const recipient = f.bob.account;
  await f.provide(owner, 900, 2n, 2n);
  const { shares } = await f.core.read.providerState([f.market, 900, owner.address]);
  await f.core.write.exit([f.market, 900, shares, [0n, 0n], deadlines], { account: owner });
  await f.core.write.setExitRecipient([f.market, 900, recipient.address], { account: owner });
  const simulate = (
    account: typeof owner,
    to: typeof owner.address,
    mask: number,
    minimum: readonly [bigint, bigint],
  ) =>
    f.publicClient.simulateContract({
      address: f.core.address,
      abi: f.core.abi,
      functionName: "withdraw",
      args: [f.market, 900, owner.address, [], to, mask, minimum],
      account,
    });
  const unauthorized = (error: unknown) =>
    error instanceof BaseError &&
    (error.walk((cause) => cause instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError).data
      ?.errorName === "Unauthorized";
  assert.deepEqual((await simulate(recipient, recipient.address, 1, [2n, 0n])).result, [2n, 0n]);
  assert.deepEqual((await simulate(recipient, recipient.address, 2, [0n, 2n])).result, [0n, 2n]);
  await assert.rejects(simulate(recipient, f.stranger.account.address, 3, [2n, 2n]), unauthorized);
  await assert.rejects(simulate(f.stranger.account, recipient.address, 3, [2n, 2n]), unauthorized);
  await f.core.write.setExitRecipient([f.market, 900, zeroAddress], { account: owner });
  for (const [mask, minimum] of [
    [1, [2n, 0n]],
    [2, [0n, 2n]],
  ] as const) {
    await assert.rejects(simulate(recipient, recipient.address, mask, minimum), unauthorized);
  }
  const payout = await simulate(owner, recipient.address, 3, [2n, 2n]);
  assert.deepEqual(payout.result, [2n, 2n]);
  await f.alice.writeContract(payout.request);
  await f.backing();
});
