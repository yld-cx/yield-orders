import assert from "node:assert/strict";
import { it } from "node:test";
import { maxUint256, type Address, type Hash } from "viem";
import { rangeRef, deadlines, exactOutput, fixture, marketId, rentLimits, SHARE, TERM, U } from "./fixture.js";

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const bidNumerator = 10001n ** 1000n;
const bidDenominator = 10000n ** 1000n;

type Owner = {
  shares: bigint;
  principal: bigint;
  owed: bigint;
  vested: bigint;
  remainder: bigint;
  time: bigint;
  limit: boolean;
};
type Ticket = { id: bigint; remaining: bigint; age: bigint; paidAsset: bigint; paidQuote: bigint; fundedYield: bigint };
type Rent = {
  id: bigint;
  start: bigint;
  asset: bigint;
  quote: bigint;
  initial: bigint;
  charge: bigint;
  exposure: bigint;
  termYield: bigint;
};

class CellModel {
  available = [0n, 0n];
  owners = new Map<Address, Owner>();
  tickets: Ticket[] = [];
  rents: Rent[] = [];
  gainReserve = 0n;
  proceedsReserve = 0n;
  limitAvailable = 0n;
  limitWorking = 0n;
  surplus = [0n, 0n];

  get shares() {
    return this.supply(false);
  }
  supply(limit: boolean) {
    return [...this.owners.values()].filter((p) => p.limit === limit).reduce((sum, p) => sum + p.shares, 0n);
  }
  get working() {
    return this.rents.reduce((sum, r) => sum + r.asset * U, 0n);
  }
  get pending() {
    return this.tickets.reduce((sum, t) => sum + t.remaining, 0n);
  }
  get locked() {
    return this.rents.reduce((sum, r) => sum + r.quote, 0n);
  }

  deposit(owner: Address, raw: bigint, now: bigint, limit: boolean) {
    this.owners.set(owner, {
      shares: raw * SHARE,
      principal: 0n,
      owed: 0n,
      vested: 0n,
      remainder: 0n,
      time: now,
      limit,
    });
    this.available[0] += raw * U;
    if (limit) this.limitAvailable += raw * U;
  }

  rent(id: bigint, asset: bigint, now: bigint) {
    const working = this.working - this.pending;
    const total = this.available[0] + working;
    const v = working + asset * U;
    const base = 8000n * total ** 3n;
    const premium = 99_000n * (working + v) * (working ** 2n + v ** 2n);
    const termYield = ceil(7n * asset * (base + premium), 10_000n * base);
    const quote = ceil(asset * bidNumerator, bidDenominator);
    const limit = (asset * U * this.limitAvailable) / this.available[0];
    this.limitAvailable -= limit;
    this.limitWorking += limit;
    this.rents.push({ id, start: now, asset, quote, initial: asset, termYield, charge: 0n, exposure: 0n });
    this.available[0] -= asset * U;
    return { quote, termYield };
  }

  exit(owner: Address, id: bigint, shares: bigint, now: bigint) {
    const p = this.owners.get(owner)!;
    const available = p.limit ? this.limitAvailable : this.available[0] - this.limitAvailable;
    const working = p.limit ? this.limitWorking : this.working - this.pending - this.limitWorking;
    const immediate = (available * shares) / this.supply(p.limit);
    const pending = (working * shares) / this.supply(p.limit);
    const age = min(now - p.time, TERM);
    const forfeitedBeforeVesting = (p.owed * shares) / p.shares;
    const vested = (forfeitedBeforeVesting * age) / TERM;
    this.gainReserve -= forfeitedBeforeVesting - vested;
    this.surplus[0] += forfeitedBeforeVesting - vested;
    p.owed -= forfeitedBeforeVesting;
    p.vested += vested;
    p.principal += immediate;
    p.shares -= shares;
    this.available[0] -= immediate;
    if (p.limit) {
      this.limitAvailable -= immediate;
      this.limitWorking -= pending;
    }
    this.tickets.push({ id, remaining: pending, age, paidAsset: 0n, paidQuote: 0n, fundedYield: 0n });
  }

  allocate(asset: bigint, quote: bigint, yieldAmount: bigint, maturity: boolean) {
    const due = asset * U;
    const exitPrincipal = min(due, this.pending);
    const active = due - exitPrincipal;
    const limit = active === 0n ? 0n : (active * this.limitWorking) / (this.working - this.pending);
    const exitAsset = maturity ? 0n : exitPrincipal;
    let exitQuote = maturity ? (quote * U * exitPrincipal) / due : 0n;
    let activeQuote = maturity ? quote * U - exitQuote : 0n;
    let limitQuote = active === 0n ? 0n : (activeQuote * limit) / active;
    activeQuote -= limitQuote;
    const exitYield = (yieldAmount * U * exitPrincipal) / due;
    const exitFee = exitQuote / (1000n * U);
    const activeFee = activeQuote / (10_000n * U);
    const limitFee = limitQuote / (1000n * U);
    exitQuote -= exitFee * U;
    activeQuote -= activeFee * U;
    limitQuote -= limitFee * U;
    this.surplus[1] += (activeFee + limitFee + exitFee) * U;
    this.proceedsReserve += limitQuote;
    let prefix = 0n;
    for (const ticket of this.tickets) {
      const covered = min(ticket.remaining, exitPrincipal - prefix);
      if (covered === 0n) continue;
      const next = prefix + covered;
      const receives = (amount: bigint) => (amount * next) / exitPrincipal - (amount * prefix) / exitPrincipal;
      ticket.paidAsset += receives(exitAsset);
      ticket.paidQuote += receives(exitQuote);
      ticket.fundedYield += receives(exitYield);
      ticket.remaining -= covered;
      prefix = next;
    }
    const gain = yieldAmount * U - exitYield;
    this.gainReserve += gain;
    const limitGain = active === 0n ? 0n : (gain * limit) / active;
    for (const p of this.owners.values()) {
      const domainGain = p.limit ? limitGain : gain - limitGain;
      if (domainGain === 0n) continue;
      const increment = (domainGain * U) / this.supply(p.limit);
      const numerator = p.shares * increment + p.remainder;
      p.owed += numerator / U;
      p.remainder = numerator % U;
    }
    this.limitWorking -= limit;
    if (!maturity) {
      this.available[0] += active;
      this.limitAvailable += limit;
    }
    this.available[1] += activeQuote;
  }

  repay(r: Rent, asset: bigint, now: bigint) {
    const exposure = asset * (now === r.start ? 1n : now - r.start);
    const quote = (r.quote * asset) / r.asset;
    const charge = ceil(r.termYield * (r.exposure + exposure), r.initial * TERM);
    const gross = charge - r.charge;
    const fee = gross / 100n;
    this.allocate(asset, 0n, gross - fee, false);
    this.surplus[0] += fee * U;
    r.exposure += exposure;
    r.charge = charge;
    r.asset -= asset;
    r.quote -= quote;
  }

  sync(now: bigint) {
    const due = this.rents.filter((r) => r.asset > 0n && r.start + TERM <= now);
    if (due.length === 0) return;
    this.allocate(
      due.reduce((n, r) => n + r.asset, 0n),
      due.reduce((n, r) => n + r.quote, 0n),
      0n,
      true,
    );
    for (const r of due) {
      r.asset = 0n;
      r.quote = 0n;
    }
  }

  liability() {
    return [
      this.available[0] +
        this.gainReserve +
        [...this.owners.values()].reduce((n, p) => n + p.principal, 0n) +
        this.tickets.reduce((n, t) => n + t.paidAsset + t.fundedYield, 0n),
      this.available[1] + this.proceedsReserve + this.locked * U + this.tickets.reduce((n, t) => n + t.paidQuote, 0n),
    ];
  }
}

it("reconstructs shared-token custody and FIFO funding after independently modeled randomized transitions", async () => {
  const f = await fixture();
  const third = await f.viem.deployContract("MockERC20", ["Shared market", "SHARED", 6]);
  const second = marketId(f.token0.address, third.address);
  await f.core.write.createMarket([f.token0.address, third.address]);
  for (const wallet of [f.alice, f.bob, f.renter]) {
    await third.write.mint([wallet.account.address, 1_000_000n]);
    await third.write.approve([f.core.address, maxUint256], { account: wallet.account });
  }
  const timestamp = async (tx: Hash) => {
    const receipt = await f.publicClient.waitForTransactionReceipt({ hash: tx });
    return (await f.publicClient.getBlock({ blockNumber: receipt.blockNumber })).timestamp;
  };

  const cells = await Promise.all(
    [f.market, second].map(async (market, index) => ({
      market,
      model: new CellModel(),
      tokens: (await f.core.read.marketState([market])).tokens,
      seeded: false,
      mixed: index === 1,
    })),
  );
  const recompute = async () => {
    const global = new Map<Address, bigint>();
    const surplus = new Map<Address, bigint>();
    for (const cell of cells) {
      const { model, market, tokens, seeded } = cell;
      const actual = await f.core.read.cellState([market, 900]);
      assert.deepEqual(actual.available, model.available);
      assert.deepEqual(actual.working, [model.working, 0n]);
      assert.deepEqual(actual.pending, [model.pending, 0n]);
      assert.deepEqual(actual.locked, [model.locked, 0n]);
      assert.equal(actual.shares, model.shares);
      assert.deepEqual(actual.limitAvailable, [model.limitAvailable, 0n]);
      assert.deepEqual(actual.limitWorking, [model.limitWorking, 0n]);
      const totals = await f.core.read.marketState([market]);
      assert.deepEqual(totals.available, [model.available[0], model.available[1] + (seeded ? U : 0n)]);
      assert.deepEqual(totals.activeWorking, [model.working - model.pending, 0n]);
      const local = model.liability();
      if (seeded) local[1] += U;
      for (const [dir, token] of tokens.entries()) {
        global.set(token, (global.get(token) ?? 0n) + local[dir]);
        surplus.set(token, (surplus.get(token) ?? 0n) + model.surplus[dir]);
      }
    }
    for (const [token, liability] of global) {
      const erc20 = await f.viem.getContractAt("MockERC20", token);
      assert.equal(await f.core.read.tokenLiabilityX36([token]), liability);
      assert.equal((await erc20.read.balanceOf([f.core.address])) * U, liability + surplus.get(token)!);
    }
  };

  let random = 0x7be6n;
  const draw = (cap: bigint) => {
    random = (1664525n * random + 1013904223n) & ((1n << 32n) - 1n);
    return 1n + (random % cap);
  };
  let order = 0n;
  let nextTicket = 0n;
  for (const cell of cells) {
    const { market, model } = cell;
    const provide = (owner: typeof f.alice.account, lower: number, amount0: bigint, limit = false) =>
      f.core.write.provide([market, lower, [{ amount0, amount1: 0n, minShares: [0n, 0n] }], limit, deadlines], {
        account: owner,
      });
    await provide(f.alice.account, -100, 1n);
    await f.core.write.swap([market, 0, 1n, exactOutput(), deadlines], { account: f.renter.account });
    cell.seeded = true;
    await recompute();
    for (const owner of [f.alice, f.bob]) {
      const amount = 7000n + draw(4000n);
      const limit = cell.mixed && owner === f.alice;
      model.deposit(
        owner.account.address,
        amount,
        await timestamp(await provide(owner.account, 900, amount, limit)),
        limit,
      );
      await recompute();
    }
    for (let i = 0; i < 3; ++i) {
      const amount = 1000n + draw(1000n);
      const now = await timestamp(
        await f.core.write.rent([market, 0, amount, rentLimits(1000), deadlines], { account: f.renter.account }),
      );
      const expected = model.rent(++order, amount, now);
      const [actual] = await f.core.read.orderLegs([order, 0n, 1n]);
      assert.equal(actual.quote, expected.quote);
      assert.equal(actual.fullYield, expected.termYield);
      await recompute();
    }
    await f.networkHelpers.time.increase(100_000n + draw(200_000n));
    for (const owner of [f.alice, f.bob]) {
      const position = model.owners.get(owner.account.address)!;
      const burn = position.shares / 2n;
      const ref = position.limit ? { domain: 1, generation: 1n } : rangeRef;
      const now = await timestamp(
        await f.core.write.exit([market, 900, ref, burn, [0n, 0n], deadlines], { account: owner.account }),
      );
      model.exit(owner.account.address, ++nextTicket, burn, now);
      await recompute();
    }
    for (const r of model.rents) {
      const amount = min(r.asset, draw(900n));
      const now = await timestamp(
        await f.core.write.repay([r.id, amount, 1000n, deadlines], { account: f.renter.account }),
      );
      model.repay(r, amount, now);
      await recompute();
    }
  }
  for (const { market, model } of cells) {
    const deadline = model.rents.at(-1)!.start + TERM;
    if ((await f.networkHelpers.time.latest()) < Number(deadline)) await f.networkHelpers.time.increaseTo(deadline);
    const now = await timestamp(await f.core.write.sync([market, 900]));
    model.sync(now);
    await recompute();
    for (const [owner, position] of model.owners) {
      const ref = position.limit ? { domain: 1, generation: 1n } : rangeRef;
      const data = await f.core.read.providerState([market, 900, owner, ref]);
      assert.equal(data.fundedYieldX36[0], position.owed);
      if (position.limit) {
        const index = (model.proceedsReserve * U) / position.shares;
        assert.equal(data.proceedsX36, (index * position.shares) / U);
        assert.equal(data.proceedsRemainder, (index * position.shares) % U);
      }
    }
    for (const t of model.tickets) {
      assert.equal(t.remaining, 0n);
      const actual = await f.lens.read.materializedExit([t.id]);
      assert.equal(actual.assetPrincipalX36, t.paidAsset);
      assert.equal(actual.quotePrincipalX36, t.paidQuote);
      assert.equal(actual.newVestedYieldX36, (t.fundedYield * t.age) / TERM);
      assert.equal(actual.newVestedYieldX36 + actual.newForfeitedYieldX36, t.fundedYield);
    }
  }
});
