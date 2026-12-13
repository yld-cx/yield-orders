// The reference uses arbitrary-precision rationals and is independent of Solidity's arithmetic.
export class Fraction {
  readonly n: bigint;
  readonly d: bigint;

  constructor(n: bigint, d = 1n) {
    if (d === 0n) throw new RangeError("division by zero");
    let a = n < 0n ? -n : n;
    let b = d < 0n ? -d : d;
    while (b !== 0n) [a, b] = [b, a % b];
    const gcd = d < 0n ? -a : a;
    this.n = n / gcd;
    this.d = d / gcd;
  }

  add(x: Fraction) {
    return new Fraction(this.n * x.d + x.n * this.d, this.d * x.d);
  }
  sub(x: Fraction) {
    return new Fraction(this.n * x.d - x.n * this.d, this.d * x.d);
  }
  mul(x: Fraction) {
    return new Fraction(this.n * x.n, this.d * x.d);
  }
  div(x: Fraction) {
    return new Fraction(this.n * x.d, this.d * x.n);
  }
  floor() {
    return this.n < 0n ? (this.n - this.d + 1n) / this.d : this.n / this.d;
  }
}

export type Direction = 0 | 1;
export type Vector = [Fraction, Fraction];
type Matrix = [Vector, Vector];
export const zero = new Fraction(0n);
const one = new Fraction(1n);
const zeroVector = (): Vector => [zero, zero];
const identity = (): Matrix => [
  [one, zero],
  [zero, one],
];
const zeroMatrix = (): Matrix => [zeroVector(), zeroVector()];
const pick = (direction: Direction): Vector => (direction === 0 ? [one, zero] : [zero, one]);
const dot = (a: Vector, b: Vector): Fraction => a[0].mul(b[0]).add(a[1].mul(b[1]));
const column = (m: Matrix, direction: Direction): Vector => [m[0][direction], m[1][direction]];
const add = (a: Vector, b: Vector): Vector => [a[0].add(b[0]), a[1].add(b[1])];
const subtract = (a: Vector, b: Vector): Vector => [a[0].sub(b[0]), a[1].sub(b[1])];
const scale = (v: Vector, factor: Fraction): Vector => [v[0].mul(factor), v[1].mul(factor)];
const apply = (m: Matrix, v: Vector): Vector => [dot(m[0], v), dot(m[1], v)];
const determinant = (m: Matrix): Fraction => m[0][0].mul(m[1][1]).sub(m[0][1].mul(m[1][0]));

function solve(m: Matrix, p: Vector): Vector {
  const d = determinant(m);
  return [p[0].mul(m[1][1]).sub(p[1].mul(m[0][1])).div(d), m[0][0].mul(p[1]).sub(m[1][0].mul(p[0])).div(d)];
}

type Position = { principal: Vector; yield: Vector };

// The eager model applies each distribution directly to every extant provider.
export class EagerLinked {
  private positions = new Map<string, Position>();

  position(owner: string): Position {
    return this.positions.get(owner) ?? { principal: zeroVector(), yield: zeroVector() };
  }

  supply(owner: string, direction: Direction, amount: Fraction) {
    const p = this.position(owner);
    p.principal = add(p.principal, scale(pick(direction), amount));
    this.positions.set(owner, p);
  }

  withdraw(owner: string, direction: Direction, amount: Fraction) {
    this.position(owner).principal[direction] = this.position(owner).principal[direction].sub(amount);
  }

  fund(direction: Direction, amount: Fraction, aggregate: Fraction) {
    for (const p of this.positions.values()) {
      p.yield[direction] = p.yield[direction].add(p.principal[direction].mul(amount).div(aggregate));
    }
  }

  convert(from: Direction, depleted: Fraction, redirected: Fraction, aggregate: Fraction) {
    const to = from === 0 ? 1 : 0;
    for (const p of this.positions.values()) {
      const owned = p.principal[from];
      p.principal[from] = owned.sub(owned.mul(depleted).div(aggregate));
      p.principal[to] = p.principal[to].add(owned.mul(redirected).div(aggregate));
    }
  }
}

type Boundary = {
  direction: Direction;
  epoch: number;
  product: Fraction;
  gains: Vector;
};
type FinalGeneration = { product: Matrix; sums: Matrix; boundary: Boundary };
type Checkpoint = Position & { product: Matrix; sums: Matrix; generation: number };

// This model evaluates the proposed bridge algebra with no fixed-point truncation.
export class LazyLinked {
  private product = identity();
  private sums = zeroMatrix();
  private boundary: Boundary | undefined;
  private generations: FinalGeneration[] = [];
  private epochEnds: Boundary[] = [];
  private checkpoints = new Map<string, Checkpoint>();
  historicalReads = 0;

  generation() {
    return this.generations.length;
  }
  bridgeEpoch() {
    return this.epochEnds.length;
  }
  currentDeterminant() {
    return determinant(this.product);
  }
  determinantAfterQuantization(precision: bigint) {
    const quantize = (value: Fraction) => new Fraction(value.mul(new Fraction(precision)).floor(), precision);
    return determinant([
      [quantize(this.product[0][0]), quantize(this.product[0][1])],
      [quantize(this.product[1][0]), quantize(this.product[1][1])],
    ]);
  }

  supply(owner: string, direction: Direction, amount: Fraction) {
    this.change(owner, direction, amount);
  }

  withdraw(owner: string, direction: Direction, amount: Fraction) {
    this.change(owner, direction, zero.sub(amount));
  }

  private change(owner: string, direction: Direction, amount: Fraction) {
    const p = this.position(owner);
    const principal = add(p.principal, scale(pick(direction), amount));
    this.checkpoints.set(owner, {
      principal,
      yield: p.yield,
      product: this.product,
      sums: this.sums,
      generation: this.generations.length,
    });
  }

  fund(direction: Direction, amount: Fraction, aggregate: Fraction) {
    const next: Matrix = [...this.sums];
    next[direction] = add(next[direction], scale(this.product[direction], amount.div(aggregate)));
    this.sums = next;
  }

  convert(from: Direction, depleted: Fraction, redirected: Fraction, aggregate: Fraction) {
    const to = from === 0 ? 1 : 0;
    const next: Matrix = [...this.product];
    next[to] = add(next[to], scale(next[from], redirected.div(aggregate)));
    next[from] = scale(next[from], one.sub(depleted.div(aggregate)));
    this.product = next;
    if (depleted.sub(aggregate).n === 0n) this.finalize(to);
  }

  private finalize(direction: Direction) {
    let boundary: Boundary = { direction, epoch: this.epochEnds.length, product: one, gains: zeroVector() };
    if (this.boundary) {
      const entry = this.boundary;
      const h = this.product[direction][entry.direction];
      const k = column(this.sums, entry.direction);
      const product = entry.product.mul(h);
      const gains = add(entry.gains, scale(k, entry.product));
      if (product.n === 0n) {
        this.epochEnds.push({ direction, epoch: entry.epoch, product, gains });
        boundary.epoch++;
      } else {
        boundary = { direction, epoch: entry.epoch, product, gains };
      }
    }
    this.generations.push({ product: this.product, sums: this.sums, boundary });
    this.boundary = boundary;
    this.product = identity();
    this.sums = zeroMatrix();
  }

  position(owner: string): Position {
    this.historicalReads = 0;
    const cp = this.checkpoints.get(owner);
    if (!cp) return { principal: zeroVector(), yield: zeroVector() };
    const basis = solve(cp.product, cp.principal);
    const gainSinceSnapshot = (end: Matrix) =>
      apply([subtract(end[0], cp.sums[0]), subtract(end[1], cp.sums[1])], basis);
    if (cp.generation === this.generations.length) {
      return { principal: apply(this.product, basis), yield: add(cp.yield, gainSinceSnapshot(this.sums)) };
    }

    const final = this.generations[cp.generation];
    this.historicalReads++;
    const entry = final.boundary;
    const current = this.boundary!;
    const carried = dot(final.product[entry.direction], basis);
    const atEntry = add(cp.yield, gainSinceSnapshot(final.sums));
    if (entry.epoch !== current.epoch) {
      const end = this.epochEnds[entry.epoch];
      this.historicalReads++;
      const historic = scale(subtract(end.gains, entry.gains), carried.div(entry.product));
      return { principal: zeroVector(), yield: add(atEntry, historic) };
    }
    const ratio = carried.div(entry.product);
    const historic = scale(subtract(current.gains, entry.gains), ratio);
    const anchor = scale(pick(current.direction), ratio.mul(current.product));
    return { principal: apply(this.product, anchor), yield: add(add(atEntry, historic), apply(this.sums, anchor)) };
  }
}
