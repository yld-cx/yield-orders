import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_TRANSACTION_GAS } from "@yld-cx/sdk";
import { network } from "hardhat";
import {
  allocateRange,
  authorizeRange,
  deployRangeAccount,
  linkedCounterpart,
  predictRangeAccount,
  RANGE_OPEN_LIMIT,
  rangeMarket,
  RangeAction,
  RangeSide,
  rangeTick,
} from "@yld-cx/sdk/ethereum";
import {
  proxyCodeHash,
  safeAbi,
  safeDeployment,
  safeOwnerExecution,
  verifySafeDeployment,
  type SafeCall,
} from "@yld-cx/sdk/safe";
import { encodeFunctionData, erc20Abi, maxUint256, zeroAddress, type Address, type Hex } from "viem";
import { deployCore } from "../test/helpers/deploy.js";
import fixtures from "../../../product/tests/fixtures/safe-runtime.json" with { type: "json" };

describe("Range with canonical Safe bytecode", async () => {
  const { viem, networkHelpers, networkName } = await network.create();
  const client = await viem.getPublicClient();
  const [owner, trader] = await viem.getWalletClients();
  const chainId = await client.getChainId();
  if (networkName === "baseFork") {
    await verifySafeDeployment(client as unknown as Parameters<typeof verifySafeDeployment>[0], 8453, "position");
  } else {
    for (const [address, code] of Object.entries(fixtures.contracts))
      await networkHelpers.setCode(address as Address, code as Hex);
  }

  const asset = await viem.deployContract("MockERC20", ["Asset", "AST", 6]);
  const quote = await viem.deployContract("MockERC20", ["Quote", "QTE", 6]);
  const yld = await deployCore(viem, trader.account.address);
  const lens = await viem.deployContract("YieldOrdersLens", [yld.address]);
  const range = await viem.deployContract("YieldRange", [
    yld.address,
    safeDeployment.multiSend,
    safeDeployment.singleton,
    proxyCodeHash,
  ]);
  const market = rangeMarket("base", asset.address, quote.address);
  await yld.write.createPair([asset.address, quote.address, 100, 7n]);
  await asset.write.mint([owner.account.address, 10_000_000_000n]);
  await quote.write.mint([owner.account.address, 10_000_000_000n]);
  await quote.write.mint([trader.account.address, 10_000_000_000n]);
  await asset.write.mint([trader.account.address, 10_000_000_000n]);
  await quote.write.approve([yld.address, 10_000_000_000n], { account: trader.account });
  await asset.write.approve([yld.address, 10_000_000_000n], { account: trader.account });

  type Order = Parameters<typeof range.write.execute>[0][0];
  type Edges = Parameters<typeof range.write.execute>[0][1];
  const send = async (call: SafeCall) => {
    const hash = await owner.sendTransaction(call);
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return receipt.gasUsed;
  };
  const nonce = (account: Address) => client.readContract({ address: account, abi: safeAbi, functionName: "nonce" });
  const create = async (positionIndex: bigint) => {
    const key = { owner: owner.account.address, positionIndex, market };
    const account = predictRangeAccount(key);
    await send(deployRangeAccount(key));
    assert.equal(await nonce(account), 0n);
    return account;
  };
  const execution = async (account: Address, kind: RangeAction): Promise<Order> => ({
    account,
    owner: owner.account.address,
    kind,
    pairId: market.pairId,
    asset: asset.address,
    quote: quote.address,
    nonce: await nonce(account),
    deadline: maxUint256,
    assetAmount: 0n,
    quoteAmount: 0n,
    initialValue: 0n,
  });
  const authorization = async (order: Order, steps: Edges) =>
    authorizeRange(chainId, range.address, order, steps, await range.read.safeData([order, steps]));
  const execute = async (order: Order, steps: Edges, signed = false) => {
    const authorization_ = await authorization(order, steps);
    if (signed)
      return send(await authorization_.sign(owner as unknown as Parameters<(typeof authorization_)["sign"]>[0]));
    await send(authorization_.approval);
    return send(authorization_.approved);
  };
  const manage = (priceTick: number, overrides?: Partial<Edges[number]>): Edges[number] => ({
    priceTick,
    direction: 0,
    amount: 0n,
    minAssetOut: 0n,
    minQuoteOut: 0n,
    settleOnly: false,
    ...overrides,
  });

  async function opening(
    account: Address,
    selections: { side: RangeSide; priceTick: number }[],
    assetAmount: bigint,
    quoteAmount: bigint,
  ) {
    const { allocations, initialValue } = allocateRange(market, selections, { asset: assetAmount, quote: quoteAmount });
    const steps = allocations.map(({ direction, priceTick, amount }) =>
      manage(priceTick, { direction, amount, minAssetOut: 1n }),
    );
    const order = { ...(await execution(account, RangeAction.Open)), assetAmount, quoteAmount, initialValue };
    if (assetAmount) await asset.write.approve([range.address, assetAmount]);
    if (quoteAmount) await quote.write.approve([range.address, quoteAmount]);
    return { order, steps, allocations };
  }

  it("binds context and exact funding, opens both legs, pays the owner and reuses the Safe", async () => {
    const account = await create(0n);
    const sellPrice = 3400;
    const buyPrice = sellPrice - 100;
    const { order, steps, allocations } = await opening(
      account,
      [
        { side: RangeSide.Sell, priceTick: sellPrice },
        { side: RangeSide.Buy, priceTick: buyPrice },
      ],
      1_000_000n,
      2_000_000n,
    );
    assert.equal(allocations[0].pool.id, allocations[1].pool.id);
    // Another account can create a tick after the plan is prepared.
    await yld.write.createTick([market.pairId, steps[0].direction, steps[0].priceTick]);
    const auth = await authorization(order, steps);
    await send(auth.approval);
    const signature = `0x${owner.account.address.slice(2).padStart(64, "0")}${"0".repeat(64)}01` as Hex;
    const altered = { ...order, initialValue: order.initialValue + 1n };
    await assert.rejects(() => range.simulate.execute([altered, steps, signature]));
    await assert.rejects(() => range.simulate.execute([order, steps, signature], { account: trader.account }));
    await assert.rejects(() => range.simulate.execute([{ ...order, asset: quote.address }, steps, signature]));
    await assert.rejects(() => range.simulate.execute([{ ...order, deadline: 1n }, steps, signature]));
    assert.equal(await asset.read.balanceOf([account]), 0n);
    assert.equal((await range.read.positions([account]))[4], 0n);
    await send(auth.approved);
    assert.equal(await nonce(account), 1n);
    assert.equal((await range.read.positions([account]))[4], 1n);
    await assert.rejects(() => range.simulate.execute([order, steps, signature]));
    const otherOwner = { owner: trader.account.address, positionIndex: 0n, market };
    assert.notEqual(predictRangeAccount(otherOwner), account);
    for (const token of [asset, quote]) {
      assert.equal(await token.read.allowance([account, yld.address]), 0n);
      assert.equal(await token.read.balanceOf([range.address]), 0n);
    }

    const before = await Promise.all([
      asset.read.balanceOf([owner.account.address]),
      quote.read.balanceOf([owner.account.address]),
    ]);
    await networkHelpers.time.increase(1);
    const tick = allocations[0].pool;
    const withdrawal = await lens.read.previewWithdraw([account, tick.id, maxUint256, true]);
    await execute(
      await execution(account, RangeAction.Close),
      [
        manage(tick.priceTick, {
          minAssetOut: withdrawal.asset.principalOut,
          minQuoteOut: withdrawal.quote.principalOut,
        }),
      ],
      true,
    );
    assert.equal((await range.read.positions([account]))[4], 0n);
    assert.equal(await nonce(account), 2n);
    assert.equal(await asset.read.balanceOf([owner.account.address]), before[0] + order.assetAmount);
    assert.equal(await quote.read.balanceOf([owner.account.address]), before[1] + order.quoteAmount);
    const second = await opening(account, [{ side: RangeSide.Buy, priceTick: 3700 }], 0n, 200_000n);
    await execute(second.order, second.steps);
    assert.equal((await range.read.positions([account]))[4], 3n);
  });

  it("keeps rental claims after withdrawal and collects after partial repayment and maturity", async () => {
    const account = await create(1n);
    const selection = { side: RangeSide.Sell, priceTick: -200 };
    const { order, steps } = await opening(account, [selection], 10_000_000n, 0n);
    await execute(order, steps);
    const selected = rangeTick(market, selection);
    const renter = { account: trader.account };
    const use = [selected.id, order.assetAmount, maxUint256, maxUint256, zeroAddress] as const;
    const { result: rental } = await yld.simulate.use(use, renter);
    await yld.write.use(use, renter);
    assert.equal((await yld.read.getTick([selected.id])).availableSupply, 0n);
    assert.equal((await yld.read.getEarnPositions([account, 0n, 1n]))[0].tickId, selected.pool.id);
    await execute(await execution(account, RangeAction.Close), [manage(selected.pool.priceTick)]);
    assert.equal((await range.read.positions([account]))[4], 1n);
    const pending = await yld.read.getEarnPosition([account, selected.pool.id, true]);
    assert.equal(pending.shares, 0n);
    assert.ok(pending.legs.some((leg) => leg.exitPrincipalX36 > 0n));
    await range.write.verifyClearance([await execution(account, RangeAction.Recover)]);
    assert.equal((await range.read.positions([account]))[4], 1n);

    await networkHelpers.time.increase(86_400);
    await yld.write.repay([rental, 5_000_000n, maxUint256], renter);
    const ownerBalance = await asset.read.balanceOf([owner.account.address]);
    await execute(await execution(account, RangeAction.Collect), [manage(selected.pool.priceTick)]);
    assert.ok((await asset.read.balanceOf([owner.account.address])) >= ownerBalance + 5_000_000n);
    assert.equal((await range.read.positions([account]))[4], 1n);
    await networkHelpers.time.increase(7 * 86_400);
    const quoteBefore = await quote.read.balanceOf([owner.account.address]);
    await execute(await execution(account, RangeAction.Collect), [
      manage(selected.pool.priceTick, { settleOnly: true }),
    ]);
    assert.equal(await quote.read.balanceOf([owner.account.address]), quoteBefore);
    await execute(await execution(account, RangeAction.Collect), [manage(selected.pool.priceTick)]);
    assert.ok((await quote.read.balanceOf([owner.account.address])) > quoteBefore);
    assert.equal((await range.read.positions([account]))[4], 0n);
  });

  it("reinvests both legs of a completed grid cycle and preserves active metadata when collecting rent", async () => {
    const account = await create(6n);
    const selection = { side: RangeSide.Sell, priceTick: 1200 };
    const { order, steps, allocations } = await opening(account, [selection], 1_000_000_000n, 0n);
    await execute(order, steps);
    const metadata = await range.read.positions([account]);
    const [{ id, direction, priceTick, pool }] = allocations;
    const opposite = linkedCounterpart(market.pairId, direction, priceTick);
    const trades = { account: trader.account };
    await yld.write.swap([id, order.assetAmount, maxUint256, 1n, maxUint256, zeroAddress], trades);
    const proceeds = (await yld.read.getTick([opposite.id])).availableSupply;
    assert.ok(proceeds > 0n);
    await yld.write.swap([opposite.id, proceeds, maxUint256, 1n, maxUint256, zeroAddress], trades);
    const principal = (await yld.read.getTick([id])).availableSupply;
    assert.ok(principal > order.assetAmount);
    assert.ok(principal < (order.assetAmount * 101n) / 100n);

    const borrow = [id, 100_000_000n, maxUint256, maxUint256, zeroAddress] as const;
    const { result: rental } = await yld.simulate.use(borrow, trades);
    await yld.write.use(borrow, trades);
    await networkHelpers.time.increase(5 * 86_400);
    await yld.write.repay([rental, maxUint256, maxUint256], trades);
    const shares = (await yld.read.getEarnPosition([account, pool.id, true])).shares;
    const balance = await asset.read.balanceOf([owner.account.address]);
    const gas = await execute(await execution(account, RangeAction.Collect), [manage(pool.priceTick)]);
    assert.ok(gas < MAX_TRANSACTION_GAS);
    assert.ok((await asset.read.balanceOf([owner.account.address])) > balance);
    assert.equal((await yld.read.getEarnPosition([account, pool.id, true])).shares, shares);
    assert.deepEqual(await range.read.positions([account]), metadata);
  });

  it("returns prefunded tokens with an owner-authorized recovery", async () => {
    const key = { owner: owner.account.address, positionIndex: 2n, market };
    const account = predictRangeAccount(key);
    assert.equal(await client.getCode({ address: account }), undefined);
    await asset.write.mint([account, 500n]);
    await quote.write.mint([account, 700n]);
    await send(deployRangeAccount(key));
    const order = await execution(account, RangeAction.Recover);
    const beforeAsset = await asset.read.balanceOf([owner.account.address]);
    const beforeQuote = await quote.read.balanceOf([owner.account.address]);
    await execute(order, []);
    assert.equal(await asset.read.balanceOf([owner.account.address]), beforeAsset + 500n);
    assert.equal(await quote.read.balanceOf([owner.account.address]), beforeQuote + 700n);
    assert.equal(await nonce(account), 1n);
  });

  it("rolls funding back when a Safe operation fails and rejects changed ownership", async () => {
    const account = await create(5n);
    const selection = { side: RangeSide.Sell, priceTick: 7500 };
    const { order, steps } = await opening(account, [selection], 20n, 0n);
    const impossible = steps.map((step) => ({ ...step, minAssetOut: maxUint256 }));
    const auth = await authorization(order, impossible);
    await send(auth.approval);
    await assert.rejects(() => client.call({ ...auth.approved, account: owner.account.address }));
    assert.equal(await asset.read.balanceOf([account]), 0n);
    assert.equal(await asset.read.allowance([owner.account.address, range.address]), 20n);
    assert.equal(await nonce(account), 0n);
    assert.equal((await range.read.positions([account]))[4], 0n);
    await assert.rejects(() => yld.read.getTick([rangeTick(market, selection).id]));

    const addOwner = encodeFunctionData({
      abi: safeAbi,
      functionName: "addOwnerWithThreshold",
      args: [trader.account.address, 2n],
    });
    await send(safeOwnerExecution(account, owner.account.address, [{ to: account, data: addOwner, value: 0n }]));
    const changed = await execution(account, RangeAction.Recover);
    const forbidden = await authorization(changed, []);
    await send(forbidden.approval);
    await assert.rejects(() => client.call({ ...forbidden.approved, account: owner.account.address }));
  });

  it("supports contract wallets using atomic deployment, funding and Safe hash approval", async () => {
    const smart = await viem.deployContract("MultiplyOwnerMock", [owner.account.address]);
    const key = { owner: smart.address, positionIndex: 0n, market };
    const account = predictRangeAccount(key);
    const { allocations, initialValue } = allocateRange(market, [{ side: RangeSide.Buy, priceTick: 7400 }], {
      asset: 0n,
      quote: 200n,
    });
    const steps = allocations.map(({ direction, priceTick, amount }) =>
      manage(priceTick, { direction, amount, minAssetOut: 1n }),
    );
    const order: Order = {
      account,
      owner: smart.address,
      kind: RangeAction.Open,
      pairId: market.pairId,
      asset: asset.address,
      quote: quote.address,
      nonce: 0n,
      deadline: maxUint256,
      assetAmount: 0n,
      quoteAmount: 200n,
      initialValue,
    };
    await quote.write.mint([smart.address, order.quoteAmount]);
    const auth = await authorization(order, steps);
    const calls = [
      deployRangeAccount(key),
      {
        to: quote.address,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [range.address, order.quoteAmount] }),
      },
      auth.approval,
      auth.approved,
    ];
    const hash = await smart.write.execute([calls.map(({ to }) => to), calls.map(({ data }) => data)]);
    assert.equal((await client.waitForTransactionReceipt({ hash })).status, "success");
    assert.equal((await range.read.positions([account]))[1], order.quoteAmount);
    assert.equal(await quote.read.allowance([smart.address, range.address]), 0n);
  });

  it("preserves fractional claims across reuse and verifies accumulated references in pages", async () => {
    const account = await create(4n);
    const renter = { account: trader.account };
    await asset.write.approve([yld.address, 10_000_000n], renter);
    for (const [cycle, start] of [-38_000, -35_000].entries()) {
      const selections = Array.from({ length: 17 }, (_, i) => ({ side: RangeSide.Sell, priceTick: start + i * 100 }));
      const { order, steps, allocations } = await opening(account, selections, 17n, 0n);
      await execute(order, steps);
      for (const { id } of allocations) {
        await yld.write.supply([id, 2n, true, 1n, maxUint256, zeroAddress], renter);
        await yld.write.swap([id, 1n, maxUint256, 1n, maxUint256, zeroAddress], renter);
      }
      const close = allocations.map((tick) => tick.pool.priceTick).sort((a, b) => a - b);
      await execute(
        await execution(account, RangeAction.Close),
        close.map((tick) => manage(tick)),
      );
      const refs = await yld.read.getEarnPositions([account, 0n, 64n]);
      assert.equal(refs.length, 17 * (cycle + 1));
      if (cycle === 0) {
        assert.equal((await range.read.positions([account]))[4], 0n);
      } else {
        const recover = await execution(account, RangeAction.Recover);
        const proof = await range.read.clearance([account]);
        assert.equal(proof[1], 32n);
        assert.equal(proof[3], false);
        assert.notEqual((await range.read.positions([account]))[4], 0n);
        await range.write.verifyClearance([recover]);
        assert.equal((await range.read.clearance([account]))[3], true);
        assert.equal((await range.read.positions([account]))[4], 0n);
        assert.equal(await nonce(account), recover.nonce);
      }
    }
  });

  it("benchmarks fresh ticks within the gas budget and rejects oversized openings atomically", async (t) => {
    const account = await create(3n);
    const selections = Array.from({ length: RANGE_OPEN_LIMIT }, (_, i) => ({
      side: i % 2 === 0 ? RangeSide.Sell : RangeSide.Buy,
      priceTick: 20_000 + i * 200,
    }));
    const oversized = await opening(account, selections, 32_000_000n, 32_000_000n);
    const auth = await authorization(oversized.order, oversized.steps);
    await send(auth.approval);
    const balances = () => Promise.all([asset, quote].map((token) => token.read.balanceOf([owner.account.address])));
    const before = await balances();
    await assert.rejects(
      () => client.call({ ...auth.approved, account: owner.account.address, gas: MAX_TRANSACTION_GAS }),
      /GS013|out of gas/i,
    );
    assert.deepEqual(await balances(), before);
    assert.equal(await nonce(account), 0n);
    assert.deepEqual(await yld.read.getEarnPositions([account, 0n, 1n]), []);
    assert.equal((await range.read.positions([account]))[4], 0n);

    const measured = selections.slice(0, 24);
    const { order, steps, allocations } = await opening(account, measured, 12_000_000n, 12_000_000n);
    const openGas = await execute(order, steps);
    const canonical = allocations.map((tick) => tick.pool.priceTick).sort((a, b) => a - b);
    const closeGas = await execute(
      await execution(account, RangeAction.Close),
      canonical.map((priceTick) => manage(priceTick)),
    );
    t.diagnostic(
      `${RANGE_OPEN_LIMIT} funded ticks exceed the ${MAX_TRANSACTION_GAS} gas budget when all ticks are missing. ${measured.length} funded ticks: Open ${openGas} gas, Close ${closeGas} gas.`,
    );
    assert.ok(openGas < MAX_TRANSACTION_GAS && closeGas < MAX_TRANSACTION_GAS);
    assert.equal((await range.read.positions([account]))[4], 0n);
  });
});
