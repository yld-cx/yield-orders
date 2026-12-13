import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EagerLinked, Fraction, LazyLinked, type Direction } from "./helpers/matrix-reference.js";

describe("Matrix Product-Sum exact reference", () => {
  const f = (n: bigint, d = 1n) => new Fraction(n, d);
  const owners = ["stale", "active", "new"];

  function setup() {
    const eager = new EagerLinked();
    const lazy = new LazyLinked();
    const models = [eager, lazy];
    const compare = () => {
      for (const owner of owners) assert.deepEqual(lazy.position(owner), eager.position(owner), owner);
    };
    const total = (direction: Direction) =>
      owners.reduce((sum, owner) => sum.add(eager.position(owner).principal[direction]), f(0n));
    const convert = (direction: Direction, change: Fraction, proceeds: Fraction) => {
      const aggregate = total(direction);
      for (const model of models) model.convert(direction, change, proceeds, aggregate);
    };
    const fund = (direction: Direction, amount: bigint) => {
      const aggregate = total(direction);
      for (const model of models) model.fund(direction, f(amount), aggregate);
    };
    const supply = (owner: string, direction: Direction, amount: bigint) => {
      for (const model of models) model.supply(owner, direction, f(amount));
    };
    const withdraw = (owner: string, direction: Direction, amount: Fraction) => {
      for (const model of models) model.withdraw(owner, direction, amount);
    };
    return { lazy, eager, compare, total, convert, fund, supply, withdraw };
  }

  it("matches direct ownership updates through partial conversions, funding, supply and withdrawal", () => {
    const { compare, total, convert, fund, supply, withdraw, eager } = setup();
    supply("stale", 0, 10n ** 28n);
    supply("active", 1, 200_000n);
    for (let i = 0; i < 32; ++i) {
      const direction = (i % 2) as Direction;
      fund(direction, 101n + BigInt(i));
      const change = total(direction).mul(f(BigInt(i + 1), 91n));
      convert(direction, change, direction === 0 ? change.div(f(10n ** 11n)) : change.mul(f(10n ** 11n)));
      supply("new", direction, BigInt(i + 10));
      withdraw("active", direction, eager.position("active").principal[direction].mul(f(1n, 3n)));
      compare();
    }
  });

  it("bridges hundreds of singular generations with at most two historical reads", () => {
    const { compare, total, convert, fund, supply, withdraw, lazy, eager } = setup();
    supply("stale", 0, 23n);
    supply("active", 1, 71n);
    for (let i = 0; i < 160; ++i) {
      const direction = (i % 2) as Direction;
      supply("new", direction, 7n);
      fund(direction, 8n);
      convert(direction, total(direction), total(direction).mul(i < 80 ? f(7n, 6n) : f(2n, 3n)));
      withdraw("active", direction === 0 ? 1 : 0, f(0n));
    }
    compare();
    assert.equal(lazy.generation(), 160);
    assert.ok(lazy.historicalReads <= 2);

    // All continuing old principal is in side 0. Side 1 gets new ownership
    // before side 0 is extinguished with zero proceeds.
    supply("new", 1, 91n);
    fund(0, 17n);
    convert(0, total(0), f(0n));
    assert.equal(lazy.bridgeEpoch(), 1);
    assert.equal(lazy.position("stale").principal[1].n, 0n);
    assert.equal(lazy.historicalReads, 2);
    assert.ok(eager.position("stale").yield.every((gain) => gain.n > 0n));
    supply("active", 0, 6n);
    fund(1, 31n);
    convert(1, total(1), f(157n));
    compare();
  });

  it("retains valuable ownership even when a dense X36 product cannot resolve its determinant", () => {
    const { lazy, total, convert, fund, supply, compare } = setup();
    supply("stale", 0, 10n ** 18n);
    supply("active", 1, 10n ** 18n);
    const gridMultiplier = f(10001n ** 100n, 10000n ** 100n);
    for (let i = 0; i < 88; ++i) {
      const direction = (i % 2) as Direction;
      const change = total(direction).mul(f(99n, 100n)).floor();
      const quote = direction === 0 ? change : -f(-change).mul(gridMultiplier).floor();
      convert(direction, f(change), f(quote - quote / 10_000n));
    }
    const det = lazy.currentDeterminant();
    assert.ok(det.n > 0n);
    assert.equal(det.mul(f(10n ** 36n)).floor(), 0n);
    assert.ok(lazy.determinantAfterQuantization(10n ** 36n).n < 0n);
    assert.equal(lazy.generation(), 0);
    supply("new", 1, 10n ** 18n);
    fund(1, 10_001n);
    compare();
    assert.ok(lazy.position("stale").principal[0].add(lazy.position("stale").principal[1]).floor() > 10n ** 17n);
  });

  it("conserves mixed principal and gross Quote under exact pro-rata splitting", () => {
    const split = (assetAmounts: bigint[]) => {
      let linked = f(3n);
      let regular = f(20n);
      let linkedQuote = f(0n);
      let regularQuote = f(0n);
      for (const raw of assetAmounts) {
        const sold = f(raw);
        const grossQuote = sold.mul(f(7n));
        const linkedSold = sold.mul(linked).div(linked.add(regular));
        const regularSold = sold.sub(linkedSold);
        const proceeds = grossQuote.mul(linkedSold).div(sold);
        linked = linked.sub(linkedSold);
        regular = regular.sub(regularSold);
        linkedQuote = linkedQuote.add(proceeds);
        regularQuote = regularQuote.add(grossQuote.sub(proceeds));
      }
      return { linked, regular, linkedQuote, regularQuote };
    };

    // At an integral price, the same principal and Quote totals are split across
    // the two domains regardless of transaction size in the exact model.
    const result = split([17n]);
    assert.deepEqual(result, split(Array<bigint>(17).fill(1n)));
    assert.deepEqual(result.linked.add(result.regular), f(6n));
    assert.deepEqual(result.linkedQuote.add(result.regularQuote), f(119n));
    assert.deepEqual(result.linkedQuote, f(357n, 23n));
  });
});
