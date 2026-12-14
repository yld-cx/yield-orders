// Independent BigInt rational Product-Sum oracle for Ethereum integration vectors.
export const X = 10n ** 36n;
export const P0 = 10n ** 66n;
export const F = 10n ** 9n;
export const PMIN = 10n ** 57n;
export const MAX = 10n ** 30n;

export function wide(value: { hi: bigint; lo: bigint }): bigint {
  return (value.hi << 256n) + value.lo;
}

export type Sums = { asset: bigint; yield: bigint; quote: bigint };
export type Snapshot = { initial: bigint; generation: number; scale: number; P: bigint; sums: Sums };
export type Account = {
  active: Snapshot;
  exit: Snapshot;
  owedActiveYield: bigint;
  owedActiveQuote: bigint;
  owedExitAsset: bigint;
  owedExitYield: bigint;
  owedExitQuote: bigint;
  activeFractions: Sums;
  exitFractions: Sums;
  timestamp: bigint;
  vestedCreditX36: bigint;
};
const zero = (): Sums => ({ asset: 0n, yield: 0n, quote: 0n });
const snap = (): Snapshot => ({ initial: 0n, generation: 0, scale: 0, P: P0, sums: zero() });
export const account = (): Account => ({
  active: snap(),
  exit: snap(),
  owedActiveYield: 0n,
  owedActiveQuote: 0n,
  owedExitAsset: 0n,
  owedExitYield: 0n,
  owedExitQuote: 0n,
  activeFractions: zero(),
  exitFractions: zero(),
  timestamp: 0n,
  vestedCreditX36: 0n,
});
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const Q128 = 1n << 128n;
export function fullTermYield(available: bigint, activeWorking: bigint, amount: bigint, durationDays = 1n): bigint {
  return fullTermYieldX36(available * X, activeWorking * X, amount, durationDays);
}

export function fullTermYieldX36(available: bigint, activeWorking: bigint, amount: bigint, durationDays = 1n): bigint {
  const principal = available + activeWorking;
  const before = (activeWorking * Q128) / principal;
  const after = ((activeWorking + amount * X) * Q128) / principal;
  const fourth = (u: bigint) => {
    const square = (u * u) / Q128;
    return (square * square) / Q128;
  };
  const curve = 4n * (after - before) + 99n * (fourth(after) - fourth(before));
  const numerator = principal * durationDays * curve;
  const denominator = 40_000n * Q128 * X;
  return (numerator + denominator - 1n) / denominator;
}

export class DomainModel {
  P = P0;
  scale = 0;
  generation = 0;
  totalX36 = 0n;
  get principal() {
    return this.totalX36 / X;
  }
  sums = zero();
  history = new Map<string, Sums>();
  final = new Map<number, number>();
  private key(g: number, s: number) {
    return `${g}:${s}`;
  }
  private at(g: number, s: number): Sums {
    return g === this.generation && s === this.scale ? this.sums : (this.history.get(this.key(g, s)) ?? zero());
  }
  private end(g: number): number {
    return g === this.generation
      ? this.scale
      : (this.final.get(g) ??
          (() => {
            throw new Error("missing generation");
          })());
  }
  take(initial: bigint): Snapshot {
    return { initial, generation: this.generation, scale: this.scale, P: this.P, sums: { ...this.sums } };
  }
  principalX36(s: Snapshot): bigint {
    return s.initial === 0n || s.generation !== this.generation
      ? 0n
      : (s.initial * this.P) / s.P / F ** BigInt(this.scale - s.scale);
  }
  // One rational floor over every relevant scale; deliberately independent from Solidity's carry recurrence.
  gain(s: Snapshot, stream: keyof Sums): bigint {
    return this.gainX36(s, stream) / X;
  }
  gainX36(s: Snapshot, stream: keyof Sums): bigint {
    if (s.initial === 0n) return 0n;
    const span = Math.min(18, this.end(s.generation) - s.scale);
    let numerator = 0n;
    for (let i = 0; i <= span; i++) {
      const delta = this.at(s.generation, s.scale + i)[stream] - (i === 0 ? s.sums[stream] : 0n);
      numerator += delta * F ** BigInt(span - i);
    }
    return (s.initial * numerator) / (s.P * F ** BigInt(span));
  }
  gainWithFraction(s: Snapshot, stream: keyof Sums, fraction: bigint): bigint {
    return (fraction + this.gainX36(s, stream)) / X;
  }
  sync(s: Snapshot): { next: Snapshot; gains: Sums } {
    const gains: Sums = { asset: this.gain(s, "asset"), yield: this.gain(s, "yield"), quote: this.gain(s, "quote") };
    return { next: this.take(this.principalX36(s)), gains };
  }
  deposit(amount: bigint) {
    if (amount <= 0n || this.totalX36 + amount > MAX * X) throw new Error("bound");
    this.totalX36 += amount;
  }
  withdraw(amount: bigint) {
    if (amount > this.totalX36) throw new Error("principal");
    this.totalX36 -= amount;
  }
  fund(gain: Sums) {
    if (this.totalX36 === 0n) throw new Error("empty");
    for (const k of ["asset", "yield", "quote"] as const) {
      if (gain[k] > MAX * X) throw new Error("bound");
      this.sums[k] += (gain[k] * this.P) / this.totalX36;
    }
  }
  finishEmpty() {
    if (this.totalX36 !== 0n) return;
    this.history.set(this.key(this.generation, this.scale), { ...this.sums });
    this.final.set(this.generation, this.scale);
    this.generation++;
    this.scale = 0;
    this.P = P0;
    this.sums = zero();
  }
  deplete(loss: bigint) {
    if (loss <= 0n || loss > this.totalX36) throw new Error("loss");
    const before = this.totalX36;
    this.totalX36 -= loss;
    if (this.totalX36 === 0n) {
      this.finishEmpty();
      return;
    }
    let nextP = (this.P * this.totalX36) / before;
    if (nextP < PMIN) {
      this.history.set(this.key(this.generation, this.scale), { ...this.sums });
      this.sums = zero();
      for (let i = 0; i < 8 && nextP < PMIN; i++) {
        this.scale++;
        nextP = (this.P * this.totalX36 * F ** BigInt(i + 1)) / before;
      }
      if (nextP < PMIN) throw new Error("scale jump");
    }
    this.P = nextP;
  }
}

export class TickModel {
  active = new DomainModel();
  exit = new DomainModel();
  availableX36 = 0n;
  working = 0n;
  exitWorkingX36 = 0n;
  accounts = new Map<string, Account>();
  private rawAssetFees = 0n;
  quoteFees = 0n;
  fundedYield = 0n;
  paidYieldX36 = 0n;
  unvestedYieldFeesX36 = 0n;
  exitAssetReserveX36 = 0n;
  activeQuoteReserveX36 = 0n;
  exitQuoteReserveX36 = 0n;
  quoteEscrow = 0n;

  get available() {
    return this.availableX36 / X;
  }
  get exitWorking() {
    return this.exitWorkingX36 / X;
  }
  get exitAssetReserve() {
    return this.exitAssetReserveX36 / X;
  }
  get assetFees() {
    return this.rawAssetFees + this.unvestedYieldFeesX36 / X;
  }
  set assetFees(value: bigint) {
    this.rawAssetFees = value - this.unvestedYieldFeesX36 / X;
  }
  get unvestedYieldFees() {
    return this.unvestedYieldFeesX36 / X;
  }
  get paidYield() {
    return this.paidYieldX36 / X;
  }
  yieldReserveX36() {
    return this.fundedYield * X - this.paidYieldX36 - this.unvestedYieldFeesX36;
  }

  get(who: string) {
    let a = this.accounts.get(who);
    if (!a) {
      a = account();
      this.accounts.set(who, a);
    }
    return a;
  }

  sync(who: string) {
    const a = this.get(who);
    const accrue = (domain: DomainModel, snapshot: Snapshot, fractions: Sums, stream: keyof Sums): bigint => {
      const combined = fractions[stream] + domain.gainX36(snapshot, stream);
      fractions[stream] = combined % X;
      return combined / X;
    };
    a.owedActiveYield += accrue(this.active, a.active, a.activeFractions, "yield");
    a.owedActiveQuote += accrue(this.active, a.active, a.activeFractions, "quote");
    a.owedExitAsset += accrue(this.exit, a.exit, a.exitFractions, "asset");
    a.owedExitYield += accrue(this.exit, a.exit, a.exitFractions, "yield");
    a.owedExitQuote += accrue(this.exit, a.exit, a.exitFractions, "quote");
    a.active = this.active.take(this.active.principalX36(a.active));
    a.exit = this.exit.take(this.exit.principalX36(a.exit));
    return a;
  }

  supply(who: string, raw: bigint, now = 0n) {
    const a = this.sync(who);
    const amount = raw * X;
    this.active.deposit(amount);
    this.availableX36 += amount;
    a.active = this.active.take(a.active.initial + amount);
    a.timestamp = now;
  }

  swap(raw: bigint, proceeds: bigint) {
    const amount = raw * X;
    this.active.fund({ asset: 0n, yield: 0n, quote: proceeds * X });
    this.availableX36 -= amount;
    this.activeQuoteReserveX36 += proceeds * X;
    this.active.deplete(amount);
  }

  withdraw(who: string, requested: bigint, now = 0n, duration = 86_400n) {
    const a = this.sync(who);
    const x = min(requested * X, a.active.initial);
    const owed = a.owedActiveYield * X + a.activeFractions.yield;
    const attributable = x === 0n ? 0n : (owed * x) / a.active.initial;
    const vested = (attributable * min(now - a.timestamp, duration)) / duration;
    const unvested = attributable - vested;
    a.owedActiveYield = (owed - attributable) / X;
    a.activeFractions.yield = (owed - attributable) % X;
    a.vestedCreditX36 += vested;
    const yieldOut = a.vestedCreditX36 / X;
    a.vestedCreditX36 %= X;

    const availableOut = (x * this.availableX36) / this.active.totalX36;
    const workingToExit = x - availableOut;
    this.availableX36 -= availableOut;
    this.exitWorkingX36 += workingToExit;
    this.active.withdraw(x);
    if (workingToExit > 0n) this.exit.deposit(workingToExit);
    a.active = this.active.take(a.active.initial - x);
    a.exit = this.exit.take(a.exit.initial + workingToExit);
    const exitAsset = a.owedExitAsset * X + a.exitFractions.asset + (availableOut % X);
    a.owedExitAsset = exitAsset / X;
    a.exitFractions.asset = exitAsset % X;
    this.exitAssetReserveX36 += availableOut % X;
    this.active.finishEmpty();
    this.unvestedYieldFeesX36 += unvested;
    this.paidYieldX36 += yieldOut * X;
    return {
      x: x / X,
      availableOut: availableOut / X,
      workingToExit: workingToExit / X,
      yieldOut,
      unvested: unvested / X,
      unvestedX36: unvested,
      principalX36: x,
      workingToExitX36: workingToExit,
    };
  }

  use(raw: bigint) {
    this.availableX36 -= raw * X;
    this.working += raw;
    this.quoteEscrow += raw;
  }

  repay(raw: bigint, netYield: bigint) {
    const fill = raw * X;
    const e = min(fill, this.exitWorkingX36);
    const exitYield = (netYield * X * e) / fill;
    if (e > 0n) {
      this.exit.fund({ asset: e, yield: exitYield, quote: 0n });
      this.exit.deplete(e);
    }
    const activeYield = netYield * X - exitYield;
    if (activeYield > 0n) this.active.fund({ asset: 0n, yield: activeYield, quote: 0n });
    this.working -= raw;
    this.exitWorkingX36 -= e;
    this.availableX36 += fill - e;
    this.exitAssetReserveX36 += e;
    this.quoteEscrow -= raw;
    this.fundedYield += netYield;
  }

  collect(who: string, now: bigint, duration = 86_400n) {
    const a = this.sync(who);
    const elapsed = min(now - a.timestamp, duration);
    const activeOwed = a.owedActiveYield * X + a.activeFractions.yield;
    const exitOwed = a.owedExitYield * X + a.exitFractions.yield;
    const activeEligible = (activeOwed * elapsed) / duration + a.vestedCreditX36;
    const exitEligible = (exitOwed * elapsed) / duration;
    const asset = a.owedExitAsset * X + a.exitFractions.asset;
    const activeQuote = a.owedActiveQuote * X + a.activeFractions.quote;
    const exitQuote = a.owedExitQuote * X + a.exitFractions.quote;
    const assetOut = (activeEligible + exitEligible + asset) / X;
    const quoteOut = (activeQuote + exitQuote) / X;
    const debitAsset = min(asset, assetOut * X);
    const debitExitYield = min(exitEligible, assetOut * X - debitAsset);
    const debitActiveYield = assetOut * X - debitAsset - debitExitYield;
    const debitCredit = min(a.vestedCreditX36, debitActiveYield);
    const debitExitQuote = min(exitQuote, quoteOut * X);
    const debitActiveQuote = quoteOut * X - debitExitQuote;

    a.vestedCreditX36 -= debitCredit;
    a.owedActiveYield = (activeOwed - debitActiveYield + debitCredit) / X;
    a.activeFractions.yield = (activeOwed - debitActiveYield + debitCredit) % X;
    a.owedExitYield = (exitOwed - debitExitYield) / X;
    a.exitFractions.yield = (exitOwed - debitExitYield) % X;
    a.owedExitAsset = (asset - debitAsset) / X;
    a.exitFractions.asset = (asset - debitAsset) % X;
    a.owedActiveQuote = (activeQuote - debitActiveQuote) / X;
    a.activeFractions.quote = (activeQuote - debitActiveQuote) % X;
    a.owedExitQuote = (exitQuote - debitExitQuote) / X;
    a.exitFractions.quote = (exitQuote - debitExitQuote) % X;
    a.timestamp = now;
    this.paidYieldX36 += debitActiveYield + debitExitYield;
    this.exitAssetReserveX36 -= debitAsset;
    this.activeQuoteReserveX36 -= debitActiveQuote;
    this.exitQuoteReserveX36 -= debitExitQuote;
    return {
      assetOut,
      quoteOut,
      activeYield: debitActiveYield / X,
      exitYield: debitExitYield / X,
      exitAsset: debitAsset / X,
      activeQuote: debitActiveQuote / X,
      exitQuote: debitExitQuote / X,
    };
  }

  close(raw: bigint, grossQuote: bigint) {
    const fill = raw * X;
    const exit = min(fill, this.exitWorkingX36);
    const active = fill - exit;
    const exitGross = (grossQuote * X * exit) / fill;
    const regularGross = grossQuote * X - exitGross;
    const exitFee = exitGross / (1000n * X);
    const regularFee = regularGross / (1000n * X);
    const eq = exitGross - exitFee * X;
    const aq = regularGross - regularFee * X;
    this.quoteFees += exitFee + regularFee;
    if (exit > 0n) {
      this.exit.fund({ asset: 0n, yield: 0n, quote: eq });
      this.exit.deplete(exit);
    }
    if (active > 0n) {
      this.active.fund({ asset: 0n, yield: 0n, quote: aq });
      this.active.deplete(active);
    }
    this.working -= raw;
    this.exitWorkingX36 -= exit;
    this.quoteEscrow -= grossQuote;
    this.exitQuoteReserveX36 += eq;
    this.activeQuoteReserveX36 += aq;
  }

  assetLiability() {
    return (this.availableX36 + this.exitAssetReserveX36 + this.yieldReserveX36() + X - 1n) / X;
  }

  quoteLiability() {
    return this.quoteEscrow + (this.activeQuoteReserveX36 + this.exitQuoteReserveX36 + X - 1n) / X;
  }
}
