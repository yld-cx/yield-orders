export const UNIT = 10n ** 36n;
export const Q128 = 1n << 128n;
export const MAX_AMOUNT = 10n ** 30n;
export const SHARE_UNIT = 10n ** 18n;
export type Direction = 0 | 1;
export const other = (direction: Direction): Direction => (direction === 0 ? 1 : 0);
export const directions = [0, 1] as const;
export const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;

type Basket = [bigint, bigint];
const empty = (): Basket => [0n, 0n];

export class Fraction {
  constructor(
    readonly numerator: bigint,
    readonly denominator = 1n,
  ) {}
  add(b: Fraction): Fraction {
    return new Fraction(
      this.numerator * b.denominator + b.numerator * this.denominator,
      this.denominator * b.denominator,
    );
  }
  floor(): bigint {
    return this.numerator / this.denominator;
  }
}

export function bookRate(price: bigint): Fraction {
  return price * MAX_AMOUNT <= Q128 ? new Fraction(1n, MAX_AMOUNT) : new Fraction(price, Q128);
}

type Owner = {
  shares: bigint;
  exactYield: [Fraction, Fraction];
  owed: Basket;
  credit: Basket;
  remainder: Basket;
  exits: Basket;
  exitAssets: Basket;
  timestamp: bigint;
};

/** Eager BigInt reference. Funding visits every owner and stores their realized claims. */
export class LinkedReference {
  readonly principal = empty();
  readonly available = empty();
  readonly regular = empty();
  readonly working = empty();
  readonly exitWorking = empty();
  readonly fundedYield = empty();
  readonly fundedExitAsset = empty();
  readonly providers = new Map<string, Owner>();

  constructor(readonly prices: Basket) {}

  get totalShares(): bigint {
    return Array.from(this.providers.values()).reduce((sum, p) => sum + p.shares, 0n);
  }

  provider(owner: string): Owner {
    const existing = this.providers.get(owner);
    if (existing) return existing;
    const provider = {
      shares: 0n,
      exactYield: [new Fraction(0n), new Fraction(0n)] as [Fraction, Fraction],
      owed: empty(),
      credit: empty(),
      remainder: empty(),
      exits: empty(),
      exitAssets: empty(),
      timestamp: 0n,
    };
    this.providers.set(owner, provider);
    return provider;
  }

  mint(direction: Direction, amount: bigint): bigint {
    if (this.totalShares === 0n) return amount * SHARE_UNIT;
    const opposite = other(direction);
    const rate = bookRate(this.prices[opposite]);
    const poolValue = new Fraction(this.principal[direction]).add(
      new Fraction(this.principal[opposite] * rate.numerator, rate.denominator),
    );
    return new Fraction(amount * UNIT * poolValue.denominator * this.totalShares, poolValue.numerator).floor();
  }

  supply(owner: string, direction: Direction, amount: bigint, time: bigint): bigint {
    const shares = this.mint(direction, amount);
    const provider = this.provider(owner);
    this.principal[direction] += amount * UNIT;
    this.available[direction] += amount * UNIT;
    provider.shares += shares;
    provider.timestamp = time;
    return shares;
  }

  supplyRegular(direction: Direction, amount: bigint) {
    this.regular[direction] += amount * UNIT;
    this.available[direction] += amount * UNIT;
  }

  use(direction: Direction, amount: bigint) {
    this.available[direction] -= amount * UNIT;
    this.working[direction] += amount * UNIT;
  }

  swap(direction: Direction, amount: bigint) {
    const opposite = other(direction);
    const fill = amount * UNIT;
    const linkedFill = new Fraction(
      fill * this.principal[direction],
      this.principal[direction] + this.regular[direction],
    ).floor();
    const quote = ceil(amount * this.prices[direction], Q128);
    const linkedGross = ceil(quote * linkedFill, amount);
    const fee = linkedGross / (10_000n * UNIT);
    const redirected = linkedGross - fee * UNIT;
    this.principal[direction] -= linkedFill;
    this.regular[direction] -= fill - linkedFill;
    this.principal[opposite] += redirected;
    this.available[direction] -= fill;
    this.available[opposite] += redirected;
    return { linkedFill, redirected, fee };
  }

  fund(direction: Direction, gainX36: bigint) {
    const shares = this.totalShares;
    this.fundedYield[direction] += gainX36;
    const precisionGain = gainX36 * UNIT;
    for (const p of this.providers.values()) {
      if (p.shares === 0n) continue;
      p.exactYield[direction] = p.exactYield[direction].add(new Fraction(p.shares * gainX36, shares));
      const numerator = p.shares * (precisionGain / shares) + p.remainder[direction];
      p.owed[direction] += numerator / UNIT;
      p.remainder[direction] = numerator % UNIT;
    }
  }

  repay(direction: Direction, amount: bigint, netYield: bigint) {
    const fill = amount * UNIT;
    const exitFill = this.exitWorking[direction] < fill ? this.exitWorking[direction] : fill;
    const exit = new Fraction(netYield * exitFill, fill).floor();
    const active = netYield - exit;
    const linkedPrincipal = this.principal[direction];
    const linked =
      linkedPrincipal === 0n
        ? 0n
        : new Fraction(active * linkedPrincipal, linkedPrincipal + this.regular[direction]).floor();
    this.fund(direction, linked);
    this.exitWorking[direction] -= exitFill;
    this.fundedExitAsset[direction] += exitFill;
    this.working[direction] -= fill;
    this.available[direction] += fill - exitFill;
    return { exitFill, funded: { exit, linked, regular: active - linked } };
  }

  withdraw(owner: string, shares: bigint, time: bigint, duration: bigint) {
    const p = this.provider(owner);
    const sharesBefore = this.totalShares;
    const elapsed = time - p.timestamp > duration ? duration : time - p.timestamp;
    const principal = empty();
    const assets = empty();
    const availableOut = empty();
    const exits = empty();
    const yields = empty();
    const forfeited = empty();
    for (const i of directions) {
      const active = this.principal[i] + this.regular[i];
      principal[i] = (this.principal[i] * shares) / sharesBefore;
      const available = active === 0n ? 0n : (principal[i] * this.available[i]) / active;
      availableOut[i] = available;
      assets[i] = available / UNIT;
      exits[i] = principal[i] - available;
      this.principal[i] -= principal[i];
      this.available[i] -= available;
      this.exitWorking[i] += exits[i];
      p.exits[i] += exits[i];
      p.exitAssets[i] += available % UNIT;
      this.fundedExitAsset[i] += available % UNIT;

      const attributed = (p.owed[i] * shares) / p.shares;
      const vested = (attributed * elapsed) / duration;
      p.owed[i] -= attributed;
      p.credit[i] += vested;
      yields[i] = p.credit[i] / UNIT;
      p.credit[i] %= UNIT;
      forfeited[i] = attributed - vested;
      this.fundedYield[i] -= forfeited[i] + yields[i] * UNIT;
    }
    p.shares -= shares;
    if (p.shares === 0n) p.remainder = empty();
    return { principal, assets, availableOut, exits, yields, forfeited };
  }
}
