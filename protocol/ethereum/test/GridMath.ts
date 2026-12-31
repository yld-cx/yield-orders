import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fixture, TERM, U } from "./fixture.js";

const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const Q = 1n << 240n;

// Continued fractions find the least denominator of a rational in the closed interval.
function leastDenominator(lo: bigint, ld: bigint, hi: bigint, hd: bigint): bigint {
  let prev = 1n;
  let denom = 0n;
  for (;;) {
    const integer = ceil(lo, ld);
    if (integer <= hi / hd) return prev + integer * denom;
    const floor = lo / ld;
    [prev, denom] = [denom, prev + floor * denom];
    [lo, ld, hi, hd] = [hd, hi - floor * hd, ld, lo - floor * ld];
  }
}

describe("Price and settlement indexes", () => {
  it("certifies the directed price rounds raw Quote exactly across all grid ticks", () => {
    const solidity = readFileSync(new URL("../contracts/libraries/YieldMath.sol", import.meta.url), "utf8");
    const constants = [...solidity.matchAll(/return \((0x[0-9a-f]+), (\d+)\);/g)].map(
      (match) => [BigInt(match[1]), BigInt(match[2])] as const,
    );
    assert.equal(constants.length, 20);
    for (const [i, [factor, power]] of constants.entries()) {
      const term = 1n << BigInt(i);
      assert.equal(((10001n ** term) << (240n - power)) / 10000n ** term, factor);
    }
    const amountCap = 10n ** 30n;
    assert.ok(10001n ** 690800n <= amountCap * 10000n ** 690800n);
    assert.ok(10001n ** 690900n > amountCap * 10000n ** 690900n);
    for (let tick = 100; tick <= 887200; tick += 100) {
      let lo = Q;
      let hi = Q;
      let lowerPower = 0n;
      let upperPower = 0n;
      for (let bits = tick, i = 0; bits !== 0; bits >>= 1, i++) {
        if ((bits & 1) === 0) continue;
        const [factor, exponent] = constants[i];
        lo = (lo * factor) / Q;
        hi = ceil(hi * (factor + 1n), Q);
        lowerPower += exponent;
        upperPower += exponent;
        if (lo >= 2n * Q) {
          lo >>= 1n;
          lowerPower++;
        }
        if (hi >= 2n * Q) {
          hi = ceil(hi, 2n);
          upperPower++;
        }
      }
      const lowerDivisor = 1n << (240n - lowerPower);
      const upperDivisor = 1n << (240n - upperPower);
      // Both sides of an admitted fill are capped. This tightens the denominator
      // bound at high prices, where a raw Quote unit is smallest relative to price.
      const positiveAssetCap = (amountCap * lowerDivisor) / lo;
      assert.ok(leastDenominator(lo, lowerDivisor, hi, upperDivisor) > positiveAssetCap, `ask at ${tick}`);
      const invertedLower = ceil(Q * Q, hi) - 1n;
      const invertedUpper = ceil(Q * Q, lo);
      assert.ok(
        leastDenominator(invertedLower, Q << upperPower, invertedUpper, Q << lowerPower) > amountCap,
        `reciprocal at ${tick}`,
      );
    }
  });

  it("matches the Solidity directed Quote and integrated Yield against bigint reference values", async () => {
    const f = await fixture();
    const grid = await f.viem.deployContract("GridHarness");
    for (const tick of [-887200, -512300, -100, 0, 100, 512300, 887200]) {
      const term = BigInt(Math.abs(tick));
      const n = (tick >= 0 ? 10001n : 10000n) ** term;
      const d = (tick >= 0 ? 10000n : 10001n) ** term;
      for (const amount of [1n, 123_456_789n, 10n ** 30n]) {
        assert.equal(await grid.read.quote([tick, amount]), ceil(amount * n, d));
      }
    }
    assert.ok((await grid.read.quote([690800, 1n])) <= 10n ** 30n);
    assert.ok((await grid.read.quote([690900, 1n])) > 10n ** 30n);
    assert.equal(await grid.read.fullYield([0n, 144_000n * U, 48_000n, 1000n]), 49n);
    for (const [working, total, asset, distance] of [
      [0n, 144_000n * U - 1n, 48_000n, 1000n],
      [0n, 144_000n * U + 1n, 48_000n, 1000n],
      [10n ** 66n - U, 10n ** 66n, 1n, 100n],
      [1n, 10n ** 66n, 10n ** 30n - 1n, 100n],
      [0n, 10n ** 66n, 10n ** 30n, 1_381_600n],
    ]) {
      const ending = working + asset * U;
      const base = 4n * (1000n + distance) * total ** 3n;
      const cubic = (working + ending) * (working ** 2n + ending ** 2n);
      assert.equal(
        await grid.read.fullYield([working, total, asset, distance]),
        ceil(7n * asset * (base + 99_000n * cubic), 10_000n * base),
      );
    }
    for (let i = 1n; i <= 80n; i++) {
      const total = 31_000_000_000_000n + i * 9876543n;
      const working = i * 123456789012n;
      const asset = i * 987654321n;
      const distance = i * 100n;
      const base = 4n * (1000n + distance) * total ** 3n;
      const premium = 99000n * ((working + asset) ** 4n - working ** 4n);
      const exact = ceil(7n * (base * asset + premium), 10000n * base);
      assert.equal(await grid.read.fullYield([working * U, total * U, asset, distance]), exact);
    }
  });

  it("matches 1,024 sparse maturities, partial repayment, repeated sync and parity reuse", async (t) => {
    const f = await fixture();
    const grid = await f.viem.deployContract("GridHarness");
    const first = 4n * TERM - 5000n;
    const step = 9n as const;
    const batch = 32n;
    const dates: { end: bigint; asset: bigint; quote: bigint }[] = [];
    let maxGas = 0n;
    for (let i = 0n; i < 32n; ++i) {
      const start = first + i * batch * step;
      const hash = await grid.write.insert([start, step, batch]);
      const { gasUsed } = await f.publicClient.waitForTransactionReceipt({ hash });
      if (gasUsed > maxGas) maxGas = gasUsed;
      for (let j = 0n; j < batch; ++j) dates.push({ end: start + j * step, asset: j + 1n, quote: 2n * j + 3n });
    }
    const changed = dates[514];
    await grid.write.remove([changed.end, 1n, 2n]);
    changed.asset -= 1n;
    changed.quote -= 2n;
    let last = 0n;
    for (const now of [first - 1n, first, dates[514].end - 1n, dates[514].end, 4n * TERM, 5n * TERM]) {
      if (now < last) continue;
      const due = dates.filter((entry) => entry.end <= now && entry.end > last);
      assert.deepEqual(await grid.read.due([now]), [
        due.reduce((sum, e) => sum + e.asset, 0n),
        due.reduce((sum, e) => sum + e.quote, 0n),
      ]);
      await grid.write.sync([now]);
      assert.deepEqual(await grid.read.due([now]), [0n, 0n]);
      last = now;
    }
    const later = 12n * TERM + 11n;
    await grid.write.insert([later, 1n, 1n]);
    assert.deepEqual(await grid.read.due([later - 1n]), [0n, 0n]);
    assert.deepEqual(await grid.read.due([later]), [1n, 3n]);
    t.diagnostic(`Largest 32-maturity insertion batch: ${maxGas} gas`);
  });

  it("matches canonical FIFO lower-bound interpolation with a linear reference", async () => {
    const f = await fixture();
    const grid = await f.viem.deployContract("GridHarness");
    const records: { width: bigint; streams: bigint[] }[] = [];
    for (let i = 0n; i < 1024n; i += 32n) {
      await grid.write.append([32n, i]);
      for (let n = i; n < i + 32n; n++) records.push({ width: 10n + (n % 17n), streams: [n % 11n, n % 13n, n % 7n] });
    }
    const coordinates = [0n, 1n, 10n, 11n, 900n, 905n, 1980n, 15_455n];
    coordinates.push(records.reduce((sum, r) => sum + r.width, 0n));
    for (const coordinate of coordinates) {
      let remaining = coordinate;
      const expected = [0n, 0n, 0n];
      for (const r of records) {
        const used = remaining < r.width ? remaining : r.width;
        for (let i = 0; i < 3; i++) expected[i] += (r.streams[i] * used) / r.width;
        remaining -= used;
        if (remaining === 0n) break;
      }
      const result = await grid.read.prefix([coordinate]);
      assert.deepEqual([result.asset.lo, result.quote.lo, result.yieldAmount.lo], expected);
    }
  });
});
