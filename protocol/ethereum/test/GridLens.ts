import { directionalEarn, tickAmounts } from "./helpers/positions.js";
import { deployCore } from "./helpers/deploy.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import type {} from "../artifacts/contracts/periphery/YieldOrdersLens.sol/artifacts.js";
import { encodeAbiParameters, getAddress, keccak256, maxUint256, zeroAddress } from "viem";

describe("Pair grid, bitmap and Lens", async () => {
  const { viem, networkHelpers } = await network.create();
  const client = await viem.getPublicClient();
  const [fee, maker, taker] = await viem.getWalletClients();

  async function setup() {
    const a = await viem.deployContract("MockERC20", ["A", "A", 18]);
    const b = await viem.deployContract("MockERC20", ["B", "B", 6]);
    const tokens = [a, b].sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
    const [token0, token1] = tokens;
    const core = await deployCore(viem, fee.account.address);
    const lens = await viem.deployContract("YieldOrdersLens", [core.address]);
    const createPair = async (days: bigint) => {
      const args = [token1.address, token0.address, 100, days] as const;
      const [pairId] = await core.read.getPair(args);
      await core.write.createPair(args);
      const encoded = encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "uint16" }, { type: "uint64" }],
        [token0.address, token1.address, 100, days],
      );
      assert.equal(pairId, BigInt(keccak256(encoded)));
      return pairId;
    };
    const pair = await createPair(1n);
    const createTick = async (id: bigint, dir: number, price: number) => {
      const args = [id, dir, price] as const;
      const { result } = await core.simulate.createTick(args);
      const encoded = encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }, { type: "int32" }], args);
      assert.equal(result, BigInt(keccak256(encoded)));
      await core.write.createTick(args);
      return result;
    };
    for (const token of tokens) {
      for (const user of [maker, taker]) {
        await token.write.mint([user.account.address, 10n ** 25n]);
        await token.write.approve([core.address, maxUint256], { account: user.account });
      }
    }
    const supply = async (id: bigint, amount = 100_000n) =>
      core.write.supply([id, amount, false, 0n, (1n << 256n) - 1n, zeroAddress], { account: maker.account });
    return { core, lens, tokens, pair, createPair, createTick, supply };
  }

  it("uses aligned prices and isolates immutable markets by duration", async () => {
    const { core, lens, pair, tokens, createPair, createTick } = await networkHelpers.loadFixture(setup);
    const market2 = await createPair(2n);
    const [token0, token1] = tokens;
    assert.notEqual(pair, market2);
    assert.deepEqual(await core.read.pairs([pair]), [
      getAddress(token0.address),
      getAddress(token1.address),
      100,
      1n,
      true,
      0n,
    ]);
    await assert.rejects(core.write.createPair([token0.address, token1.address, 50, 1n]), /InvalidInput/);
    await assert.rejects(core.write.createPair([token0.address, token1.address, 100, 0n]), /InvalidInput/);
    await assert.rejects(core.write.createPair([token0.address, token1.address, 100, 1n]), /AlreadyExists/);
    for (const [direction, tick] of [
      [0, 1],
      [1, -101],
      [2, 0],
      [0, -887300],
      [1, 887300],
    ]) {
      await assert.rejects(core.write.createTick([pair, direction, tick]), /InvalidInput/);
    }
    const a = await createTick(pair, 0, -887200);
    const b = await createTick(market2, 0, -887200);
    assert.notEqual(a, b);
    assert.equal((await core.read.getTick([b])).durationDays, 2n);
    assert.deepEqual(await lens.read.getReference([pair]), [0, 0, false, false]);
    assert.deepEqual(await lens.read.getReference([0n]), [0, 0, false, false]);
  });

  it("matches an independent enumeration at signed word boundaries and through pagination", async () => {
    const { core, lens, pair, createTick, supply } = await networkHelpers.loadFixture(setup);
    const prices = [-887200, -25600, -100, 0, 25500, 25600, 887200];
    const expected = new Map<number, bigint>();
    for (const price of prices) {
      const id = await createTick(pair, 0, price);
      await supply(id, BigInt(prices.indexOf(price) + 1));
      expected.set(price, BigInt(prices.indexOf(price) + 1));
    }
    const opposite = await createTick(pair, 1, -887200);
    await supply(opposite);

    let expectedSummary = 1n << 70n;
    for (const word of [-35, -1, 0, 1, 34]) {
      let leaf = 0n;
      for (const price of prices) {
        const compressed = price / 100;
        if (Math.floor(compressed / 256) === word) leaf |= 1n << BigInt(compressed - word * 256);
      }
      assert.equal(await core.read.tickBitmap([pair, 0, word]), leaf);
      if (leaf !== 0n) expectedSummary |= 1n << BigInt(35 + word);
    }
    assert.equal((await core.read.pairs([pair]))[5], expectedSummary);
    assert.deepEqual(await lens.read.getReference([pair]), [887200, -887200, true, true]);
    const crossed = await lens.read.getMarket([pair, 50, 8]);
    assert.ok(crossed.crossed);
    assert.equal(crossed.hasReference, false);
    assert.equal(crossed.asks.ticks.length, 0);

    const discovered = [];
    let from = -25601;
    for (;;) {
      const [levels, next, hasMore] = await lens.read.getTicks([pair, 0, from, 25601, 2]);
      discovered.push(...levels.map((level) => [level.priceTick, level.availableSupply]));
      if (!hasMore) break;
      from = next;
    }
    assert.deepEqual(
      discovered,
      [...expected].filter(([price]) => price >= -25601 && price <= 25601),
    );
    assert.deepEqual(await lens.read.getTicks([pair, 0, -101, -99, 1]), [
      [
        {
          priceTick: -100,
          availableSupply: 3n,
          workingSupply: 0n,
          availableX36: 3n * 10n ** 36n,
          exitWorkingX36: 0n,
          linkedPrincipalX36: 0n,
          regularPrincipalX36: 3n * 10n ** 36n,
        },
      ],
      0,
      false,
    ]);
    assert.deepEqual(await lens.read.getTicks([pair, 0, -99, -1, 1]), [[], 0, false]);
    await assert.rejects(lens.read.getTicks([pair, 0, 0, 1, 0]), /InvalidInput/);
    await assert.rejects(lens.read.getTicks([pair, 2, 0, 1, 1]), /InvalidInput/);
    await assert.rejects(lens.read.getTicks([pair, 0, 1, 0, 1]), /InvalidInput/);
    await assert.rejects(lens.read.getMarkets([Array(17).fill(pair), 1, 1]), /InvalidInput/);
    await assert.rejects(lens.read.getMarkets([Array(3).fill(pair), 1, 64]), /InvalidInput/);
  });

  it("maintains zero crossings across shared Available moves and reports owner positions", async () => {
    const { core, lens, pair, createTick, supply } = await networkHelpers.loadFixture(setup);
    const ask = await createTick(pair, 0, 100);
    const bid = await createTick(pair, 1, 0);
    const summary = async () => (await core.read.pairs([pair]))[5];
    const direction0Word0 = 1n << 35n;
    const direction1Word0 = 1n << 105n;

    await supply(ask);
    await supply(bid);
    assert.equal(await summary(), direction0Word0 | direction1Word0);
    const [book] = await lens.read.getMarkets([[pair], 1, 2]);
    assert.equal(book.referenceTickX2, 100);
    assert.ok(book.hasReference);
    assert.equal(book.asks.ticks[0].priceTick, 100);
    assert.equal(book.bids.ticks[0].priceTick, 0);

    await core.write.use([ask, 100_000n, maxUint256, maxUint256, zeroAddress], { account: taker.account });
    assert.equal(await summary(), direction1Word0);
    assert.equal((await lens.read.getMarket([pair, 10, 2])).hasAsk, false);
    const terms = await lens.read.getPortfolio([taker.account.address, 0n, 1]);
    assert.equal(terms.terms[0].positionId, 1n);
    assert.equal(terms.terms[0].position.tickId, ask);

    await core.write.repay([1n, maxUint256, maxUint256], { account: taker.account });
    assert.equal(await summary(), direction0Word0 | direction1Word0);
    assert.equal(await core.read.tickBitmap([pair, 0, 0]), 2n);

    await assert.rejects(
      core.write.swap([bid, 100_000n, maxUint256, 100_000n, maxUint256, zeroAddress], { account: taker.account }),
      /Slippage/,
    );
    assert.equal(await summary(), direction0Word0 | direction1Word0);
    await core.write.swap([bid, 100_000n, maxUint256, 99_900n, maxUint256, zeroAddress], { account: taker.account });
    assert.equal(await summary(), direction0Word0);

    const earn = await lens.read.getPortfolio([maker.account.address, 0n, 1]);
    assert.ok(earn.hasMore);
    assert.equal((await lens.read.getPortfolio([maker.account.address, 1n, 1])).earn.length, 1);
    await core.write.withdraw([ask, 100_000n, false, 100_000n, 0n, maxUint256], { account: maker.account });
    assert.equal(await summary(), 0n);
    const after = await lens.read.getPortfolio([maker.account.address, 0n, 1]);
    assert.equal(after.earn[0].provider.tickId, ask);
    assert.equal(after.earn[0].position.legs[0].principalX36, 0n);
    assert.equal(after.hasMore, true);
    assert.equal((await lens.read.getPortfolio([maker.account.address, 1n, 1])).earn[0].provider.tickId, bid);
    assert.deepEqual(await lens.read.getPortfolio([taker.account.address, 0n, 1]), {
      earn: [],
      terms: [],
      hasMore: false,
    });
  });

  it("reconciles bitmap leaves and summaries against enumeration after seeded actions", async () => {
    const { core, pair, createPair, createTick, supply } = await networkHelpers.loadFixture(setup);
    const second = await createPair(2n);
    const ticks: { market: bigint; dir: number; price: number; id: bigint }[] = [];
    for (const market of [pair, second]) {
      for (const dir of [0, 1]) {
        for (const price of [-25600, 0, 25600]) {
          ticks.push({ market, dir, price, id: await createTick(market, dir, price) });
        }
      }
    }

    const verifyBitmap = async () => {
      for (const market of [pair, second]) {
        let summary = 0n;
        for (const dir of [0, 1]) {
          for (const word of [-1, 0, 1]) {
            let expected = 0n;
            for (const tick of ticks) {
              if (tick.market !== market || tick.dir !== dir || Math.floor(tick.price / 25600) !== word) continue;
              const q = tickAmounts(await core.read.getTick([tick.id]));
              if (q.availableSupply !== 0n) expected |= 1n << BigInt(tick.price / 100 - word * 256);
            }
            assert.equal(await core.read.tickBitmap([market, dir, word]), expected);
            if (expected !== 0n) summary |= 1n << BigInt(dir * 70 + word + 35);
          }
        }
        assert.equal((await core.read.pairs([market]))[5], summary);
      }
    };

    let seed = 0x7bb42cf8;
    for (let i = 0; i < 48; ++i) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const { id } = ticks[(seed >>> 4) % ticks.length];
      const q = tickAmounts(await core.read.getTick([id]));
      const action = (seed >>> 11) % 8;
      if (action < 2) await supply(id, BigInt(1 + (seed % 2000)));
      if (action === 2 && q.availableSupply > 0n) {
        await core.write.swap([id, q.availableSupply, maxUint256, 0n, maxUint256, zeroAddress], {
          account: taker.account,
        });
      }
      if (action === 3 && q.availableSupply > 0n) {
        await core.write.use([id, q.availableSupply, maxUint256, maxUint256, zeroAddress], { account: taker.account });
      }
      if (action === 4) {
        const [positionId] = await core.read.getUsePositions([taker.account.address, 0n, 1n]);
        if (positionId !== undefined) {
          const term = await core.read.getPosition([positionId]);
          if (term.maturity > (await client.getBlock()).timestamp + 1n)
            await core.write.repay([positionId, maxUint256, maxUint256], { account: taker.account });
          else {
            if (term.maturity > (await client.getBlock()).timestamp)
              await networkHelpers.time.increaseTo(term.maturity);
            await core.write.close([positionId]);
          }
        }
      }
      if (action === 5 && (await directionalEarn(core, client, maker.account.address, id)).activePrincipal > 0n) {
        await core.write.withdraw([id, 1n, false, 0n, 0n, maxUint256], { account: maker.account });
      }
      if (action === 6) await core.write.collect([id, false], { account: maker.account });
      if (action === 7) {
        await networkHelpers.time.increase(60_000);
        await core.write.settle([id]);
      }
      await verifyBitmap();
    }
  });
});
