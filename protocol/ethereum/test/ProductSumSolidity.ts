import type {} from "../artifacts/contracts/test/ProductSumHarness.sol/artifacts.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";

const F = 10n ** 9n;

const U256 = (1n << 256n) - 1n;

// A single rational floor, independent of the Solidity carry recurrence.
function oracle(initial: bigint, product: bigint, span: number, deltas: bigint[]): bigint {
  const denominator = product * F ** BigInt(span);
  const numerator = deltas.slice(0, span + 1).reduce((sum, delta, i) => sum + delta * F ** BigInt(span - i), 0n);
  return (initial * numerator) / denominator;
}

const limbs = (value: bigint) => ({ hi: value >> 256n, lo: value & U256 });
const wide = ({ hi, lo }: ReturnType<typeof limbs>) => (hi << 256n) + lo;

describe("compiled Solidity Product-Sum differential", async () => {
  const { viem } = await network.create();
  it("propagates high-limb carries and borrows at Uint512 boundaries", async () => {
    const harness = await viem.deployContract("ProductSumHarness");
    assert.deepEqual(await harness.read.add512([5n, U256, 0n, 1n]), [6n, 0n]);
    assert.deepEqual(await harness.read.sub512([5n, 0n, 4n, 1n]), [0n, U256]);
    assert.deepEqual(await harness.read.sub512([U256, 0n, 0n, U256]), [U256 - 1n, 1n]);
    await assert.rejects(harness.read.add512([U256, U256, 0n, 1n]));
    await assert.rejects(harness.read.sub512([0n, 0n, 0n, 1n]));
  });
  it("matches 1,152 deterministic rational vectors across nineteen scales and three limbs", async () => {
    const harness = await viem.deployContract("ProductSumHarness");
    let seed = 0x8873a7d4n;
    const mask = (1n << 512n) - 1n;
    const draw = () => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & mask;
      return seed;
    };
    let highLimb = false;
    let skipped = false;
    for (let vector = 0; vector < 1152; vector++) {
      const span = vector % 19;
      const product = [10n ** 57n, 10n ** 61n, 10n ** 66n][vector % 3];
      const initial = 1n + (draw() % 10n ** 66n);
      const deltas = Array.from({ length: 19 }, (_, i) => {
        if (i > span || (i < span && vector % 4 === 0 && i % 2 === 1)) return 0n;
        const cumulativeGain = 10n ** 66n * ((1n << 65n) - 1n);
        const scaleBound = (cumulativeGain * product * F ** BigInt(i)) / initial;
        const sumBound = 10n ** 132n * ((1n << 65n) - 1n);
        return draw() % (scaleBound < sumBound ? scaleBound : sumBound);
      });
      const expected = oracle(initial, product, span, deltas);
      const wideDeltas = deltas.map(limbs) as unknown as Parameters<typeof harness.read.accruedGainX36>[0][3];
      const actual = await harness.read.accruedGainX36([initial, product, BigInt(span), wideDeltas]);
      assert.equal(wide(actual), expected, `vector ${vector}, span ${span}`);
      highLimb ||= deltas.some((delta) => initial * delta > mask);
      skipped ||= span > 1 && deltas.slice(1, span).some((delta) => delta === 0n);
    }
    assert.ok(highLimb && skipped);
  });

  it("carries Linked rounding through repeated checkpoints and share changes", async () => {
    const harness = await viem.deployContract("ProductSumHarness");
    const unit = 10n ** 36n;
    const maxShares = 10n ** 48n;
    let sum = 0n;
    let checkpoint = 0n;
    let exact = 0n;
    let claims = 0n;
    let remainder = 0n;
    for (const [shares, totalShares, funding] of [
      [1n, maxShares, 1n],
      [1n, 3n, 7n],
      [2n, 3n, 3n],
      [1n, 3n, 1n],
      [maxShares, maxShares, 10n ** 66n],
      [1n, 1n, 10n ** 66n],
    ]) {
      const expectedDelta = (funding * unit) / totalShares;
      const delta = await harness.read.fundShares([funding, totalShares]);
      assert.equal(wide(delta), expectedDelta);
      sum += wide(delta);
      exact += shares * expectedDelta;
      const [claim, dust] = await harness.read.accrueShares([shares, limbs(sum), limbs(checkpoint), remainder]);
      checkpoint = sum;
      claims += wide(claim);
      remainder = dust;
      assert.equal(claims, exact / unit);
      assert.equal(remainder, exact % unit);
    }
    const empty = await harness.read.accrueShares([0n, limbs(sum), limbs(checkpoint), remainder]);
    assert.deepEqual(empty, [limbs(0n), 0n]);
    const reopened = await harness.read.accrueShares([1n, limbs(sum), limbs(sum), empty[1]]);
    assert.deepEqual(reopened, [limbs(0n), 0n]);
  });

  it("preserves wide Linked claims and checkpoint carry at lifetime funding bounds", async () => {
    const harness = await viem.deployContract("ProductSumHarness");
    const unit = 10n ** 36n;
    const maximumEvents = (1n << 64n) - 1n;
    const totalFunded = maximumEvents * 10n ** 66n;
    for (const shares of [1n, 10n ** 48n]) {
      const delta = await harness.read.fundShares([10n ** 66n, shares]);
      const sum = wide(delta) * maximumEvents;
      const [owed, remainder] = await harness.read.accrueShares([shares, limbs(sum), limbs(0n), unit - 1n]);
      assert.equal(wide(owed), totalFunded);
      assert.equal(remainder, unit - 1n);
      assert.ok(owed.hi > 0n);
    }
  });

  it("matches full-width division at one-limb and two-limb divisor boundaries", async () => {
    const harness = await viem.deployContract("ProductSumHarness");
    let seed = 0xc13fa9a902a6328fn;
    const mask = (1n << 512n) - 1n;
    const draw = () => {
      seed = (seed * 0x5851f42d4c957f2dn + 0x14057b7ef767814fn) & mask;
      return seed;
    };
    for (let i = 0; i < 256; ++i) {
      const denominator = 1n + (draw() >> BigInt(i));
      const cap = mask / denominator < U256 ? mask / denominator : U256;
      const q = draw() % cap;
      const numerator = q * denominator + (draw() % denominator);
      assert.equal(await harness.read.divide512([limbs(numerator), limbs(denominator)]), q);
    }
  });
});
