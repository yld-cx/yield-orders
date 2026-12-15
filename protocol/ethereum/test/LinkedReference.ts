import type {} from "../artifacts/contracts/test/LinkedMathHarness.sol/artifacts.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, keccak256, maxUint256, parseEventLogs, zeroAddress } from "viem";
import { deployCore } from "./helpers/deploy.js";
import {
  bookRate,
  ceil,
  directions,
  Fraction,
  LinkedReference,
  MAX_AMOUNT,
  other,
  Q128,
  SHARE_UNIT,
  UNIT,
  type Direction,
} from "./helpers/linked-reference.js";
import { wide } from "./reference.js";

const DAY = 86_400n;
const deadlines = maxUint256;

describe("Linked shared pool", async () => {
  const { viem, networkHelpers } = await network.create();
  const client = await viem.getPublicClient();
  const [fee, alice, bob, buyer] = await viem.getWalletClients();
  const aliceAddress = alice.account.address;
  const bobAddress = bob.account.address;

  async function setup() {
    const tokens = await Promise.all([
      viem.deployContract("MockERC20", ["A", "A", 18]),
      viem.deployContract("MockERC20", ["B", "B", 6]),
    ]);
    tokens.sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
    const core = await deployCore(viem, fee.account.address);
    const lens = await viem.deployContract("YieldOrdersLens", [core.address]);
    for (const token of tokens) {
      for (const wallet of [alice, bob, buyer]) {
        await token.write.mint([wallet.account.address, MAX_AMOUNT * 10_000n]);
        await token.write.approve([core.address, deadlines], { account: wallet.account });
      }
    }
    return {
      core,
      lens,
      tokens,
      async create(price0 = 0, withCounterpart = true) {
        const a = tokens[0].address;
        const b = tokens[1].address;
        await core.write.createPair([a, b, 100, 1n]);
        const [pair] = await core.read.getPair([a, b, 100, 1n]);
        const price1 = 100 - price0;
        const prices = [price0, price1];
        const ticks = directions.map((i) =>
          BigInt(
            keccak256(
              encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }, { type: "int32" }], [pair, i, prices[i]]),
            ),
          ),
        );
        await core.write.createTick([pair, 0, price0]);
        if (withCounterpart) await core.write.createTick([pair, 1, price1]);
        return { pair, ticks, price1 };
      },
    };
  }

  async function pool(core: Awaited<ReturnType<typeof deployCore>>, ticks: bigint[]) {
    const [zero, one] = await Promise.all(ticks.map((id) => core.read.getTick([id])));
    assert.equal(one.totalShares, 0n);
    return {
      totalShares: zero.totalShares,
      principal0X36: zero.linkedPrincipalX36,
      principal1X36: one.linkedPrincipalX36,
    };
  }

  async function timeOf(hash: `0x${string}`) {
    const { blockNumber } = await client.getTransactionReceipt({ hash });
    return (await client.getBlock({ blockNumber })).timestamp;
  }

  it("matches an eager pool after 1,024 alternating conversions, new shares and final redemption", async () => {
    const { core, tokens, create, lens } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    const price0 = (await core.read.getTick([ticks[0]])).priceX128;
    const price1 = (await core.read.getTick([ticks[1]])).priceX128;
    const model = new LinkedReference([price0, price1]);
    const supply = async (direction: Direction, amount: bigint, provider: typeof alice) => {
      const expected = model.mint(direction, amount);
      assert.equal((await lens.read.previewSupply([ticks[direction], amount, true]))[0], expected);
      const hash = await core.write.supply([ticks[direction], amount, true, expected, deadlines, zeroAddress], {
        account: provider.account,
      });
      model.supply(provider.account.address, direction, amount, await timeOf(hash));
    };
    await supply(1, 100_000_000n, alice);
    await supply(0, 90_000_000n, bob);
    await core.write.supply([ticks[0], 41_327n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: alice.account });
    model.supplyRegular(0, 41_327n);

    const check = async () => {
      const basket = await pool(core, ticks);
      assert.equal(basket.totalShares, model.totalShares);
      assert.deepEqual([basket.principal0X36, basket.principal1X36], model.principal);
      for (const direction of directions) {
        const tick = await core.read.getTick([ticks[direction]]);
        assert.equal(tick.availableX36, model.available[direction]);
        assert.equal(tick.regularPrincipalX36, model.regular[direction]);
        assert.equal(tick.availableSupply, tick.availableX36 / UNIT);
        assert.ok(
          (await core.read.tokenLiability([tokens[direction].address])) <=
            (await tokens[direction].read.balanceOf([core.address])),
        );
      }
    };
    const sharesBeforeConversions = model.totalShares;
    for (let step = 0; step < 1024; ++step) {
      const direction = (step % 2) as Direction;
      const amount = BigInt(((step * 197) % 1773) + 1);
      const expected = model.swap(direction, amount);
      const hash = await core.write.swap([ticks[direction], amount, deadlines, 0n, deadlines, zeroAddress], {
        account: buyer.account,
      });
      if (step % 64 === 0) {
        const { swap } = parseEventLogs({
          abi: core.abi,
          logs: (await client.getTransactionReceipt({ hash })).logs,
          eventName: "Swapped",
        })[0].args;
        assert.equal(swap.conversion.fillX36.linked, expected.linkedFill);
        assert.equal(swap.conversion.proceedsX36.linked, expected.redirected);
        assert.equal(swap.conversion.fees.linked, expected.fee);
      }
      if (step % 128 === 0) await check();
    }
    assert.equal((await pool(core, ticks)).totalShares, sharesBeforeConversions);
    await check();
    await tokens[0].write.mint([core.address, 1_000_000n]);
    await supply(1, 3_173_251n, bob);
    const portfolio = await lens.read.getPortfolio([aliceAddress, 0n, 4]);
    assert.deepEqual(
      portfolio.earn.filter(({ provider }) => provider.linked).map(({ provider }) => provider.tickId),
      [ticks[0]],
    );
    assert.equal(portfolio.earn.length, 2);
    await networkHelpers.time.increase(1);
    for (const [provider, burn] of [
      [alice, model.provider(aliceAddress).shares / 2n],
      [bob, model.provider(bobAddress).shares],
      [alice, model.provider(aliceAddress).shares - model.provider(aliceAddress).shares / 2n],
    ] as const) {
      const hash = await core.write.withdraw([ticks[0], burn, true, 0n, 0n, deadlines], { account: provider.account });
      const expected = model.withdraw(provider.account.address, burn, await timeOf(hash), DAY);
      const view = await core.read.getEarnPosition([provider.account.address, ticks[0], true]);
      assert.equal(view.shares, model.provider(provider.account.address).shares);
      for (const direction of directions) {
        assert.equal(view.legs[direction].exitPrincipalX36, expected.exits[direction]);
        assert.equal(
          wide(view.legs[direction].exitClaimsX36.asset) % UNIT,
          model.provider(provider.account.address).exitAssets[direction] % UNIT,
        );
      }
      await check();
    }
    assert.deepEqual(model.principal, [0n, 0n]);
    assert.equal(model.totalShares, 0n);
    await supply(0, 7n, bob);
    assert.equal((await core.read.getEarnPosition([bobAddress, ticks[0], true])).shares, 7n * SHARE_UNIT);
  });

  it("bounds cumulative allocation rounding across alternating extreme-price conversions", async () => {
    const { core, tokens, create } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create(-680_000);
    const [low, high] = await Promise.all(ticks.map(async (id) => (await core.read.getTick([id])).priceX128));
    assert.ok(high > 3n * 10n ** 29n * Q128);
    const model = new LinkedReference([low, high]);
    for (const [direction, linked, regular] of [
      [1, 299n, 97n],
      [0, 10n ** 28n, 10n ** 28n],
    ] as const) {
      const supply = await core.write.supply([ticks[direction], linked, true, 0n, deadlines, zeroAddress], {
        account: alice.account,
      });
      model.supply(aliceAddress, direction, linked, await timeOf(supply));
      await core.write.supply([ticks[direction], regular, false, 0n, deadlines, zeroAddress], { account: bob.account });
      model.supplyRegular(direction, regular);
    }

    const accumulatedError = [new Fraction(0n), new Fraction(0n)];
    const accumulatedBound = [0n, 0n];
    const convert = async (direction: Direction, amount: bigint) => {
      const linked = model.principal[direction];
      const total = linked + model.regular[direction];
      const gross = ceil(amount * model.prices[direction], Q128);
      const expected = model.swap(direction, amount);
      const hash = await core.write.swap([ticks[direction], amount, gross, 0n, deadlines, zeroAddress], {
        account: buyer.account,
      });
      const [
        {
          args: { swap },
        },
      ] = parseEventLogs({
        abi: core.abi,
        logs: (await client.getTransactionReceipt({ hash })).logs,
        eventName: "Swapped",
      });
      assert.equal(swap.quoteIn, gross);
      assert.equal(swap.conversion.fillX36.linked, expected.linkedFill);
      assert.equal(swap.conversion.proceedsX36.linked, expected.redirected);
      assert.equal(swap.conversion.fees.linked, expected.fee);
      const { proceedsX36, fees } = swap.conversion;
      assert.equal(proceedsX36.regular + proceedsX36.linked + (fees.regular + fees.linked) * UNIT, gross * UNIT);

      // Compare with rational Linked ownership at each trade's pre-conversion balances.
      // Principal loses less than one X36 quantum. Quote values it at gross / amount
      // and the Linked Quote ceiling adds less than one X36 quantum in the other direction.
      const actualGross = proceedsX36.linked + fees.linked * UNIT;
      const errorNumerator = actualGross * total - gross * UNIT * linked;
      assert.ok(errorNumerator < total && errorNumerator * amount > -gross * total);
      const absolute = errorNumerator < 0n ? -errorNumerator : errorNumerator;
      accumulatedError[direction] = accumulatedError[direction].add(new Fraction(absolute, total));
      const bound = ceil(gross, amount);
      assert.ok(bound <= UNIT / 1_000_000n);
      accumulatedBound[direction] += bound;
      return proceedsX36.linked / UNIT;
    };

    for (let step = 0; step < 32; ++step) {
      const redirected = await convert(1, BigInt(1 + (step % 2)));
      await convert(0, redirected);
      const basket = await pool(core, ticks);
      assert.deepEqual([basket.principal0X36, basket.principal1X36], model.principal);
      for (const direction of directions) {
        assert.equal((await core.read.getTick([ticks[direction]])).availableX36, model.available[direction]);
        assert.ok(
          (await tokens[direction].read.balanceOf([core.address])) >=
            (await core.read.tokenLiability([tokens[direction].address])),
        );
      }
    }
    assert.ok(accumulatedError[1].numerator > 0n);
    for (const direction of directions) {
      const { numerator, denominator } = accumulatedError[direction];
      assert.ok(numerator < accumulatedBound[direction] * denominator);
      assert.ok(accumulatedBound[direction] < UNIT / 10_000n);
    }
  });

  it("prices single-token joins inside the full Bid–Ask interval and enforces share and deadline limits", async () => {
    const { core, create, tokens, lens } = await networkHelpers.loadFixture(setup);
    const { ticks, price1 } = await create(0, false);
    await assert.rejects(
      core.write.supply([ticks[0], 1n, true, 0n, deadlines, zeroAddress], { account: alice.account }),
    );
    await core.write.createTick([(await core.read.getTick([ticks[0]])).pairId, 1, price1]);
    await assert.rejects(core.write.supply([ticks[0], 1n, true, 0n, 1n, zeroAddress], { account: alice.account }));
    await assert.rejects(
      core.write.supply([ticks[0], 1n, true, SHARE_UNIT + 1n, deadlines, zeroAddress], { account: alice.account }),
    );
    await core.write.supply([ticks[0], MAX_AMOUNT, true, MAX_AMOUNT * SHARE_UNIT, deadlines, zeroAddress], {
      account: alice.account,
    });
    await assert.rejects(
      core.write.supply([ticks[1], 1n, true, 0n, deadlines, zeroAddress], { account: alice.account }),
    );
    const current = await pool(core, ticks);
    assert.equal(current.totalShares, MAX_AMOUNT * SHARE_UNIT);
    const tokenPrices = await Promise.all(ticks.map(async (tick) => (await core.read.getTick([tick])).priceX128));
    const a = bookRate(tokenPrices[0]);
    const b = bookRate(tokenPrices[1]);
    assert.ok(a.numerator * b.numerator >= a.denominator * b.denominator);
    await core.write.withdraw([ticks[0], current.totalShares, true, MAX_AMOUNT, 0n, deadlines], {
      account: alice.account,
    });
    await core.write.supply([ticks[1], 20_000n, true, 0n, deadlines, zeroAddress], { account: alice.account });
    await core.write.swap([ticks[1], 10_001n, deadlines, 0n, deadlines, zeroAddress], { account: buyer.account });
    for (const direction of directions) {
      const before = await pool(core, ticks);
      const amount = 9_137n;
      const [minted] = await lens.read.previewSupply([ticks[direction], amount, true]);
      const bookValues = [
        [b.denominator, b.numerator],
        [a.numerator, a.denominator],
        [b.denominator * a.denominator + a.numerator * b.numerator, 2n * b.numerator * a.denominator],
      ];
      for (const [price, denominator] of bookValues) {
        const value = before.principal0X36 * price + before.principal1X36 * denominator;
        const depositValue = amount * UNIT * (direction === 0 ? price : denominator);
        assert.ok(depositValue * before.totalShares >= value * minted);
      }
      await tokens[other(direction)].write.mint([core.address, MAX_AMOUNT]);
      assert.equal((await lens.read.previewSupply([ticks[direction], amount, true]))[0], minted);
      await core.write.supply([ticks[direction], amount, true, minted, deadlines, zeroAddress], {
        account: bob.account,
      });
    }
  });

  it("funds both Yield sums and settles fractional Linked Exit ahead of Active", async () => {
    const { core, tokens, create, lens } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    const prices = await Promise.all(ticks.map(async (tick) => (await core.read.getTick([tick])).priceX128));
    const model = new LinkedReference([prices[0], prices[1]]);
    for (const direction of directions) {
      await core.write.supply([ticks[direction], 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], {
        account: bob.account,
      });
      model.supplyRegular(direction, 1n);
      const supply = await core.write.supply([ticks[direction], 200_000n, true, 0n, deadlines, zeroAddress], {
        account: alice.account,
      });
      model.supply(aliceAddress, direction, 200_000n, await timeOf(supply));
      await core.write.use([ticks[direction], 100_000n, deadlines, deadlines, zeroAddress], { account: buyer.account });
      model.use(direction, 100_000n);
    }
    await networkHelpers.time.increase(36_000);
    const burned = model.provider(aliceAddress).shares / 7n;
    const preview = await lens.read.previewWithdraw([aliceAddress, ticks[0], burned, true]);
    const withdrawal = await core.write.withdraw([ticks[0], burned, true, 0n, 0n, deadlines], {
      account: alice.account,
    });
    const expected = model.withdraw(aliceAddress, burned, await timeOf(withdrawal), DAY);
    assert.deepEqual([preview.asset.principalX36, preview.quote.principalX36], expected.principal);
    assert.deepEqual([preview.asset.workingToExitX36, preview.quote.workingToExitX36], expected.exits);
    for (const i of directions) {
      assert.notEqual(expected.exits[i] % UNIT, 0n);
      const id = BigInt(i + 1);
      const position = await core.read.getPosition([id]);
      const repayment = await core.write.repay([id, maxUint256, deadlines], { account: buyer.account });
      const elapsed = (await timeOf(repayment)) - position.openedAt;
      const gross = ceil(position.fullTermYieldAsset * elapsed, DAY);
      const net = (gross - gross / 100n) * UNIT;
      const exitYield = (net * expected.exits[i]) / (position.assetAmount * UNIT);
      const activeYield = net - exitYield;
      const linkedYield = (activeYield * model.principal[i]) / (model.principal[i] + model.regular[i]);
      model.fund(i, linkedYield);
      assert.equal((await core.read.getTick([ticks[i]])).exitWorkingX36, 0n);
    }
    const before = await core.read.getEarnPosition([aliceAddress, ticks[0], true]);
    assert.equal(before.timestamp, model.provider(aliceAddress).timestamp);
    for (const i of directions) {
      const p = model.provider(aliceAddress);
      assert.equal(wide(before.legs[i].outstandingYield), p.owed[i]);
      assert.ok(p.exactYield[i].floor() - p.owed[i] <= ceil(p.shares, UNIT));
      assert.ok(wide(before.legs[i].exitClaimsX36.asset) > 0n);
      assert.ok(
        (await core.read.tokenLiability([tokens[i].address])) <= (await tokens[i].read.balanceOf([core.address])),
      );
    }
    await core.write.supply([ticks[1], 900n, true, 0n, deadlines, zeroAddress], { account: bob.account });
    assert.equal(wide((await core.read.getEarnPosition([bobAddress, ticks[0], true])).legs[1].outstandingYield), 0n);
    await networkHelpers.time.increase(Number(DAY));
    const payout = await core.simulate.collect([ticks[0], true], { account: aliceAddress });
    assert.ok(payout.result[0] > 0n && payout.result[1] > 0n);
    const collection = await core.write.collect([ticks[0], true], { account: alice.account });
    const after = await core.read.getEarnPosition([aliceAddress, ticks[0], true]);
    assert.equal(after.timestamp, await timeOf(collection));
    for (const i of directions) {
      assert.ok(wide(after.legs[i].outstandingYield) < UNIT);
      assert.equal(after.legs[i].exitPrincipalX36, 0n);
    }
    assert.equal((await core.read.getEarnPosition([bobAddress, ticks[0], false])).legs[0].principalX36, UNIT);
  });

  it("reconciles all provider claims through partial repayments, new shares, withdrawals and final settlement", async () => {
    const { core, tokens, create } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    const [price0, price1] = await Promise.all(ticks.map(async (id) => (await core.read.getTick([id])).priceX128));
    const model = new LinkedReference([price0, price1]);
    const reserves = [0n, 0n];
    const escrow = [0n, 0n];
    const exactLiability = async (direction: Direction) =>
      wide(await core.read.tokenLiabilityX36([tokens[direction].address]));
    const providerClaims = async (checkLinkedModel = false) => {
      const claims = [0n, 0n];
      for (const owner of [aliceAddress, bobAddress]) {
        const linked = await core.read.getEarnPosition([owner, ticks[0], true]);
        const provider = model.provider(owner);
        if (checkLinkedModel) assert.equal(linked.shares, provider.shares);
        for (const i of directions) {
          if (checkLinkedModel) {
            assert.equal(wide(linked.legs[i].outstandingYield), provider.owed[i]);
            assert.equal(linked.legs[i].vestedCredit, provider.credit[i]);
          }
          const regular = (await core.read.getEarnPosition([owner, ticks[i], false])).legs[0];
          for (const leg of [linked.legs[i], regular]) {
            claims[i] += wide(leg.outstandingYield) + leg.vestedCredit;
            claims[i] += wide(leg.exitClaimsX36.asset) + wide(leg.exitClaimsX36.yield);
            claims[other(i)] += wide(leg.activeQuoteX36) + wide(leg.exitClaimsX36.quote);
          }
        }
      }
      return claims;
    };
    const check = async () => {
      const claims = await providerClaims(true);
      for (const i of directions) {
        const tick = await core.read.getTick([ticks[i]]);
        assert.equal(tick.availableX36, model.available[i]);
        assert.equal(tick.linkedPrincipalX36, model.principal[i]);
        assert.equal(tick.regularPrincipalX36, model.regular[i]);
        assert.equal(tick.exitWorkingX36, model.exitWorking[i]);
        assert.equal(tick.workingSupply * UNIT, model.working[i]);
        const liability = model.available[i] + reserves[i] + escrow[other(i)] * UNIT;
        assert.equal(await exactLiability(i), liability);
        assert.ok(claims[i] <= reserves[i], `provider claims exceed funded reserves for token ${i}`);
        assert.ok((await tokens[i].read.balanceOf([core.address])) >= ceil(liability, UNIT));
      }
    };
    const checkResolvedReserves = async () => {
      const claims = await providerClaims();
      for (const i of directions) {
        const tick = await core.read.getTick([ticks[i]]);
        const liability = await exactLiability(i);
        assert.equal(tick.workingSupply, 0n);
        assert.equal(tick.exitWorkingX36, 0n);
        assert.ok(claims[i] <= liability - tick.availableX36);
        assert.ok((await tokens[i].read.balanceOf([core.address])) >= ceil(liability, UNIT));
      }
    };
    const supply = async (i: Direction, amount: bigint, who: typeof alice) => {
      const expected = model.mint(i, amount);
      const hash = await core.write.supply([ticks[i], amount, true, expected, deadlines, zeroAddress], {
        account: who.account,
      });
      const [{ args }] = parseEventLogs({
        abi: core.abi,
        logs: (await client.getTransactionReceipt({ hash })).logs,
        eventName: "Supplied",
      });
      assert.equal(args.ownershipOut, expected);
      model.supply(who.account.address, i, amount, await timeOf(hash));
    };

    for (const i of directions) {
      await core.write.supply([ticks[i], 120_000n, false, 0n, deadlines, zeroAddress], { account: bob.account });
      model.supplyRegular(i, 120_000n);
      await supply(i, 300_000n, alice);
      const principal = 170_000n - 40_000n * BigInt(i);
      await core.write.use([ticks[i], principal, deadlines, deadlines, zeroAddress], { account: buyer.account });
      model.use(i, principal);
      escrow[i] = ceil(principal * model.prices[i], Q128);
    }
    await core.write.withdraw([ticks[0], 8_400n, false, 0n, 0n, deadlines], { account: bob.account });
    model.regular[0] -= 8_400n * UNIT;
    model.available[0] -= 5_000n * UNIT;
    model.exitWorking[0] += 3_400n * UNIT;

    const positions = await Promise.all([core.read.getPosition([1n]), core.read.getPosition([2n])]);
    await networkHelpers.time.increase(28_800);
    let splitRepay = false;
    for (const [step, amount] of [2_000n, 17_000n, 21_000n, 13_000n].entries()) {
      const who = step % 2 === 0 ? alice : bob;
      const provider = model.provider(who.account.address);
      const burn = provider.shares / 19n;
      const hash = await core.write.withdraw([ticks[0], burn, true, 0n, 0n, deadlines], { account: who.account });
      const expected = model.withdraw(who.account.address, burn, await timeOf(hash), DAY);
      const [{ args: withdrawal }] = parseEventLogs({
        abi: core.abi,
        logs: (await client.getTransactionReceipt({ hash })).logs,
        eventName: "Withdrawn",
      });
      assert.deepEqual([withdrawal.assetExitX36, withdrawal.quoteExitX36], expected.exits);
      assert.deepEqual(
        [withdrawal.assetOut, withdrawal.quoteOut],
        expected.assets.map((out, i) => out + expected.yields[i]),
      );
      assert.deepEqual([wide(withdrawal.assetForfeitedX36), wide(withdrawal.quoteForfeitedX36)], expected.forfeited);
      for (const i of directions) {
        reserves[i] += (expected.availableOut[i] % UNIT) - expected.forfeited[i] - expected.yields[i] * UNIT;
      }
      await check();

      for (const i of directions) {
        const position = positions[i];
        const part = amount + BigInt(i);
        const hash = await core.write.repay([BigInt(i + 1), part, deadlines], { account: buyer.account });
        const [{ args }] = parseEventLogs({
          abi: core.abi,
          logs: (await client.getTransactionReceipt({ hash })).logs,
          eventName: "TermRepaid",
        });
        const elapsed = (await timeOf(hash)) - position.openedAt;
        const gross = ceil(position.fullTermYieldAsset * elapsed * part, DAY * position.originalAssetAmount);
        const fee = gross / 100n;
        const net = (gross - fee) * UNIT;
        const unlocked = (escrow[i] * part * UNIT) / model.working[i];
        const { exitFill, funded } = model.repay(i, part, net);
        assert.deepEqual(args.settlement, {
          grossYieldAsset: gross,
          yieldFeeAsset: fee,
          exitFillX36: exitFill,
          fundedYieldX36: funded,
        });
        assert.equal(args.quoteUnlocked, unlocked);
        assert.equal(args.remainingAssetPrincipal * UNIT, model.working[i]);
        escrow[i] -= unlocked;
        reserves[i] += exitFill + net;
        splitRepay ||= funded.exit > 0n && funded.regular > 0n && funded.linked > 0n;
        await check();
      }
      await supply((step % 2) as Direction, 4_003n + BigInt(step), step % 2 === 0 ? bob : alice);
      await check();
    }
    assert.ok(splitRepay, "one repayment funds all three ownership domains");

    await networkHelpers.time.increaseTo(positions[1].maturity);
    for (const i of directions) {
      const before = await exactLiability(other(i));
      const hash = await core.write.settle([ticks[i]]);
      const [{ args }] = parseEventLogs({
        abi: core.abi,
        logs: (await client.getTransactionReceipt({ hash })).logs,
        eventName: "Closed",
      });
      assert.equal(args.quotePrincipal, escrow[i]);
      assert.equal(args.conversion.fillX36.exit, model.exitWorking[i]);
      const { regular, linked, exit } = args.conversion.fees;
      assert.equal(await exactLiability(other(i)), before - (regular + linked + exit) * UNIT);
      assert.equal((await core.read.getTick([ticks[i]])).settleCursor, 1n);
    }
    assert.deepEqual(await core.read.getUsePositions([buyer.account.address, 0n, 2n]), []);
    await checkResolvedReserves();
    for (const who of [alice, bob]) {
      await core.write.withdraw([ticks[0], deadlines, true, 0n, 0n, deadlines], { account: who.account });
      await checkResolvedReserves();
    }
    for (const i of directions) {
      await core.write.withdraw([ticks[i], deadlines, false, 0n, 0n, deadlines], { account: bob.account });
    }
    for (const [who, i, linked] of [
      [alice, 0, true],
      [bob, 0, true],
      [bob, 0, false],
      [bob, 1, false],
    ] as const) {
      const before = await Promise.all([exactLiability(i), exactLiability(other(i))]);
      const hash = await core.write.collect([ticks[i], linked], { account: who.account });
      const [{ args }] = parseEventLogs({
        abi: core.abi,
        logs: (await client.getTransactionReceipt({ hash })).logs,
        eventName: "Collected",
      });
      assert.ok(args.assetOut + args.quoteOut > 0n);
      assert.equal(await exactLiability(i), before[0] - args.assetOut * UNIT);
      assert.equal(await exactLiability(other(i)), before[1] - args.quoteOut * UNIT);
      await checkResolvedReserves();
    }
    const ended = await pool(core, ticks);
    assert.equal(ended.totalShares + ended.principal0X36 + ended.principal1X36, 0n);
    for (const i of directions) {
      assert.ok((await exactLiability(i)) < 8n * UNIT, "only funded rounding dust remains");
    }
  });

  it("reserves destination capacity from outstanding rentals and consumes it on Close", async () => {
    const { core, create, lens } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    await core.write.supply([ticks[0], 20_000n, true, 0n, deadlines, zeroAddress], { account: alice.account });
    await core.write.supply([ticks[1], MAX_AMOUNT - 10_000n, false, 0n, (1n << 256n) - 1n, zeroAddress], {
      account: bob.account,
    });
    await core.write.use([ticks[0], 7_000n, deadlines, deadlines, zeroAddress], { account: buyer.account });
    await core.write.use([ticks[0], 3_000n, deadlines, deadlines, zeroAddress], { account: buyer.account });
    await assert.rejects(core.write.use([ticks[0], 1n, deadlines, deadlines, zeroAddress], { account: buyer.account }));
    await assert.rejects(
      core.write.supply([ticks[1], 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: bob.account }),
    );
    await assert.rejects(
      core.write.swap([ticks[0], 1n, deadlines, 0n, deadlines, zeroAddress], { account: buyer.account }),
    );
    await core.write.repay([2n, maxUint256, deadlines], { account: buyer.account });
    await core.write.supply([ticks[1], 3_000n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: bob.account });
    await networkHelpers.time.increase(Number(DAY));
    const preview = await lens.read.previewWithdraw([aliceAddress, ticks[0], 1_000_000_000_000_000_000n, true]);
    assert.equal(preview.pendingSettlement, true);
    const shares = (await pool(core, ticks)).totalShares;
    const close = await core.simulate.close([1n], { account: bobAddress });
    assert.equal(close.result, undefined);
    const closeHash = await core.write.close([1n], { account: bob.account });
    const { conversion } = parseEventLogs({
      abi: core.abi,
      logs: (await client.getTransactionReceipt({ hash: closeHash })).logs,
      eventName: "Closed",
    })[0].args;
    assert.equal(conversion.proceedsX36.linked, 7_000n * UNIT);
    const destination = await core.read.getTick([ticks[1]]);
    assert.equal(destination.availableSupply, MAX_AMOUNT);
    const basket = await pool(core, ticks);
    assert.equal(basket.totalShares, shares);
    assert.equal(basket.principal1X36, 7_000n * UNIT);
  });
  it("checks the exact valuation interval for every supported counterpart and wide share minting", async () => {
    const math = await viem.deployContract("LinkedMathHarness");
    for (let from = -887100; from <= 887200; from += 12_800) {
      const count = Math.min(128, (887200 - from) / 100 + 1);
      const prices = await math.read.prices([from, count]);
      for (const [price0, price1] of prices) {
        const a = bookRate(price0);
        const b = bookRate(price1);
        assert.ok(a.numerator * b.numerator >= a.denominator * b.denominator);
      }
    }
    const max = MAX_AMOUNT * SHARE_UNIT;
    const source = MAX_AMOUNT * UNIT - UNIT;
    const opposite = UNIT / 13n;
    for (const price of [0n, 1n, Q128 / MAX_AMOUNT, Q128, (1n << 256n) - 1n]) {
      const rate = bookRate(price);
      const denominator = source * rate.denominator + opposite * rate.numerator;
      const shares = max / 3n;
      const expected = (MAX_AMOUNT * UNIT * shares * rate.denominator) / denominator;
      assert.equal(await math.read.mint([MAX_AMOUNT, shares, source, opposite, price]), expected);
    }
    await assert.rejects(math.read.mint([1n, SHARE_UNIT, 0n, UNIT, 10n ** 25n * Q128]));
  });

  it("redeems the final shares with outstanding rentals and keeps Linked Exit through reopening", async () => {
    const { core, tokens, create, lens } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    const amount = 100_000n;
    await core.write.supply([ticks[0], amount, true, 0n, deadlines, zeroAddress], { account: alice.account });
    await assert.rejects(
      core.write.withdraw([ticks[0], amount * SHARE_UNIT, true, 0n, 0n, 0n], { account: alice.account }),
    );
    await core.write.use([ticks[0], amount, deadlines, deadlines, zeroAddress], { account: buyer.account });
    await core.write.withdraw([ticks[1], deadlines, true, 0n, 0n, deadlines], { account: alice.account });
    const emptied = await pool(core, ticks);
    assert.equal(emptied.totalShares + emptied.principal0X36 + emptied.principal1X36, 0n);
    assert.deepEqual(await core.read.getEarnPositions([aliceAddress, 0n, 10n]), [{ tickId: ticks[0], linked: true }]);
    assert.equal(
      (await core.read.getEarnPosition([aliceAddress, ticks[0], true])).legs[0].exitPrincipalX36,
      amount * UNIT,
    );
    await core.write.supply([ticks[1], 500n, true, 0n, deadlines, zeroAddress], { account: bob.account });
    await networkHelpers.time.increase(Number(DAY));
    await core.write.close([1n], { account: bob.account });
    const reopened = await pool(core, ticks);
    assert.equal(reopened.principal1X36, 500n * UNIT);
    const exit = await core.read.getEarnPosition([aliceAddress, ticks[0], true]);
    assert.equal(exit.legs[0].exitPrincipalX36, 0n);
    assert.equal(wide(exit.legs[0].exitClaimsX36.quote) / UNIT, amount - amount / 1_000n);
    const before = await tokens[1].read.balanceOf([aliceAddress]);
    const amounts = await lens.read.previewCollect([aliceAddress, ticks[1], true]);
    assert.deepEqual(amounts, [wide(exit.legs[0].exitClaimsX36.quote) / UNIT, 0n, false]);
    await core.write.collect([ticks[1], true], { account: alice.account });
    assert.equal(
      (await tokens[1].read.balanceOf([aliceAddress])) - before,
      wide(exit.legs[0].exitClaimsX36.quote) / UNIT,
    );
    assert.deepEqual(await core.read.getEarnPositions([aliceAddress, 0n, 10n]), []);
  });

  it("settles at most one matured rental from each directional cursor before minting", async () => {
    const { core, create, lens } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    for (const tick of ticks) {
      await core.write.supply([tick, 10_000n, true, 0n, deadlines, zeroAddress], { account: alice.account });
      for (const amount of [1_000n, 2_000n]) {
        await core.write.use([tick, amount, deadlines, deadlines, zeroAddress], { account: buyer.account });
      }
    }
    await networkHelpers.time.increase(Number(DAY));
    assert.equal((await lens.read.previewSupply([ticks[1], 20n, true]))[1], true);
    await core.write.supply([ticks[1], 20n, true, 0n, deadlines, zeroAddress], { account: bob.account });
    for (const tick of ticks) assert.equal((await core.read.getTick([tick])).settleCursor, 1n);
    await assert.rejects(core.read.getPosition([1n]));
    await assert.rejects(core.read.getPosition([3n]));
    assert.equal((await core.read.getPosition([2n])).status, 1);
    assert.equal((await core.read.getPosition([4n])).status, 1);
    assert.equal(wide((await core.read.getEarnPosition([bobAddress, ticks[0], true])).legs[0].outstandingYield), 0n);
  });
  it("aggregates two fractional liabilities before rounding and leaves sub-raw liquidity off the bitmap", async () => {
    const { core, tokens, create, lens } = await networkHelpers.loadFixture(setup);
    const { pair, ticks } = await create();
    await core.write.supply([ticks[0], 1n, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: bob.account });
    await core.write.supply([ticks[0], 2n, true, 0n, deadlines, zeroAddress], { account: alice.account });
    await core.write.swap([ticks[0], 1n, 1n, 1n, deadlines, zeroAddress], { account: buyer.account });
    const destination = await core.read.getTick([ticks[1]]);
    assert.equal(destination.availableSupply, 0n);
    assert.equal(destination.availableX36, (2n * UNIT) / 3n);
    assert.equal(destination.linkedPrincipalX36, destination.availableX36);
    assert.deepEqual(await lens.read.getTicks([pair, 1, 100, 100, 1]), [[], 0, false]);
    assert.equal(wide(await core.read.tokenLiabilityX36([tokens[1].address])), UNIT);
    assert.equal(await core.read.tokenLiability([tokens[1].address]), 1n);
    assert.equal(await tokens[1].read.balanceOf([core.address]), 1n);
    const shares = (await pool(core, ticks)).totalShares;
    await core.write.withdraw([ticks[0], shares, true, 1n, 0n, deadlines], { account: alice.account });
    const linked = await core.read.getEarnPosition([aliceAddress, ticks[0], true]);
    assert.equal(wide(linked.legs[1].exitClaimsX36.asset), destination.availableX36);
    assert.equal((await core.read.getTick([ticks[1]])).availableX36, 0n);
    assert.equal(wide(await core.read.tokenLiabilityX36([tokens[1].address])), UNIT);
  });

  it("pays attributable vested Yield, preserves fractional credit and excludes it from later vesting resets", async () => {
    const { core, create, tokens, lens } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    await core.write.supply([ticks[0], 1_000_000n, true, 0n, deadlines, zeroAddress], { account: alice.account });
    await core.write.use([ticks[0], 800_000n, deadlines, deadlines, zeroAddress], { account: buyer.account });
    await networkHelpers.time.increase(32_123);
    await core.write.repay([1n, maxUint256, deadlines], { account: buyer.account });
    const starting = await core.read.getEarnPosition([aliceAddress, ticks[0], true]);
    const shares = starting.shares / 3n;
    const before = await tokens[0].read.balanceOf([aliceAddress]);
    const preview = await lens.read.previewWithdraw([aliceAddress, ticks[0], shares, true]);
    const hash = await core.write.withdraw([ticks[0], shares, true, 0n, 0n, deadlines], { account: alice.account });
    const elapsed = (await timeOf(hash)) - starting.timestamp;
    const attributable = (wide(starting.legs[0].outstandingYield) * shares) / starting.shares;
    const vested = (attributable * elapsed) / DAY;
    const payment = vested / UNIT;
    assert.ok(vested > 0n && vested % UNIT > 0n);
    assert.equal((await tokens[0].read.balanceOf([aliceAddress])) - before, preview.asset.principalOut + payment);
    const remaining = await core.read.getEarnPosition([aliceAddress, ticks[0], true]);
    assert.equal(remaining.legs[0].vestedCredit, vested % UNIT);
    assert.equal(wide(remaining.legs[0].outstandingYield), wide(starting.legs[0].outstandingYield) - attributable);
    assert.equal(remaining.timestamp, starting.timestamp);
    await core.write.supply([ticks[0], 10n, true, 0n, deadlines, zeroAddress], { account: alice.account });
    const reset = await core.read.getEarnPosition([aliceAddress, ticks[0], true]);
    assert.ok(reset.timestamp > starting.timestamp);
    assert.equal(reset.legs[0].vestedCredit, remaining.legs[0].vestedCredit);
    assert.equal(wide(reset.legs[0].outstandingYield), wide(remaining.legs[0].outstandingYield));
  });
  it("carries Linked rounding through repeated synchronization, partial burns, and reopening", async () => {
    const { core, create } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    const [left, right] = await Promise.all(ticks.map((id) => core.read.getTick([id])));
    const model = new LinkedReference([left.priceX128, right.priceX128]);
    const supply = async (owner: typeof alice, amount: bigint) => {
      const hash = await core.write.supply([ticks[0], amount, true, 0n, deadlines, zeroAddress], {
        account: owner.account,
      });
      model.supply(owner.account.address, 0, amount, await timeOf(hash));
    };
    const check = async () => {
      for (const owner of [aliceAddress, bobAddress]) {
        const expected = model.provider(owner);
        const actual = await core.read.getEarnPosition([owner, ticks[0], true]);
        assert.equal(actual.shares, expected.shares);
        assert.equal(wide(actual.legs[0].outstandingYield), expected.owed[0]);
        assert.equal(actual.legs[0].vestedCredit, expected.credit[0]);
      }
    };
    const fund = async () => {
      const positionId = await core.read.nextPositionId();
      await core.write.use([ticks[0], 10_003n, deadlines, deadlines, zeroAddress], { account: buyer.account });
      const position = await core.read.getPosition([positionId]);
      await networkHelpers.time.increase(1_000);
      const hash = await core.write.repay([positionId, maxUint256, deadlines], { account: buyer.account });
      const gross = ceil(position.fullTermYieldAsset * ((await timeOf(hash)) - position.openedAt), DAY);
      model.fund(0, (gross - gross / 100n) * UNIT);
      await check();
    };
    const burn = async (shares: bigint) => {
      const hash = await core.write.withdraw([ticks[0], shares, true, 0n, 0n, deadlines], {
        account: alice.account,
      });
      model.withdraw(aliceAddress, shares, await timeOf(hash), DAY);
      await check();
    };

    await supply(alice, 1_000_003n);
    await supply(bob, 2_000_003n);
    await fund();
    assert.ok(model.provider(aliceAddress).remainder[0] > 0n);
    await supply(alice, 17n);
    await fund();
    const owned = model.provider(aliceAddress);
    await burn(owned.shares / 3n + 1n);
    assert.ok(owned.remainder[0] > 0n);
    await fund();
    await burn(owned.shares);
    assert.equal(owned.remainder[0], 0n);
    await fund();
    await supply(alice, 29n);
    await check();
    await fund();
  });

  it("uses one registry while isolating Regular and Linked ownership at the same Tick", async () => {
    const { core, lens, create } = await networkHelpers.loadFixture(setup);
    const { ticks } = await create();
    const options = { account: alice.account };
    await assert.rejects(core.write.supply([ticks[0], 10n, false, 11n, deadlines, zeroAddress], options));
    await core.write.supply([ticks[0], 10n, false, 10n, deadlines, zeroAddress], options);
    const regular = await core.read.getEarnPosition([aliceAddress, ticks[0], false]);
    await core.write.supply([ticks[1], 20n, true, 20n * SHARE_UNIT, deadlines, zeroAddress], options);
    const linked = await core.read.getEarnPosition([aliceAddress, ticks[1], true]);
    assert.ok(linked.timestamp > regular.timestamp);
    assert.deepEqual(await core.read.getEarnPositions([aliceAddress, 0n, 10n]), [
      { tickId: ticks[0], linked: false },
      { tickId: ticks[0], linked: true },
    ]);
    await assert.rejects(core.write.withdraw([ticks[0], deadlines, false, 0n, 1n, deadlines], options));
    await assert.rejects(core.write.withdraw([ticks[1], deadlines, true, 0n, 1n, deadlines], options));
    const preview = await lens.read.previewWithdraw([aliceAddress, ticks[1], deadlines, true]);
    assert.equal(preview.asset.principalOut, 20n);
    assert.equal(preview.quote.principalOut, 0n);
    await core.write.withdraw([ticks[1], deadlines, true, 20n, 0n, deadlines], options);
    assert.deepEqual(await core.read.getEarnPositions([aliceAddress, 0n, 10n]), [{ tickId: ticks[0], linked: false }]);
    assert.equal((await core.read.getEarnPosition([aliceAddress, ticks[0], false])).timestamp, regular.timestamp);
    await core.write.withdraw([ticks[0], deadlines, false, 10n, 0n, deadlines], options);
    assert.deepEqual(await core.read.getEarnPositions([aliceAddress, 0n, 10n]), []);
  });
});
