import assert from "node:assert/strict";
import { it } from "node:test";
import { network } from "hardhat";

const P = 10n ** 66n;
const minProduct = 10n ** 57n;
const factor = 10n ** 9n;
const word = 1n << 256n;
const split = (n: bigint) => ({ hi: n / word, lo: n % word });

it("matches independent rational floors for maximal depletion and historical Limit gain sums", async () => {
  const { viem } = await network.create();
  const math = await viem.deployContract("ProductSumMathHarness");
  type GainDeltas = NonNullable<Parameters<typeof math.read.gain>[0]>[3];
  const gainDeltas = (deltas: bigint[]) => {
    assert.equal(deltas.length, 19);
    return deltas.map(split) as unknown as GainDeltas;
  };
  for (const product of [minProduct, minProduct + 1n, P]) {
    const residuals = [P - 1n, P / 2n, 1n];
    for (let distance = 1n; distance <= 8n; ++distance) {
      residuals.push(P / factor ** distance, P / factor ** distance + 1n);
    }
    for (const after of new Set(residuals.filter((amount) => amount > 0n))) {
      const expected = Array.from({ length: 9 }, (_, i) => (product * after * factor ** BigInt(i)) / P);
      const jump = expected.findIndex((value) => value >= minProduct);
      assert.ok(jump >= 0);
      assert.deepEqual(await math.read.depletedProduct([product, P, after]), [expected[jump], BigInt(jump)]);
    }
  }
  assert.equal((await math.read.depletedProduct([minProduct, P, 1n]))[1], 8n);
  for (const distance of [0n, 1n, 7n, 8n, 9n, 18n, 10n ** 40n]) {
    const expected = distance <= 9n ? (P * P) / (minProduct * factor ** distance) : 0n;
    assert.equal(await math.read.principal([P, minProduct, P, distance]), expected);
  }

  const lifetimeSum = ((1n << 128n) - 1n) * (10n ** 30n + 1n) * P;
  assert.ok(lifetimeSum < 1n << 448n);
  assert.ok(P * lifetimeSum < 1n << 668n && P * lifetimeSum >= 1n << 512n);
  assert.ok(10n ** 9n * lifetimeSum < factor ** 19n);
  for (const initial of [1n, 10n ** 44n + 17n, P]) {
    for (const span of [0, 1, 3, 8, 18]) {
      const deltas = Array.from({ length: 19 }, (_, i) => (i % 3 === 1 ? 0n : lifetimeSum / BigInt(i + 1)));
      const numerator = deltas
        .slice(0, span + 1)
        .reduce((sum, delta, i) => sum + initial * delta * factor ** BigInt(span - i), 0n);
      const exact = numerator / (minProduct * factor ** BigInt(span));
      assert.deepEqual(await math.read.gain([initial, minProduct, BigInt(span), gainDeltas(deltas)]), split(exact));
    }
  }

  // Flooring independently by scale would lose this combined quantum.
  const deltas = [minProduct - 1n, factor, ...new Array<bigint>(17).fill(0n)];
  assert.deepEqual(await math.read.gain([1n, minProduct, 1n, gainDeltas(deltas)]), split(1n));
});
