import assert from "node:assert/strict";
import { it } from "node:test";
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, maxUint256, zeroAddress } from "viem";
import { rangeRef, deadlines, fixture, marketId, rentLimits, tokenDirection, U } from "./fixture.js";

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

it("funds the recipient exactly from the Multicall caller", async () => {
  const f = await fixture();
  const amount = 25n;
  const from = f.alice.account.address;
  const recipient = f.bob.account.address;
  const calldata = encodeFunctionData({
    abi: f.core.abi,
    functionName: "fund",
    args: [f.token0.address, recipient, amount],
  });
  const beforeFrom = await f.token0.read.balanceOf([from]);
  const beforeTo = await f.token0.read.balanceOf([recipient]);
  await f.token0.write.approve([f.core.address, 0n], { account: f.stranger.account });
  await assert.rejects(f.core.write.multicall([[calldata]], { account: f.stranger.account }));
  assert.equal(await f.token0.read.balanceOf([from]), beforeFrom);
  assert.equal(await f.token0.read.balanceOf([recipient]), beforeTo);
  const oldLiability = await f.core.read.tokenLiabilityX36([f.token0.address]);
  await f.core.write.multicall([[calldata]], { account: f.alice.account });
  assert.equal(await f.token0.read.balanceOf([from]), beforeFrom - amount);
  assert.equal(await f.token0.read.balanceOf([recipient]), beforeTo + amount);
  assert.equal(await f.token0.read.allowance([from, f.core.address]), maxUint256);
  assert.equal(await f.core.read.tokenLiabilityX36([f.token0.address]), oldLiability);
});

it("requires exact Fund transfers and rolls back earlier Multicall transfers", async () => {
  const f = await fixture();
  const account = f.alice.account;
  const recipient = f.bob.account.address;
  const feeToken = await f.viem.deployContract("FeeOnTransferToken");
  await feeToken.write.mint([account.address, 100n]);
  await feeToken.write.approve([f.core.address, 50n], { account });
  await f.token0.write.approve([f.core.address, 50n], { account });
  const calldata = (token: typeof feeToken.address, to: typeof recipient) =>
    encodeFunctionData({ abi: f.core.abi, functionName: "fund", args: [token, to, 25n] });
  const beforeFrom = await f.token0.read.balanceOf([account.address]);
  const beforeTo = await f.token0.read.balanceOf([recipient]);

  await assert.rejects(f.core.write.fund([f.token0.address, account.address, 25n], { account }), /InvalidInput/);
  await assert.rejects(f.core.write.fund([feeToken.address, f.core.address, 25n], { account }), /UnsupportedToken/);
  const calls = [calldata(f.token0.address, recipient), calldata(feeToken.address, recipient)];
  await assert.rejects(f.core.write.multicall([calls], { account, gas: 500_000n }), /UnsupportedToken/);

  assert.equal(await f.token0.read.balanceOf([account.address]), beforeFrom);
  assert.equal(await f.token0.read.balanceOf([recipient]), beforeTo);
  assert.equal(await f.token0.read.allowance([account.address, f.core.address]), 50n);
  assert.equal(await feeToken.read.balanceOf([account.address]), 100n);
  assert.equal(await feeToken.read.balanceOf([recipient]), 0n);
  assert.equal(await feeToken.read.balanceOf([f.core.address]), 0n);
  assert.equal(await feeToken.read.allowance([account.address, f.core.address]), 50n);
});

it("requires exact funding to Core to cover any backing shortfall", async () => {
  const f = await fixture();
  const account = f.alice.account;
  const token = await f.viem.deployContract("BalanceReducingToken");
  const market = marketId(token.address, f.token0.address);
  const dir = tokenDirection(token.address, f.token0.address);
  await f.core.write.createMarket([token.address, f.token0.address]);
  await token.write.mint([account.address, 20n]);
  await token.write.approve([f.core.address, 20n], { account });
  await f.core.write.provide(
    [
      market,
      0,
      [{ amount0: dir === 0 ? 10n : 0n, amount1: dir === 1 ? 10n : 0n, minOwnership: [0n, 0n] }],
      false,
      deadlines,
    ],
    { account },
  );
  await token.write.reduceBalance([f.core.address, 2n]);

  await assert.rejects(f.core.write.fund([token.address, f.core.address, 1n], { account }), /InvalidState/);
  assert.equal(await token.read.balanceOf([f.core.address]), 8n);
  await f.core.write.fund([token.address, f.core.address, 2n], { account });
  assert.equal(await token.read.balanceOf([account.address]), 8n);
  assert.equal(await token.read.balanceOf([f.core.address]), 10n);
  assert.equal(await f.core.read.tokenLiabilityX36([token.address]), 10n * U);
});

it("preserves scoped Exit recipient authorization through full withdrawal and re-entry until revoked", async () => {
  const f = await fixture();
  const owner = f.alice.account;
  const recipient = f.bob.account;
  await f.provide(owner, 900, 2n, 2n);
  await f.core.write.setExitRecipient([f.market, 900, recipient.address], { account: owner });
  const provider = () => f.core.read.providerState([f.market, 900, owner.address, rangeRef]);
  const exitAll = async () => {
    const {
      account: { shares },
    } = await provider();
    await f.core.write.exit([f.market, 900, rangeRef, shares, [0n, 0n], deadlines], { account: owner });
    assert.equal((await provider()).account.shares, 0n);
  };
  await exitAll();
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
      args: [f.market, 900, owner.address, [], [], to, mask, minimum],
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
  const first = await simulate(recipient, recipient.address, 3, [2n, 2n]);
  assert.deepEqual(first.result, [2n, 2n]);
  await f.bob.writeContract(first.request);
  assert.deepEqual((await f.core.read.creditState([f.market, 900, owner.address])).principal, [0n, 0n]);
  assert.equal(
    (await f.core.read.creditState([f.market, 900, owner.address])).exitRecipient.toLowerCase(),
    recipient.address.toLowerCase(),
  );

  await f.provide(owner, 900, 2n, 2n);
  await exitAll();
  assert.deepEqual((await simulate(recipient, recipient.address, 3, [2n, 2n])).result, [2n, 2n]);
  await f.core.write.setExitRecipient([f.market, 900, zeroAddress], { account: owner });
  assert.equal((await f.core.read.creditState([f.market, 900, owner.address])).exitRecipient, zeroAddress);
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
