import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import {
  actionData,
  accruedMultiplyYield,
  authorizeMultiply,
  deployPositionAccount,
  EthereumClient,
  formatRatio,
  MULTIPLY_TERM,
  multiplyAbi,
  multiplyApproval,
  multiplyCall,
  multiplyContractSignature,
  multiplyKind,
  multiplyMarket,
  multiplyPayout,
  predictPositionAccount,
  readPositionAccount,
  simulateMultiplyExecution,
  snappedPrice,
  type MultiplyExecution,
  type MultiplyState,
} from "@yld-cx/sdk/ethereum";
import { safeAbi, safeDeployment, verifySafeDeployment, type SafeCall } from "@yld-cx/sdk/safe";
import {
  createPublicClient,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  getAddress,
  http,
  parseAbi,
  parseAbiParameters,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import { CLASSIC_ROUTING, minimumSwapOutput, permit2Abi, ROUTE_VERSION, validateAgentSwap } from "@yld-cx/sdk/uniswap";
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
  const onBase = networkName === "baseFork";
  if (onBase) {
    await verifySafeDeployment(sdkClient, 8453, "position");
  } else {
    for (const [address, code] of Object.entries(fixtures.contracts))
      await networkHelpers.setCode(address as Address, code as Hex);
  }
  const usdc = await viem.deployContract("MockERC20", ["USDC", "USDC", 6]);
  const token = await viem.deployContract("MockERC20", ["Token", "TOKEN", 6]);
  const yld = await viem.deployContract("YieldOrders", [relayer.account.address]);
  const router = await viem.deployContract("MultiplySwapMock");
  const morpho = onBase
    ? getAddress(resolver.chains["8453"].morpho.toLowerCase())
    : (await viem.deployContract("ResolverMorphoMock")).address;
  const executor = await viem.deployContract("YieldMultiply", [
    yld.address,
    morpho,
    usdc.address,
    safeDeployment.multiSend,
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
  const { result: pairId } = await yld.simulate.createPair([usdc.address, token.address]);
  await yld.write.createPair([usdc.address, token.address]);
  const direction = BigInt(usdc.address) < BigInt(token.address) ? 0 : 1;
  const { result: tick } = await yld.simulate.createTick([pairId, direction, 0, 7n]);
  await yld.write.createTick([pairId, direction, 0, 7n]);
  await usdc.write.approve([yld.address, 500_000_000n]);
  await yld.write.supply([tick, 500_000_000n, relayer.account.address]);

  async function snapshot(owner: Address): Promise<MultiplyState> {
    const block = await client.getBlock();
    const [amount, size, index] = await readPosition(executor.address, predictPositionAccount(owner, market));
    return {
      ...(await readPositionAccount(sdk, owner, market, block.number)),
      owner,
      block,
      market: { ...market, chainId: chainId as typeof market.chainId },
      position: { amount, size, index },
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
      token: token.address,
      nonce: state.nonce,
      deadline: state.block.timestamp + 120n,
      flashAmount: 0n,
      funding: 0n,
      minimumReturn: 0n,
      recoveryUSDC: 0n,
      recoveryToken: 0n,
      kind,
      prefunded: false,
    };
  }
  const send = async (call: SafeCall, signer = wallet) => {
    const hash = await signer.sendTransaction(call);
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
  function pumpCalls(open: MultiplyExecution, received = open.flashAmount) {
    const marker = (after: boolean) =>
      multiplyCall(
        executor.address,
        encodeFunctionData({
          abi: multiplyAbi,
          functionName: "measureSwap",
          args: [open, after],
        }),
      );
    return [
      marker(false),
      ...swap(usdc.address, token.address, open.funding + open.flashAmount, received),
      marker(true),
      multiplyApproval(token.address, yld.address, received),
      multiplyCall(
        yld.address,
        actionData({
          kind: "use",
          tickId: tick,
          amount: open.flashAmount,
          maxFullTermYieldAsset: open.flashAmount,
          deadline: open.deadline,
        }),
      ),
      multiplyApproval(token.address, yld.address, 0n),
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
    const open = { ...order(state, multiplyKind.pump), flashAmount: flash, funding, prefunded: true };
    const auth = authorizeMultiply(executor.address, state, open, pumpCalls(open));
    const signature = await auth.sign(sdkWallet);
    await assert.rejects(client.call({ ...auth.execute(auth.approvedSignature), account: relayer.account.address }));
    const opened = await send(auth.execute(signature), relayer);
    const [amount, actualSize, id] = await readPosition(executor.address, state.account);
    assert.deepEqual([amount, actualSize], [funding, size]);
    const position = await sdk.getUsePosition(id);
    assert.equal(position.maturity - position.openedAt, MULTIPLY_TERM);
    assert.equal(position.user.toLowerCase(), state.account.toLowerCase());

    state = await snapshot(owner);
    const repayment = flash + position.fullTermYieldAsset;
    const close = { ...order(state, multiplyKind.close), flashAmount: repayment, minimumReturn: funding };
    const closeCalls = [
      multiplyApproval(usdc.address, yld.address, repayment),
      multiplyCall(
        yld.address,
        actionData({ kind: "repay", positionId: id, maxYieldAsset: position.fullTermYieldAsset }),
      ),
      multiplyApproval(usdc.address, yld.address, 0n),
      ...swap(token.address, usdc.address, position.quotePrincipal, size + funding),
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

  it("batches deployment, exact funding approval and hash approval from a contract owner", async (t) => {
    const restore = await networkHelpers.takeSnapshot();
    t.after(() => restore.restore());
    const smart = await viem.deployContract("MultiplyOwnerMock", [wallet.account.address]);
    const state = await snapshot(smart.address);
    await usdc.write.mint([smart.address, funding]);
    const open = { ...order(state, multiplyKind.pump), funding, flashAmount: flash };
    const auth = authorizeMultiply(executor.address, state, open, pumpCalls(open));
    const calls = [
      deployPositionAccount(smart.address, market),
      multiplyApproval(usdc.address, state.account, funding),
      auth.approval,
      auth.execute(auth.approvedSignature),
    ];
    const hash = await smart.write.execute([calls.map(({ to }) => to), calls.map(({ data }) => data)]);
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    assert.equal((await snapshot(smart.address)).position.amount, funding);
    assert.equal(await usdc.read.balanceOf([smart.address]), 0n);
    assert.equal(await usdc.read.allowance([smart.address, state.account]), 0n);
    assert.deepEqual(
      await client.readContract({
        address: state.account,
        abi: safeAbi,
        functionName: "getOwners",
      }),
      [getAddress(smart.address.toLowerCase())],
    );
    const active = await snapshot(smart.address);
    const rental = await sdk.getUsePosition(active.position.index);
    const repayment = flash + rental.fullTermYieldAsset;
    const close = { ...order(active, multiplyKind.close), flashAmount: repayment };
    const exit = authorizeMultiply(executor.address, active, close, [
      multiplyApproval(usdc.address, yld.address, repayment),
      multiplyCall(
        yld.address,
        actionData({ kind: "repay", positionId: active.position.index, maxYieldAsset: rental.fullTermYieldAsset }),
      ),
      multiplyApproval(usdc.address, yld.address, 0n),
      ...swap(token.address, usdc.address, rental.quotePrincipal, size),
    ]);
    const signature = await wallet.signTypedData({
      ...exit.typedData,
      account: wallet.account.address,
    });
    const closed = await send(exit.execute(multiplyContractSignature(smart.address, signature)), relayer);
    assert.ok(multiplyPayout(closed, executor.address, active.account, smart.address) > 0n);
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
        await send(multiplyApproval(usdc.address, predictPositionAccount(owner, market), amount));
        let state = await snapshot(owner);
        const open = { ...order(state, multiplyKind.pump), flashAmount: loan, funding: amount };
        const authorization = authorizeMultiply(executor.address, state, open, pumpCalls(open));
        const opened = await send(authorization.execute(await authorization.sign(sdkWallet)), relayer);
        state = await snapshot(owner);
        assert.equal(state.position.size, target);
        const rental = await sdk.getUsePosition(state.position.index);
        const repay = loan + rental.fullTermYieldAsset;
        const close = { ...order(state, multiplyKind.close), flashAmount: repay };
        const settle = authorizeMultiply(executor.address, state, close, [
          multiplyApproval(usdc.address, yld.address, repay),
          multiplyCall(
            yld.address,
            actionData({ kind: "repay", positionId: state.position.index, maxYieldAsset: rental.fullTermYieldAsset }),
          ),
          multiplyApproval(usdc.address, yld.address, 0n),
          ...swap(token.address, usdc.address, rental.quotePrincipal, target),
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
    const stable = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
    const weth: Address = "0x4200000000000000000000000000000000000006";
    const config = resolver.chains["8453"];
    const universalRouter = getAddress(config.router.toLowerCase());
    const permit2 = getAddress(config.permit2.toLowerCase());
    const owner = wallet.account.address;
    const poolMarket = multiplyMarket("base", weth);
    const periphery = await viem.deployContract("YieldMultiply", [
      yld.address,
      morpho,
      stable,
      safeDeployment.multiSend,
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
    async function route(swapper: Address, from: Address, to: Address, amount: bigint, deadline: bigint) {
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
              swapper,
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
      const [amount, size, index] = await readPosition(periphery.address, positionAccount.account);
      return {
        ...positionAccount,
        owner,
        block,
        market: poolMarket,
        position: { amount, size, index },
        rentals: [],
        side: null,
        maturity: null,
        valid: false,
      };
    }

    let state = await stateForPool();
    const deploymentReceipt = await send(deployPositionAccount(owner, poolMarket));
    await send(multiplyApproval(stable, state.account, funding));
    const poolPair = (await yld.simulate.createPair([stable, weth])).result;
    await yld.write.createPair([stable, weth]);
    const maxFunding = 250_000_000n;
    await send(multiplyApproval(stable, yld.address, maxFunding));
    const deadline = state.block.timestamp + 300n;
    const buy = await route(state.account, stable, weth, size, deadline);
    // Set the seven-day test tick from the guaranteed opening swap output.
    const rawPrice = formatRatio(buy.minimum * 999n, flash * 1000n, 18);
    const price = snappedPrice(rawPrice, 0, 0, 1);
    const pumpDirection = BigInt(stable) < BigInt(weth) ? 0 : 1;
    const poolTick = (await yld.simulate.createTick([poolPair, pumpDirection, price.priceTick, 7n])).result;
    await yld.write.createTick([poolPair, pumpDirection, price.priceTick, 7n]);
    await yld.write.supply([poolTick, maxFunding, relayer.account.address]);
    state = await stateForPool();
    const [locked, fullYield] = await sdk.quoteUse(poolTick, flash);
    assert.ok(locked < buy.minimum);
    const open = { ...order(state, multiplyKind.pump), token: weth, deadline, flashAmount: flash, funding };
    const marker = (end: boolean) =>
      multiplyCall(
        periphery.address,
        encodeFunctionData({
          abi: multiplyAbi,
          functionName: "measureSwap",
          args: [open, end],
        }),
      );
    const opening = authorizeMultiply(periphery.address, state, open, [
      marker(false),
      ...buy.calls,
      marker(true),
      multiplyApproval(weth, yld.address, locked),
      multiplyCall(
        yld.address,
        actionData({ kind: "use", tickId: poolTick, amount: flash, maxFullTermYieldAsset: fullYield, deadline }),
      ),
      multiplyApproval(weth, yld.address, 0n),
    ]);
    const opened = await send(opening.execute(await opening.sign(sdkWallet)), relayer);
    state = await stateForPool();
    assert.equal(state.position.amount, funding);
    assert.equal(state.position.size, size);
    const rental = await sdk.getUsePosition(state.position.index);
    const repaymentYield = accruedMultiplyYield(rental, deadline);
    const closing = {
      ...order(state, multiplyKind.close),
      token: weth,
      deadline,
      flashAmount: flash + repaymentYield,
      recoveryToken: state.tokenBalance,
    };
    const sell = await route(state.account, weth, stable, rental.quotePrincipal + closing.recoveryToken, deadline);
    assert.ok(sell.minimum > closing.flashAmount);
    closing.minimumReturn = sell.minimum - closing.flashAmount;
    const exit = authorizeMultiply(periphery.address, state, closing, [
      multiplyApproval(stable, yld.address, closing.flashAmount),
      multiplyCall(
        yld.address,
        actionData({ kind: "repay", positionId: state.position.index, maxYieldAsset: repaymentYield }),
      ),
      multiplyApproval(stable, yld.address, 0n),
      ...sell.calls,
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
    const dumpPrice = snappedPrice(formatRatio(dumpSale.minimum * 995n, borrowed * 1000n, 24), 0, 0, 1);
    const dumpTick = (await yld.simulate.createTick([poolPair, 1 - pumpDirection, dumpPrice.priceTick, 7n])).result;
    await yld.write.createTick([poolPair, 1 - pumpDirection, dumpPrice.priceTick, 7n]);
    const depositAbi = parseAbi(["function deposit() payable"]);
    await wallet.writeContract({ address: weth, abi: depositAbi, functionName: "deposit", value: 10n * borrowed });
    await send(multiplyApproval(weth, yld.address, 10n * borrowed));
    await yld.write.supply([dumpTick, 10n * borrowed, relayer.account.address]);
    await send(multiplyApproval(stable, state.account, funding));

    state = await stateForPool();
    const [dumpLocked, dumpYield] = await sdk.quoteUse(dumpTick, borrowed);
    const dumpOpen = {
      ...order(state, multiplyKind.dump),
      token: weth,
      deadline: dumpDeadline,
      flashAmount: dumpLocked - funding,
      funding,
    };
    const measureDump = (after: boolean) =>
      multiplyCall(
        periphery.address,
        encodeFunctionData({ abi: multiplyAbi, functionName: "measureSwap", args: [dumpOpen, after] }),
      );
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
      measureDump(false),
      ...dumpSale.calls,
      measureDump(true),
    ]);
    await send(dumpAuthorization.execute(await dumpAuthorization.sign(sdkWallet)), relayer);

    state = await stateForPool();
    const dumpRental = await sdk.getUsePosition(state.position.index);
    const maximumDebt = dumpRental.assetAmount + accruedMultiplyYield(dumpRental, dumpDeadline);
    const maxSpend = dumpLocked + state.usdcBalance;
    const dumpClose = {
      ...order(state, multiplyKind.close),
      token: weth,
      deadline: dumpDeadline,
      flashAmount: dumpLocked,
      recoveryUSDC: state.usdcBalance,
      minimumReturn: 1n,
    };
    const repaymentPath = encodePacked(["address", "uint24", "address"], [weth, 500, stable]);
    const dumpExit = authorizeMultiply(periphery.address, state, dumpClose, [
      multiplyApproval(stable, periphery.address, maxSpend),
      multiplyCall(
        periphery.address,
        encodeFunctionData({
          abi: multiplyAbi,
          functionName: "buyRepayment",
          args: [
            dumpClose,
            universalRouter,
            permit2,
            [
              {
                path: repaymentPath,
                hopFloors: [],
                amountOut: maximumDebt,
                maximumIn: maxSpend,
                v3: true,
              },
            ],
          ],
        }),
      ),
      multiplyApproval(stable, periphery.address, 0n),
      multiplyApproval(weth, yld.address, maximumDebt),
      multiplyCall(
        yld.address,
        actionData({
          kind: "repay",
          positionId: state.position.index,
          maxYieldAsset: maximumDebt - dumpRental.assetAmount,
        }),
      ),
      multiplyApproval(weth, yld.address, 0n),
    ]);
    const dumpClosed = await send(dumpExit.execute(await dumpExit.sign(sdkWallet)), relayer);
    assert.ok(multiplyPayout(dumpClosed, periphery.address, state.account, owner) > 0n);
    const afterDump = await stateForPool();
    assert.deepEqual(afterDump.position, { amount: 0n, size: 0n, index: 0n });
    assert.equal(afterDump.tokenBalance, 0n);
    assert.equal(
      await client.readContract({
        address: stable,
        abi: erc20Abi,
        functionName: "allowance",
        args: [periphery.address, permit2],
      }),
      0n,
    );
    const [remainingPermit] = await client.readContract({
      address: permit2,
      abi: permit2Abi,
      functionName: "allowance",
      args: [periphery.address, stable, universalRouter],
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
