import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import {
  DATA_SUFFIX,
  actionData,
  accruedMultiplyYield,
  authorizeMultiply,
  authorizePositionSafe,
  confirmMultiplyBalance,
  deployPositionAccount,
  EthereumClient,
  emptyMultiplyPosition,
  formatRatio,
  MULTIPLY_TERM,
  multiplyAbi,
  multiplyApproval,
  multiplyCall,
  multiplyContractSignature,
  multiplyKind,
  multiplyMarket,
  multiplyPayout,
  multiplyRecoveryProceeds,
  predictPositionAccount,
  readPositionAccount,
  simulateMultiplyExecution,
  setMultiplyPosition,
  snappedPrice,
  validateMultiplyRentals,
  type MultiplyExecution,
  type MultiplyState,
} from "@yld-cx/sdk/ethereum";
import {
  assertSafeExecution,
  proxyCodeHash,
  safeAbi,
  safeDeployment,
  verifySafeDeployment,
  type SafeCall,
} from "@yld-cx/sdk/safe";
import {
  createPublicClient,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  getAddress,
  http,
  maxUint256,
  parseAbi,
  parseAbiParameters,
  parseEventLogs,
  zeroHash,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import {
  CLASSIC_ROUTING,
  maximumSwapInput,
  minimumSwapOutput,
  permit2Abi,
  ROUTE_VERSION,
  SwapTradeType,
  validateAgentSwap,
  validateExactOutputSwap,
} from "@yld-cx/sdk/uniswap";
import { deployCore } from "../test/helpers/deploy.js";
import { BASE_RPC_URL } from "../hardhat.config.js";
import fixtures from "../../../product/tests/fixtures/safe-runtime.json" with { type: "json" };
import resolver from "../deployments/resolver.json" with { type: "json" };

describe("Multiply with canonical Safe bytecode", async () => {
  const { viem, networkHelpers, networkName } = await network.create();
  const client = await viem.getPublicClient();
  const [wallet, relayer] = await viem.getWalletClients();
  // Hardhat and the SDK carry separate versions of viem.
  const sdkClient = client as unknown as ConstructorParameters<typeof EthereumClient>[0];
  const sdkWallet = wallet as unknown as Parameters<ReturnType<typeof authorizeMultiply>["sign"]>[0];
  const readPosition = (address: Address, account: Address) =>
    client.readContract({
      address,
      abi: multiplyAbi,
      functionName: "positions",
      args: [account],
    });
  const chainId = await client.getChainId();
  const baseBlock = await client.getBlockNumber();
  const onBase = networkName === "baseFork";
  if (onBase) {
    await verifySafeDeployment(sdkClient, 8453, "position");
  } else {
    for (const [address, code] of Object.entries(fixtures.contracts))
      await networkHelpers.setCode(address as Address, code as Hex);
  }
  const usdc = await viem.deployContract("MockERC20", ["USDC", "USDC", 6]);
  const token = await viem.deployContract("MockERC20", ["Token", "TOKEN", 6]);
  const yld = await deployCore(viem, relayer.account.address);
  const repayData = (positionId: bigint, maxYieldAsset: bigint) =>
    encodeFunctionData({ abi: yld.abi, functionName: "repay", args: [positionId, maxUint256, maxYieldAsset] });
  const router = await viem.deployContract("MultiplySwapMock");
  const morpho = onBase
    ? getAddress(resolver.chains["8453"].morpho.toLowerCase())
    : (await viem.deployContract("ResolverMorphoMock")).address;
  const executor = await viem.deployContract("YieldMultiplyHarness", [
    yld.address,
    morpho,
    usdc.address,
    safeDeployment.multiSend,
    safeDeployment.singleton,
    proxyCodeHash,
  ]);
  const sdk = new EthereumClient(sdkClient, "eip155:8453", {
    address: yld.address,
    runtimeCodeHash: zeroHash,
  });
  const market = { ...multiplyMarket("base", token.address), quoteToken: usdc.address };
  const funding = 5_000_000n;
  const size = 10n * funding;
  const flash = size - funding;
  await usdc.write.mint([morpho, 1_000_000_000n]);
  await usdc.write.mint([wallet.account.address, 1_000_000_000n]);
  const { result: pairId } = await yld.simulate.createPair([usdc.address, token.address, 100, 7n]);
  await yld.write.createPair([usdc.address, token.address, 100, 7n]);
  const direction = BigInt(usdc.address) < BigInt(token.address) ? 0 : 1;
  const { result: tick } = await yld.simulate.createTick([pairId, direction, 0]);
  await yld.write.createTick([pairId, direction, 0]);
  await usdc.write.approve([yld.address, 500_000_000n]);
  await yld.write.supply([tick, 500_000_000n, false, 0n, maxUint256, relayer.account.address]);

  async function snapshot(owner: Address): Promise<MultiplyState> {
    const block = await client.getBlock();
    const [amount, size, nonce] = await readPosition(executor.address, predictPositionAccount(owner, market));
    return {
      ...(await readPositionAccount(sdk, owner, market, block.number)),
      owner,
      block,
      market: { ...market, chainId: chainId as typeof market.chainId },
      position: { amount, size, nonce },
      rentals: [],
      side: null,
      maturity: null,
      valid: false,
    };
  }
  function order(state: MultiplyState, kind: number): MultiplyExecution {
    return {
      account: state.account,
      owner: state.owner,
      nonce: state.nonce,
      deadline: state.block.timestamp + 120n,
      flashAmount: 0n,
      funding: 0n,
      minimumReturn: 0n,
      rentalCount: 0,
      kind,
    };
  }
  const send = async (call: SafeCall, signer = wallet) => {
    const dataSuffix = call.data === "0x" ? undefined : DATA_SUFFIX[chainId];
    const hash = await signer.sendTransaction({ ...call, dataSuffix });
    if (dataSuffix)
      assert.equal(
        (await client.getTransaction({ hash })).input.toLowerCase(),
        (call.data + dataSuffix.slice(2)).toLowerCase(),
      );
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return receipt;
  };
  function swap(input: Address, output: Address, paid: bigint, received: bigint) {
    return [
      multiplyApproval(input, router.address, paid),
      multiplyCall(
        router.address,
        encodeFunctionData({
          abi: router.abi,
          functionName: "swap",
          args: [input, output, paid, received],
        }),
      ),
      multiplyApproval(input, router.address, 0n),
    ];
  }
  function openingMetadata(address: Address, state: MultiplyState, amount: bigint, size: bigint) {
    return setMultiplyPosition(address, { amount, size, nonce: state.nonce + 1n });
  }
  async function onlyRental(account: Address) {
    const ids = await yld.read.getUsePositions([account, 0n, 2n]);
    assert.equal(ids.length, 1);
    const [id] = ids;
    return { ...(await yld.read.getPosition([id])), id };
  }
  function pumpCalls(open: MultiplyExecution, state: MultiplyState) {
    const received = open.flashAmount;
    const committed = state.usdcBalance + open.funding;
    const amounts = open.rentalCount === 2 ? [received / 2n, received - received / 2n] : [received];
    return [
      confirmMultiplyBalance(executor.address, state.market.token, state.tokenBalance),
      ...swap(usdc.address, token.address, state.usdcBalance + open.funding + open.flashAmount, received),
      multiplyApproval(token.address, yld.address, received),
      ...amounts.map((amount) =>
        multiplyCall(
          yld.address,
          actionData({
            kind: "use",
            tickId: tick,
            amount,
            maxFullTermYieldAsset: open.flashAmount,
            deadline: open.deadline,
          }),
        ),
      ),
      multiplyApproval(token.address, yld.address, 0n),
      openingMetadata(executor.address, state, committed, committed + open.flashAmount),
    ];
  }

  it("uses a predicted prefunded Safe, relayed EOA signatures, and atomic repayment and payout", async (t) => {
    const restore = await networkHelpers.takeSnapshot();
    t.after(() => restore.restore());
    const owner = wallet.account.address;
    const before = await snapshot(owner);
    assert.equal(before.deployed, false);
    await usdc.write.transfer([before.account, funding]);
    const deployed = await send(deployPositionAccount(owner, market));
    let state = await snapshot(owner);
    assert.equal(state.account, before.account);
    assert.equal(state.usdcBalance, funding);
    assert.equal(state.nonce, 0n);
    const open = { ...order(state, multiplyKind.open), flashAmount: flash, rentalCount: 1 };
    const auth = authorizeMultiply(executor.address, state, open, pumpCalls(open, state));
    const signature = await auth.sign(sdkWallet);
    await assert.rejects(client.call({ ...auth.execute(auth.approvedSignature), account: relayer.account.address }));
    const configChange = multiplyCall(
      state.account,
      encodeFunctionData({
        abi: parseAbi(["function enableModule(address module)"]),
        functionName: "enableModule",
        args: [relayer.account.address],
      }),
    );
    const unsafe = authorizeMultiply(executor.address, state, open, [...pumpCalls(open, state), configChange]);
    await assert.rejects(
      client.call({
        ...unsafe.execute(await unsafe.sign(sdkWallet)),
        account: relayer.account.address,
      }),
    );
    const opened = await send(auth.execute(signature), relayer);
    assertSafeExecution(opened, state.account, auth.safeTxHash);
    const [amount, actualSize, nonce] = await readPosition(executor.address, state.account);
    assert.deepEqual([amount, actualSize, nonce], [funding, size, state.nonce + 1n]);
    const position = await onlyRental(state.account);
    assert.equal(position.maturity - position.openedAt, MULTIPLY_TERM);
    assert.equal(position.user.toLowerCase(), state.account.toLowerCase());

    state = await snapshot(owner);
    const repayment = flash + position.fullTermYieldAsset;
    const close = { ...order(state, multiplyKind.close), flashAmount: repayment, minimumReturn: funding };
    const closeCalls = [
      multiplyApproval(usdc.address, yld.address, repayment),
      multiplyCall(yld.address, repayData(position.id, position.fullTermYieldAsset)),
      multiplyApproval(usdc.address, yld.address, 0n),
      ...swap(token.address, usdc.address, position.quotePrincipal, size + funding),
      setMultiplyPosition(executor.address, emptyMultiplyPosition),
    ];
    const exit = authorizeMultiply(executor.address, state, close, closeCalls);
    const started = performance.now();
    const simulated = await simulateMultiplyExecution(sdk, executor.address, state, exit, []).catch(
      (error: unknown) => {
        if (!(error instanceof Error) || error.name !== "MethodNotSupportedRpcError") throw error;
        t.diagnostic("EDR lacks eth_simulateV1. Testing the exact hash approval and Close on a restored snapshot.");
        return undefined;
      },
    );
    let preview = simulated?.returnAmount;
    if (preview === undefined) {
      const undo = await networkHelpers.takeSnapshot();
      try {
        await send(exit.approval);
        const { data } = await client.call({ ...exit.execute(exit.approvedSignature), account: owner });
        assert.ok(data);
        preview = decodeFunctionResult({ abi: multiplyAbi, functionName: "execute", data });
      } finally {
        await undo.restore();
      }
    }
    const simulationMs = performance.now() - started;
    const ownerBefore = await usdc.read.balanceOf([owner]);
    const closed = await send(exit.execute(await exit.sign(sdkWallet)), relayer);
    const received = multiplyPayout(closed, executor.address, state.account, owner);
    assert.equal(received, (await usdc.read.balanceOf([owner])) - ownerBefore);
    assert.ok(preview - received <= 10n && received - preview <= 10n);
    assert.deepEqual(await readPosition(executor.address, state.account), [0n, 0n, 0n]);
    assert.equal(await usdc.read.allowance([executor.address, morpho]), 0n);
    assert.equal(await usdc.read.balanceOf([morpho]), 1_000_000_000n);
    assert.equal((await snapshot(owner)).nonce, 2n);
    t.diagnostic(
      JSON.stringify({
        provider: networkName,
        amountUSDC: 5,
        multiplier: 10,
        deploymentGas: String(deployed.gasUsed),
        openGas: String(opened.gasUsed),
        closeGas: String(closed.gasUsed),
        simulationMs,
      }),
    );
  });

  it("tracks Safe nonce across concurrent rentals, manual transactions and external settlement", async (t) => {
    const restore = await networkHelpers.takeSnapshot();
    t.after(() => restore.restore());
    const owner = wallet.account.address;
    await send(deployPositionAccount(owner, market));
    let state = await snapshot(owner);
    await send(multiplyApproval(usdc.address, executor.address, funding));
    const open = { ...order(state, multiplyKind.open), flashAmount: flash, funding, rentalCount: 2 };
    const auth = authorizeMultiply(executor.address, state, open, pumpCalls(open, state));
    const [collateral] = await yld.read.quoteUse([tick, 1_000_000n]);
    await token.write.mint([relayer.account.address, collateral]);
    await send(multiplyApproval(token.address, yld.address, collateral), relayer);
    await send(
      multiplyCall(
        yld.address,
        actionData({
          kind: "use",
          tickId: tick,
          amount: 1_000_000n,
          maxFullTermYieldAsset: 1_000_000n,
          deadline: open.deadline,
        }),
      ),
      relayer,
    );
    const unrelated = await onlyRental(relayer.account.address);
    const execution = auth.execute(await auth.sign(sdkWallet));
    await assert.rejects(client.call({ ...execution, account: relayer.account.address }));
    const ownerBefore = await usdc.read.balanceOf([owner]);
    const opened = await send(execution);
    assertSafeExecution(opened, state.account, auth.safeTxHash);
    const [fundingTransfer] = parseEventLogs({
      abi: erc20Abi,
      eventName: "Transfer",
      logs: opened.logs.filter(({ address }) => address.toLowerCase() === usdc.address.toLowerCase()),
    });
    assert.deepEqual(fundingTransfer?.args, { from: getAddress(owner), to: state.account, value: funding });
    assert.equal(await usdc.read.balanceOf([owner]), ownerBefore - funding);
    assert.equal(await usdc.read.allowance([owner, executor.address]), 0n);
    state = await snapshot(owner);
    const ids = await yld.read.getUsePositions([state.account, 0n, 3n]);
    assert.equal(ids.length, 2);
    assert.ok(ids.every((id) => id > unrelated.id));
    assert.equal(state.position.nonce, open.nonce + 1n);
    assert.equal(state.position.nonce, state.nonce);
    const tickState = await yld.read.getTick([tick]);
    // The validator uses identity, status, timestamps and market tokens from these views.
    const rentals = (await Promise.all(
      ids.map(async (id) => ({ ...(await yld.read.getPosition([id])), id, tick: tickState })),
    )) as unknown as Parameters<typeof validateMultiplyRentals>[0];
    assert.equal(validateMultiplyRentals(rentals, state.position, state.account, state.market, state.nonce), "pump");

    const [first, remaining] = rentals;
    await networkHelpers.time.increaseTo(first.maturity);
    await send(multiplyCall(yld.address, actionData({ kind: "close", positionId: first.id })), relayer);
    assert.deepEqual(await yld.read.getUsePositions([state.account, 0n, 3n]), [remaining.id]);
    state = await snapshot(owner);
    assert.equal(
      validateMultiplyRentals([remaining], state.position, state.account, state.market, state.nonce),
      "pump",
    );

    const partial = await networkHelpers.takeSnapshot();
    const manual = authorizePositionSafe(state, [
      confirmMultiplyBalance(executor.address, usdc.address, state.usdcBalance),
    ]);
    await send(manual.execution);
    state = await snapshot(owner);
    assert.equal(state.nonce, state.position.nonce + 1n);
    assert.equal(validateMultiplyRentals([remaining], state.position, state.account, state.market, state.nonce), null);
    await partial.restore();
    state = await snapshot(owner);

    await send(multiplyCall(yld.address, actionData({ kind: "close", positionId: remaining.id })), relayer);
    assert.deepEqual(await yld.read.getUsePositions([state.account, 0n, 3n]), []);
    const settled = await snapshot(owner);
    assert.equal(settled.nonce, state.position.nonce);
    assert.deepEqual(settled.position, state.position);
    await usdc.write.mint([state.account, 100n]);
    await token.write.mint([state.account, 50n]);
    state = await snapshot(owner);
    const transfer = (asset: Address, amount: bigint) =>
      multiplyCall(
        asset,
        encodeFunctionData({
          abi: erc20Abi,
          functionName: "transfer",
          args: [owner, amount],
        }),
      );
    const clear = setMultiplyPosition(executor.address, emptyMultiplyPosition);
    const recovery = authorizePositionSafe(state, [transfer(usdc.address, 100n), transfer(token.address, 50n), clear]);
    const flashed = await usdc.read.balanceOf([morpho]);
    const receipt = await send(await recovery.sign(sdkWallet), relayer);
    assert.deepEqual(multiplyRecoveryProceeds(receipt, { state, minimumReturn: 100n, directToken: 50n }), {
      returned: 100n,
      returnedToken: 50n,
    });
    assert.equal(await usdc.read.balanceOf([morpho]), flashed);
    state = await snapshot(owner);
    assert.deepEqual(state.position, emptyMultiplyPosition);
    assert.equal(state.usdcBalance + state.tokenBalance, 0n);
    const zeroRecovery = await send(authorizePositionSafe(state, [clear]).execution);
    assert.deepEqual(multiplyRecoveryProceeds(zeroRecovery, { state, minimumReturn: 0n, directToken: 0n }), {
      returned: 0n,
      returnedToken: 0n,
    });
    state = await snapshot(owner);
    await usdc.write.mint([state.account, 17n]);
    state = await snapshot(owner);
    await send(multiplyApproval(usdc.address, executor.address, funding));
    const reopen = { ...order(state, multiplyKind.open), flashAmount: flash, funding, rentalCount: 1 };
    const next = authorizeMultiply(executor.address, state, reopen, pumpCalls(reopen, state));
    await send(next.execute(await next.sign(sdkWallet)));
    const reopened = await snapshot(owner);
    assert.equal(reopened.position.nonce, reopen.nonce + 1n);
    assert.equal(reopened.position.amount, funding + 17n);
    assert.equal(await usdc.read.allowance([owner, executor.address]), 0n);
  });

  it("batches deployment, exact funding approval and hash approval from a contract owner", async (t) => {
    const restore = await networkHelpers.takeSnapshot();
    t.after(() => restore.restore());
    const smart = await viem.deployContract("MultiplyOwnerMock", [wallet.account.address]);
    const state = await snapshot(smart.address);
    await usdc.write.mint([smart.address, funding]);
    const open = {
      ...order(state, multiplyKind.open),
      funding,
      flashAmount: flash,
      rentalCount: 1,
    };
    const auth = authorizeMultiply(executor.address, state, open, pumpCalls(open, state));
    const calls = [
      deployPositionAccount(smart.address, market),
      multiplyApproval(usdc.address, executor.address, funding),
      auth.approval,
      auth.execute(auth.approvedSignature),
    ];
    const hash = await smart.write.execute([calls.map(({ to }) => to), calls.map(({ data }) => data)]);
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    assert.equal((await snapshot(smart.address)).position.amount, funding);
    assert.equal(await usdc.read.balanceOf([smart.address]), 0n);
    assert.equal(await usdc.read.allowance([smart.address, executor.address]), 0n);
    assert.deepEqual(
      await client.readContract({
        address: state.account,
        abi: safeAbi,
        functionName: "getOwners",
      }),
      [getAddress(smart.address.toLowerCase())],
    );
    const active = await snapshot(smart.address);
    const rental = await onlyRental(active.account);
    const repayment = flash + rental.fullTermYieldAsset;
    const close = { ...order(active, multiplyKind.close), flashAmount: repayment };
    const exit = authorizeMultiply(executor.address, active, close, [
      multiplyApproval(usdc.address, yld.address, repayment),
      multiplyCall(yld.address, repayData(rental.id, rental.fullTermYieldAsset)),
      multiplyApproval(usdc.address, yld.address, 0n),
      ...swap(token.address, usdc.address, rental.quotePrincipal, size),
      setMultiplyPosition(executor.address, emptyMultiplyPosition),
    ]);
    const signature = await wallet.signTypedData({
      ...exit.typedData,
      account: wallet.account.address,
    });
    const closed = await send(exit.execute(multiplyContractSignature(smart.address, signature)), relayer);
    assert.ok(multiplyPayout(closed, executor.address, active.account, smart.address) > 0n);
    const postClose = await snapshot(smart.address);
    const { approvedCalls } = authorizePositionSafe(postClose, [
      setMultiplyPosition(executor.address, emptyMultiplyPosition),
    ]);
    await assert.rejects(client.call({ ...approvedCalls[1], account: relayer.account.address }));
    const recovered = await smart.write.execute([
      approvedCalls.map(({ to }) => to),
      approvedCalls.map(({ data }) => data),
    ]);
    assertSafeExecution(await client.waitForTransactionReceipt({ hash: recovered }), postClose.account);
    assert.equal((await snapshot(smart.address)).nonce, postClose.nonce + 1n);
    await assert.rejects(client.call({ ...approvedCalls[1], account: relayer.account.address }));
  });
  it("opens and closes through a canonical Coinbase Smart Wallet batch", { skip: !onBase }, async (t) => {
    const restore = await networkHelpers.takeSnapshot();
    t.after(() => restore.restore());
    const factory = "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842";
    const factoryAbi = parseAbi(["function createAccount(bytes[] owners,uint256 nonce) payable returns(address)"]);
    const owners = [encodeAbiParameters(parseAbiParameters("address"), [wallet.account.address])];
    const args = [owners, 68n] as const;
    const { result: owner } = await client.simulateContract({
      address: factory,
      abi: factoryAbi,
      functionName: "createAccount",
      args,
      account: wallet.account.address,
    });
    await send(multiplyCall(factory, encodeFunctionData({ abi: factoryAbi, functionName: "createAccount", args })));
    const batchAbi = parseAbi(["function executeBatch((address target,uint256 value,bytes data)[] calls) payable"]);
    const batch = (calls: SafeCall[]) =>
      send(
        multiplyCall(
          owner,
          encodeFunctionData({
            abi: batchAbi,
            functionName: "executeBatch",
            args: [calls.map(({ to, value, data }) => ({ target: to, value: value ?? 0n, data: data ?? "0x" }))],
          }),
        ),
      );
    await usdc.write.mint([owner, funding]);
    const initial = await snapshot(owner);
    const open = {
      ...order(initial, multiplyKind.open),
      funding,
      flashAmount: flash,
      rentalCount: 1,
    };
    const entry = authorizeMultiply(executor.address, initial, open, pumpCalls(open, initial));
    await batch([
      deployPositionAccount(owner, market),
      multiplyApproval(usdc.address, executor.address, funding),
      entry.approval,
      entry.approvedExecution,
    ]);
    const active = await snapshot(owner);
    assert.deepEqual([active.position.amount, active.position.size], [funding, size]);
    assert.equal(await usdc.read.allowance([owner, executor.address]), 0n);
    const rental = await onlyRental(active.account);
    const repayment = flash + rental.fullTermYieldAsset;
    const close = { ...order(active, multiplyKind.close), flashAmount: repayment };
    const exit = authorizeMultiply(executor.address, active, close, [
      multiplyApproval(usdc.address, yld.address, repayment),
      multiplyCall(yld.address, repayData(rental.id, rental.fullTermYieldAsset)),
      multiplyApproval(usdc.address, yld.address, 0n),
      ...swap(token.address, usdc.address, rental.quotePrincipal, size),
      setMultiplyPosition(executor.address, emptyMultiplyPosition),
    ]);
    const receipt = await batch([exit.approval, exit.approvedExecution]);
    assert.ok(multiplyPayout(receipt, executor.address, active.account, owner) > 0n);
    assert.equal((await snapshot(owner)).position.amount, 0n);
  });

  it("benchmarks the opening and closing gas matrix with canonical Safe bytecode", { skip: onBase }, async (t) => {
    const restore = await networkHelpers.takeSnapshot();
    t.after(() => restore.restore());
    const owner = wallet.account.address;
    await send(deployPositionAccount(owner, market));
    for (const amountUSDC of [1n, 5n, 10n]) {
      for (const multiplier of [2n, 5n, 10n, 20n, 25n]) {
        const amount = amountUSDC * 1_000_000n;
        const target = amount * multiplier;
        const loan = target - amount;
        await send(multiplyApproval(usdc.address, executor.address, amount));
        let state = await snapshot(owner);
        const open = {
          ...order(state, multiplyKind.open),
          flashAmount: loan,
          funding: amount,
          rentalCount: 1,
        };
        const authorization = authorizeMultiply(executor.address, state, open, pumpCalls(open, state));
        const opened = await send(authorization.execute(await authorization.sign(sdkWallet)));
        state = await snapshot(owner);
        assert.equal(state.position.size, target);
        const rental = await onlyRental(state.account);
        const repay = loan + rental.fullTermYieldAsset;
        const close = { ...order(state, multiplyKind.close), flashAmount: repay };
        const settle = authorizeMultiply(executor.address, state, close, [
          multiplyApproval(usdc.address, yld.address, repay),
          multiplyCall(yld.address, repayData(rental.id, rental.fullTermYieldAsset)),
          multiplyApproval(usdc.address, yld.address, 0n),
          ...swap(token.address, usdc.address, rental.quotePrincipal, target),
          setMultiplyPosition(executor.address, emptyMultiplyPosition),
        ]);
        const closed = await send(settle.execute(await settle.sign(sdkWallet)), relayer);
        const paid = multiplyPayout(closed, executor.address, state.account, owner);
        const yieldPaid = amount - paid;
        assert.ok(yieldPaid > 0n && yieldPaid <= rental.fullTermYieldAsset);
        t.diagnostic(
          JSON.stringify({
            amountUSDC: String(amountUSDC),
            multiplier: String(multiplier),
            openGas: String(opened.gasUsed),
            closeGas: String(closed.gasUsed),
            fullTermYield: String(rental.fullTermYieldAsset),
            realizedYield: String(yieldPaid),
            breakEvenMoveBpsAtFullTerm: String((rental.fullTermYieldAsset * 10_000n + target - 1n) / target),
          }),
        );
      }
    }
  });

  it("round-trips real Base USDC and WETH through Permit2, Uniswap and Morpho", { skip: !onBase }, async (t) => {
    const restore = await networkHelpers.takeSnapshot();
    t.after(() => restore.restore());
    const stable: Address = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
    const weth: Address = "0x4200000000000000000000000000000000000006";
    const config = resolver.chains["8453"];
    const universalRouter = getAddress(config.router.toLowerCase());
    const permit2 = getAddress(config.permit2.toLowerCase());
    const owner = wallet.account.address;
    const poolMarket = multiplyMarket("base", weth);
    const periphery = await viem.deployContract("YieldMultiplyHarness", [
      yld.address,
      morpho,
      stable,
      safeDeployment.multiSend,
      safeDeployment.singleton,
      proxyCodeHash,
    ]);
    await networkHelpers.impersonateAccount(morpho);
    try {
      await networkHelpers.setBalance(morpho, 1_000_000_000_000_000_000n);
      const funded = await viem.getWalletClient(morpho);
      await send(
        multiplyCall(
          stable,
          encodeFunctionData({
            abi: erc20Abi,
            functionName: "transfer",
            args: [owner, 1_000_000_000n],
          }),
        ),
        funded as typeof wallet,
      );
    } finally {
      await networkHelpers.stopImpersonatingAccount(morpho);
    }

    let routeRequests = 0;
    async function route(
      swapper: Address,
      from: Address,
      to: Address,
      amount: bigint,
      deadline: bigint,
      recipient?: Address,
    ) {
      ++routeRequests;
      const path = encodePacked(["address", "uint24", "address"], [from, 500, to]);
      const {
        result: [output],
      } = await client.simulateContract({
        address: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
        abi: parseAbi([
          "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256,uint160[],uint32[],uint256)",
        ]),
        functionName: "quoteExactInput",
        args: [path, amount],
      });
      const minimum = minimumSwapOutput(output, 0.5);
      const data = encodeFunctionData({
        abi: parseAbi(["function execute(bytes,bytes[],uint256) payable"]),
        functionName: "execute",
        args: [
          "0x00",
          [
            encodeAbiParameters(parseAbiParameters("address, uint256, uint256, bytes, bool, uint256[]"), [
              recipient ?? swapper,
              amount,
              minimum,
              path,
              true,
              [],
            ]),
          ],
          deadline,
        ],
      });
      const input = {
        chainId: 8453,
        tokenIn: from,
        tokenOut: to,
        amount: String(amount),
        swapper,
        ...(recipient ? { recipient } : {}),
        slippage: 0.5,
        deadline: Number(deadline),
      } as const;
      const quote = {
        chainId: 8453,
        swapper,
        tokenIn: from,
        tokenOut: to,
        amountIn: String(amount),
        minimumAmountOut: String(minimum),
        estimatedAmountOut: String(output),
        routing: CLASSIC_ROUTING,
        routeVersion: ROUTE_VERSION,
        routeId: "base-fork-v3",
        quotedAt: Date.now(),
        expiresAt: Number(deadline) * 1000,
        transaction: { to: universalRouter, data, value: "0", chainId: 8453 },
      } as const;
      validateAgentSwap(quote, input, 1n);
      const permit = (limit: bigint, expiry: number) =>
        multiplyCall(
          permit2,
          encodeFunctionData({
            abi: permit2Abi,
            functionName: "approve",
            args: [from, universalRouter, limit, expiry],
          }),
        );
      return {
        minimum,
        calls: [
          multiplyApproval(from, permit2, amount),
          permit(amount, Number(deadline)),
          multiplyCall(universalRouter, data),
          permit(0n, 0),
          multiplyApproval(from, permit2, 0n),
        ],
      };
    }

    async function stateForPool(): Promise<MultiplyState> {
      const block = await client.getBlock();
      const positionAccount = await readPositionAccount(sdk, owner, poolMarket, block.number);
      const [amount, size, nonce] = await readPosition(periphery.address, positionAccount.account);
      return {
        ...positionAccount,
        owner,
        block,
        market: poolMarket,
        position: { amount, size, nonce },
        rentals: [],
        side: null,
        maturity: null,
        valid: false,
      };
    }

    let state = await stateForPool();
    const deploymentReceipt = await send(deployPositionAccount(owner, poolMarket));
    await send(multiplyApproval(stable, periphery.address, funding));
    const poolPair = (await yld.simulate.createPair([stable, weth, 100, 7n])).result;
    await yld.write.createPair([stable, weth, 100, 7n]);
    const maxFunding = 250_000_000n;
    await send(multiplyApproval(stable, yld.address, maxFunding));
    const deadline = state.block.timestamp + 300n;
    const buy = await route(state.account, stable, weth, size, deadline);
    // Set the seven-day test tick from the guaranteed opening swap output.
    const rawPrice = formatRatio(buy.minimum * 999n, flash * 1000n, 18);
    const price = snappedPrice(rawPrice, 0, 0, 100);
    const pumpDirection = BigInt(stable) < BigInt(weth) ? 0 : 1;
    const poolTick = (await yld.simulate.createTick([poolPair, pumpDirection, price.priceTick])).result;
    await yld.write.createTick([poolPair, pumpDirection, price.priceTick]);
    await yld.write.supply([poolTick, maxFunding, false, 0n, maxUint256, relayer.account.address]);
    state = await stateForPool();
    const [locked, fullYield] = await yld.read.quoteUse([poolTick, flash]);
    assert.ok(locked < buy.minimum);
    const open = {
      ...order(state, multiplyKind.open),
      deadline,
      flashAmount: flash,
      funding,
      rentalCount: 1,
    };
    const opening = authorizeMultiply(periphery.address, state, open, [
      confirmMultiplyBalance(periphery.address, weth, state.tokenBalance),
      ...buy.calls,
      multiplyApproval(weth, yld.address, locked),
      multiplyCall(
        yld.address,
        actionData({ kind: "use", tickId: poolTick, amount: flash, maxFullTermYieldAsset: fullYield, deadline }),
      ),
      multiplyApproval(weth, yld.address, 0n),
      openingMetadata(periphery.address, state, funding, size),
    ]);
    const opened = await send(opening.execute(await opening.sign(sdkWallet)));
    state = await stateForPool();
    assert.equal(state.position.amount, funding);
    assert.equal(state.position.size, size);
    const rental = await onlyRental(state.account);
    const repaymentYield = accruedMultiplyYield(rental, deadline);
    const closing = {
      ...order(state, multiplyKind.close),
      deadline,
      flashAmount: flash + repaymentYield,
    };
    const sell = await route(state.account, weth, stable, rental.quotePrincipal + state.tokenBalance, deadline);
    assert.ok(sell.minimum > closing.flashAmount);
    closing.minimumReturn = sell.minimum - closing.flashAmount;
    const exit = authorizeMultiply(periphery.address, state, closing, [
      multiplyApproval(stable, yld.address, closing.flashAmount),
      multiplyCall(yld.address, repayData(rental.id, repaymentYield)),
      multiplyApproval(stable, yld.address, 0n),
      ...sell.calls,
      setMultiplyPosition(periphery.address, emptyMultiplyPosition),
    ]);
    const closed = await send(exit.execute(await exit.sign(sdkWallet)), relayer);
    const payout = multiplyPayout(closed, periphery.address, state.account, owner);
    assert.ok(payout >= closing.minimumReturn);
    assert.deepEqual(await readPosition(periphery.address, state.account), [0n, 0n, 0n]);
    t.diagnostic(
      JSON.stringify({
        market: "WETH/USDC",
        deploymentGas: String(deploymentReceipt.gasUsed),
        openGas: String(opened.gasUsed),
        closeGas: String(closed.gasUsed),
        routeRequests,
        payoutUSDC: formatRatio(payout, 1_000_000n),
        fullTermYieldUSDC: formatRatio(rental.fullTermYieldAsset, 1_000_000n),
      }),
    );

    // Reuse the Safe for a Dump and close using the actual repayment against Base Permit2 and V3.
    state = await stateForPool();
    const dumpDeadline = state.block.timestamp + 300n;
    const dumpReference = await route(state.account, stable, weth, 2n * funding, dumpDeadline);
    const borrowed = dumpReference.minimum;
    const dumpSale = await route(state.account, weth, stable, borrowed, dumpDeadline);
    const dumpPrice = snappedPrice(formatRatio(dumpSale.minimum * 995n, borrowed * 1000n, 24), 0, 0, 100);
    const dumpTick = (await yld.simulate.createTick([poolPair, 1 - pumpDirection, dumpPrice.priceTick])).result;
    await yld.write.createTick([poolPair, 1 - pumpDirection, dumpPrice.priceTick]);
    const depositAbi = parseAbi(["function deposit() payable"]);
    await wallet.writeContract({ address: weth, abi: depositAbi, functionName: "deposit", value: 10n * borrowed });
    await send(multiplyApproval(weth, yld.address, 10n * borrowed));
    await yld.write.supply([dumpTick, 10n * borrowed, false, 0n, maxUint256, relayer.account.address]);
    await send(multiplyApproval(stable, periphery.address, funding));

    state = await stateForPool();
    const [dumpLocked, dumpYield] = await yld.read.quoteUse([dumpTick, borrowed]);
    const dumpOpen = {
      ...order(state, multiplyKind.open),
      deadline: dumpDeadline,
      flashAmount: dumpLocked - funding,
      funding,
      rentalCount: 1,
    };
    const dumpAuthorization = authorizeMultiply(periphery.address, state, dumpOpen, [
      multiplyApproval(stable, yld.address, dumpLocked),
      multiplyCall(
        yld.address,
        actionData({
          kind: "use",
          tickId: dumpTick,
          amount: borrowed,
          maxFullTermYieldAsset: dumpYield,
          deadline: dumpDeadline,
        }),
      ),
      multiplyApproval(stable, yld.address, 0n),
      ...dumpSale.calls,
      openingMetadata(periphery.address, state, funding, dumpSale.minimum),
    ]);
    const dumpOpened = await send(dumpAuthorization.execute(await dumpAuthorization.sign(sdkWallet)));

    state = await stateForPool();
    const dumpRental = await onlyRental(state.account);
    const maximumDebt = dumpRental.assetAmount + accruedMultiplyYield(dumpRental, dumpDeadline);
    const v4Quoter = "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47";
    const quoterAbi = parseAbi([
      "function quoteExactOutputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountIn,uint256 gasEstimate)",
    ]);
    const poolKey = { currency0: weth, currency1: stable, fee: 500, tickSpacing: 10, hooks: zeroAddress };
    // Quote the canonical WETH/USDC pool at the block from which the fork reads liquidity.
    const quoteClient = createPublicClient({
      chain: base,
      transport: http(BASE_RPC_URL, { timeout: 15_000, retryCount: 1 }),
    });
    const {
      result: [cost],
    } = await quoteClient.simulateContract({
      address: v4Quoter,
      abi: quoterAbi,
      functionName: "quoteExactOutputSingle",
      args: [{ poolKey, zeroForOne: false, exactAmount: maximumDebt, hookData: "0x" }],
      blockNumber: baseBlock,
    });
    const limit = maximumSwapInput(cost, 0.5);
    assert.ok(cost > 0n && limit < dumpLocked + state.usdcBalance);
    const swapData = encodeAbiParameters(parseAbiParameters("bytes,bytes[]"), [
      "0x080c0f",
      [
        encodeAbiParameters(
          parseAbiParameters(
            "((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 amountOut,uint128 amountInMaximum,uint256 minHopPriceX36,bytes hookData) swap",
          ),
          [
            {
              poolKey,
              zeroForOne: false,
              amountOut: maximumDebt,
              amountInMaximum: limit,
              minHopPriceX36: 0n,
              hookData: "0x",
            },
          ],
        ),
        encodeAbiParameters(parseAbiParameters("address,uint256"), [stable, limit]),
        encodeAbiParameters(parseAbiParameters("address,uint256"), [weth, maximumDebt]),
      ],
    ]);
    const data = encodeFunctionData({
      abi: parseAbi(["function execute(bytes,bytes[],uint256) payable"]),
      functionName: "execute",
      args: ["0x10", [swapData], dumpDeadline],
    });
    const input = {
      chainId: 8453,
      tokenIn: stable,
      tokenOut: weth,
      swapper: state.account,
      slippage: 0.5,
      amount: String(maximumDebt),
      tradeType: SwapTradeType.ExactOutput,
      deadline: Number(dumpDeadline),
    } as const;
    const maxSpend = validateExactOutputSwap(
      {
        ...input,
        estimatedAmountOut: String(maximumDebt),
        minimumAmountOut: String(maximumDebt),
        amountIn: String(cost),
        maximumAmountIn: String(limit),
        routeId: "base-fork-v4",
        routeVersion: ROUTE_VERSION,
        routing: CLASSIC_ROUTING,
        quotedAt: Date.now(),
        expiresAt: Number(dumpDeadline) * 1000,
        transaction: { to: universalRouter, data, value: "0", chainId: 8453 },
      },
      input,
    );
    const dumpClose = {
      ...order(state, multiplyKind.close),
      deadline: dumpDeadline,
      flashAmount: maxSpend > state.usdcBalance ? maxSpend - state.usdcBalance : 0n,
      minimumReturn: 1n,
    };
    const permit = (limit: bigint, deadline: number) =>
      multiplyCall(
        permit2,
        encodeFunctionData({
          abi: permit2Abi,
          functionName: "approve",
          args: [stable, universalRouter, limit, deadline],
        }),
      );
    const dumpExit = authorizeMultiply(periphery.address, state, dumpClose, [
      confirmMultiplyBalance(periphery.address, weth, state.tokenBalance),
      multiplyApproval(stable, permit2, maxSpend),
      permit(maxSpend, Number(dumpDeadline)),
      multiplyCall(universalRouter, data),
      permit(0n, 0),
      multiplyApproval(stable, permit2, 0n),
      multiplyApproval(weth, yld.address, maximumDebt),
      multiplyCall(yld.address, repayData(dumpRental.id, maximumDebt - dumpRental.assetAmount)),
      multiplyApproval(weth, yld.address, 0n),
      setMultiplyPosition(periphery.address, emptyMultiplyPosition),
    ]);
    const dumpClosed = await send(dumpExit.execute(await dumpExit.sign(sdkWallet)), relayer);
    assert.ok(multiplyPayout(dumpClosed, periphery.address, state.account, owner) > 0n);
    const afterDump = await stateForPool();
    assert.deepEqual(afterDump.position, emptyMultiplyPosition);
    assert.equal(
      afterDump.tokenBalance,
      maximumDebt -
        dumpRental.assetAmount -
        accruedMultiplyYield(dumpRental, (await client.getBlock({ blockNumber: dumpClosed.blockNumber })).timestamp),
    );
    const recoveryRoute = await route(
      afterDump.account,
      weth,
      stable,
      afterDump.tokenBalance,
      afterDump.block.timestamp + 120n,
      owner,
    );
    const recovery = authorizePositionSafe(afterDump, [
      ...recoveryRoute.calls,
      setMultiplyPosition(periphery.address, emptyMultiplyPosition),
    ]);
    const recovered = await send(await recovery.sign(sdkWallet), relayer);
    const proceeds = multiplyRecoveryProceeds(recovered, {
      state: afterDump,
      minimumReturn: recoveryRoute.minimum,
      directToken: 0n,
    });
    assert.ok(proceeds.returned >= recoveryRoute.minimum);
    assert.equal((await stateForPool()).tokenBalance, 0n);
    assert.equal(
      await client.readContract({
        address: weth,
        abi: erc20Abi,
        functionName: "allowance",
        args: [afterDump.account, permit2],
      }),
      0n,
    );
    t.diagnostic(
      JSON.stringify({
        side: "Dump",
        pool: "V4",
        openGas: String(dumpOpened.gasUsed),
        closeGas: String(dumpClosed.gasUsed),
        retainedWETH: String(afterDump.tokenBalance),
      }),
    );
    assert.equal(
      await client.readContract({
        address: stable,
        abi: erc20Abi,
        functionName: "allowance",
        args: [state.account, permit2],
      }),
      0n,
    );
    const [remainingPermit] = await client.readContract({
      address: permit2,
      abi: permit2Abi,
      functionName: "allowance",
      args: [state.account, stable, universalRouter],
    });
    assert.equal(remainingPermit, 0n);
  });

  it(
    "simulates temporary Safe deployment and owner authorization through the Base RPC",
    { skip: !onBase },
    async () => {
      const rpc = createPublicClient({ chain: base, transport: http(BASE_RPC_URL) });
      const owner = wallet.account.address;
      const account = predictPositionAccount(owner, market);
      assert.ok(!(await rpc.getCode({ address: account })));
      const hash = ("0x" + "12".repeat(32)) as Hex;
      const approve = multiplyCall(
        account,
        encodeFunctionData({
          abi: safeAbi,
          functionName: "approveHash",
          args: [hash],
        }),
      );
      const verify = multiplyCall(
        account,
        encodeFunctionData({
          abi: safeAbi,
          functionName: "approvedHashes",
          args: [owner, hash],
        }),
      );
      const simulation = await rpc.simulateCalls({
        account: owner,
        validation: false,
        calls: [deployPositionAccount(owner, market), approve, verify],
      });
      const [factory, approval, read] = simulation.results;
      assert.equal(factory.status, "success");
      assert.equal(approval.status, "success");
      assert.equal(read.status, "success");
      assert.equal(decodeFunctionResult({ abi: safeAbi, functionName: "approvedHashes", data: read.data }), 1n);
      assert.ok(!(await rpc.getCode({ address: account })));
    },
  );
});
