import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, maxUint256, parseAbi, zeroAddress } from "viem";
import { rangeRef, deadlines, fixture, marketId, SHARE, tokenDirection, U } from "./fixture.js";

describe("Permissionless token-local custody", () => {
  it("creates more than 32 ERC-20 pairs with canonical addresses and rejects invalid pairs", async () => {
    const f = await fixture();
    for (let i = 0; i < 33; ++i) {
      const token = await f.viem.deployContract("MockERC20", [`New ${i}`, "NEW", 18]);
      await f.core.write.createMarket([token.address, f.token0.address]);
      const id = marketId(token.address, f.token0.address);
      const dir = tokenDirection(token.address, f.token0.address);
      assert.equal((await f.core.read.marketState([id])).tokens[dir].toLowerCase(), token.address.toLowerCase());
      if (i !== 32) continue;
      await assert.rejects(f.core.write.createMarket([f.token0.address, token.address]));
      await token.write.mint([f.alice.account.address, 10n]);
      await token.write.approve([f.core.address, maxUint256], { account: f.alice.account });
      await f.core.write.provide(
        [
          id,
          0,
          [
            {
              amount0: dir === 0 ? 10n : 0n,
              amount1: dir === 1 ? 10n : 0n,
              minOwnership: [0n, 0n],
            },
          ],
          false,
          deadlines,
        ],
        { account: f.alice.account },
      );
      assert.equal(await f.core.read.tokenLiabilityX36([token.address]), 10n * U);
    }
    for (const other of [zeroAddress, f.token0.address, f.stranger.account.address]) {
      await assert.rejects(f.core.write.createMarket([f.token0.address, other]));
    }
  });

  it("keeps a healthy principal claim independent of a broken counter-token and rolls back both-token payouts", async () => {
    const f = await fixture();
    const broken = await f.viem.deployContract("SwitchableBalanceToken");
    const id = marketId(f.token0.address, broken.address);
    const healthy = tokenDirection(f.token0.address, broken.address);
    const mask = 1 << healthy;
    await broken.write.mint([f.alice.account.address, 800n]);
    await broken.write.approve([f.core.address, maxUint256], { account: f.alice.account });
    await f.core.write.createMarket([f.token0.address, broken.address]);
    await f.core.write.provide([id, 0, [{ amount0: 800n, amount1: 800n, minOwnership: [0n, 0n] }], false, deadlines], {
      account: f.alice.account,
    });
    await f.provide(f.bob.account, 0, 1000n);
    await broken.write.setMode([1]);
    await f.core.write.sync([id, 0]);
    const provider = await f.core.read.providerState([id, 0, f.alice.account.address, rangeRef]);
    await f.core.write.exit([id, 0, rangeRef, provider.account.shares, [0n, 0n], deadlines], {
      account: f.alice.account,
    });
    const readExit = () => f.core.read.creditState([id, 0, f.alice.account.address]);
    assert.deepEqual((await readExit()).principal, [800n * U, 800n * U]);
    await assert.rejects(
      f.core.write.withdraw([id, 0, f.alice.account.address, [], [], f.alice.account.address, 3, [0n, 0n]], {
        account: f.alice.account,
      }),
    );
    assert.deepEqual((await readExit()).principal, [800n * U, 800n * U]);
    await assert.rejects(
      f.core.write.withdraw([id, 0, f.alice.account.address, [], [], f.alice.account.address, 0, [0n, 0n]], {
        account: f.alice.account,
      }),
    );
    await assert.rejects(
      f.core.write.withdraw([id, 0, f.alice.account.address, [], [], f.alice.account.address, mask, [1n, 1n]], {
        account: f.alice.account,
      }),
    );
    await f.core.write.collect(
      [id, 0, [], [], false, true, f.alice.account.address, mask, healthy === 0 ? [800n, 0n] : [0n, 800n]],
      { account: f.alice.account },
    );
    const remaining = (await readExit()).principal;
    assert.equal(remaining[healthy], 0n);
    assert.equal(remaining[1 - healthy], 800n * U);
    assert.equal(await f.core.read.tokenLiabilityX36([f.token0.address]), 1000n * U);

    const loan = await f.viem.deployContract("FlashHarness", [f.core.address]);
    await loan.write.borrow([f.token0.address, 100n, true, []]);
    assert.equal(await loan.read.sawLoan(), true);
    await f.provide(f.bob.account, 0, 1n);
    await broken.write.setMode([0]);
    await f.core.write.withdraw([id, 0, f.alice.account.address, [], [], f.alice.account.address, 3 ^ mask, [0n, 0n]], {
      account: f.alice.account,
    });
    assert.deepEqual((await readExit()).principal, [0n, 0n]);
    await f.backing();
  });

  it("rejects observable non-exact transfers and blocks reentry into accounted paths", async () => {
    const f = await fixture();
    const fee = await f.viem.deployContract("FeeOnTransferToken");
    const dishonest = await f.viem.deployContract("SwitchableBalanceToken");
    const falseReturn = await f.viem.deployContract("FalseReturnToken");
    const reentrant = await f.viem.deployContract("ReentrantToken");
    await dishonest.write.setMode([2]);
    for (const token of [fee, dishonest, falseReturn, reentrant]) {
      const erc20 = await f.viem.getContractAt("MockERC20", token.address);
      await erc20.write.mint([f.alice.account.address, 200n]);
      await erc20.write.approve([f.core.address, maxUint256], { account: f.alice.account });
      await f.core.write.createMarket([f.token0.address, token.address]);
      const id = marketId(f.token0.address, token.address);
      const dir = tokenDirection(token.address, f.token0.address);
      const provide = () =>
        f.core.write.provide(
          [
            id,
            0,
            [
              {
                amount0: dir === 0 ? 200n : 0n,
                amount1: dir === 1 ? 200n : 0n,
                minOwnership: [0n, 0n],
              },
            ],
            false,
            deadlines,
          ],
          { account: f.alice.account },
        );
      if (token.address === reentrant.address) {
        await reentrant.write.arm([
          f.core.address,
          encodeFunctionData({
            abi: f.core.abi,
            functionName: "sync",
            args: [id, 0],
          }),
        ]);
        await provide();
        assert.equal(await reentrant.read.attempted(), true);
        assert.equal(await reentrant.read.succeeded(), false);
      } else {
        await assert.rejects(provide());
        assert.equal(await f.core.read.tokenLiabilityX36([token.address]), 0n);
        assert.equal((await f.core.read.cellState([id, 0])).rangeShares, 0n);
      }
    }
    assert.equal(await f.core.read.tokenLiabilityX36([f.token0.address]), 0n);
  });

  it("flashes and collects surplus on an unseen token with no Market", async () => {
    const f = await fixture();
    const token = await f.viem.deployContract("MockERC20", ["Donation", "D", 18]);
    await token.write.mint([f.owner.account.address, 10_000n]);
    await token.write.approve([f.core.address, maxUint256]);
    await f.core.write.fund([token.address, f.core.address, 10_000n]);
    const loan = await f.viem.deployContract("FlashHarness", [f.core.address]);
    await token.write.mint([loan.address, 1n]);
    await assert.rejects(loan.write.borrow([token.address, 10_000n, false, []]));
    await loan.write.borrow([token.address, 10_000n, true, []]);
    assert.equal(await token.read.balanceOf([f.core.address]), 10_001n);
    assert.equal(await f.core.read.tokenLiabilityX36([token.address]), 0n);
    await f.core.write.collectFees([token.address]);
    assert.equal(await token.read.balanceOf([f.treasury.account.address]), 10_001n);
  });

  it("keeps the shared Active clock on single-token Collect", async () => {
    const f = await fixture();
    await f.provide(f.alice.account, 0, 10n, 10n);
    const account = f.alice.account;
    const provider = () => f.core.read.providerState([f.market, 0, account.address, rangeRef]);
    const original = (await provider()).account;
    await f.core.write.collect([f.market, 0, [], [], false, false, account.address, 1, [0n, 0n]], { account });
    assert.equal((await provider()).account.timestamp, original.timestamp);
    await f.core.write.collect([f.market, 0, [], [rangeRef], true, false, account.address, 1, [0n, 0n]], { account });
    assert.ok((await provider()).account.timestamp > original.timestamp);
    await f.core.write.exit([f.market, 0, rangeRef, original.shares, [0n, 0n], deadlines], { account });
    assert.deepEqual((await f.core.read.creditState([f.market, 0, account.address])).principal, [10n * U, 10n * U]);
    assert.equal(original.shares >= 10n * SHARE, true);
  });
});

it("keeps the retired grid synchronization and settlement selectors inaccessible", async () => {
  const f = await fixture();
  const account = f.stranger.account;
  const hooks = parseAbi([
    "function syncGridCell(bytes32 market, uint16 id, uint8 direction)",
    "function settleGridCell(bytes32 market, uint16 id, uint8 direction, (uint256 asset, uint256 quote, uint256 yieldAmount) amount, bool matured)",
  ]);
  const sync = encodeFunctionData({ abi: hooks, functionName: "syncGridCell", args: [f.market, 8872, 0] });
  const settle = encodeFunctionData({
    abi: hooks,
    functionName: "settleGridCell",
    args: [f.market, 8872, 0, { asset: 1n, quote: 1n, yieldAmount: 0n }, true],
  });
  await assert.rejects(f.core.write.multicall([[sync]], { account }));
  await assert.rejects(f.core.write.multicall([[settle]], { account }));
  await f.backing();
});
