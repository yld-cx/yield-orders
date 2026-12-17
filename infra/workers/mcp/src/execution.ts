import {
  agentError,
  createSkills,
  yieldOrdersAbi,
  MAX_AGENT_DEADLINE_SECONDS,
  Operation,
  resolverNetProfit,
  type CommandInput,
  type PreparedTransaction,
} from "@yld-cx/skills";
import { MAX_AMOUNT, MAX_TRANSACTION_GAS, TICK_SPACING } from "@yld-cx/sdk";
import {
  createSafeUserOperation,
  prepareSafeUserOperationData,
  isDeterministicAgentWallet,
  readSafeAgentSigner,
  safeDeployment,
  safeUserOperationData,
  safeUserOperationStubSignature,
  safeWalletState,
  signSafeUserOperation,
  UnsupportedSafeError,
  UnsupportedSafeDeploymentError,
  verifySafeWallet,
} from "@yld-cx/sdk/safe";
import {
  decodeFunctionData,
  erc20Abi,
  formatEther,
  isAddressEqual,
  getAddress,
  keccak256,
  maxUint256,
  zeroAddress,
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
} from "viem";
import {
  CLASSIC_ROUTING,
  DEFAULT_SWAP_SLIPPAGE,
  ROUTE_VERSION,
  permit2Abi,
  swapNetwork,
  validateAgentSwap,
} from "@yld-cx/sdk/uniswap";
import {
  actionData,
  linkedCounterpart,
  pairIdFor,
  tickIdFor,
  resolverAbi,
  resolverDeploymentFor,
  RESOLVER_BATCH_SIZE,
  RESOLVER_CALLDATA_LIMIT,
  expectedBitmap,
  verifyResolverLiquidity,
  deploymentFor,
  getNetwork,
  type NetworkChainId,
} from "@yld-cx/sdk/ethereum";
import {
  createBundlerClient,
  entryPoint07Address,
  getUserOperationHash,
} from "viem/account-abstraction";

export class ExecutionError extends Error {}

export interface ConnectedWallet {
  account: Address;
  signer: PrivateKeyAccount;
  network: ReturnType<typeof getNetwork>;
}

const protocolFunctions = {
  [Operation.Provide]: "supply",
  [Operation.Grid]: "supply",
  [Operation.Rent]: "use",
  [Operation.Swap]: "swap",
  [Operation.Repay]: "repay",
  [Operation.Withdraw]: "withdraw",
  [Operation.Collect]: "collect",
  [Operation.Close]: "close",
  [Operation.Settle]: "settle",
} as const;
function rejectPlan(): never {
  throw new ExecutionError(
    "The prepared plan failed protocol execution validation",
  );
}

function validateExternalPlan(
  prepared: PreparedTransaction,
  account: Address,
  chainId: NetworkChainId,
  slippage: number,
) {
  const { plan, market, inputs, operation } = prepared;
  const final = plan.calls.at(-1);
  const details = prepared.details;
  if (
    !final ||
    !isAddressEqual(plan.account, account) ||
    plan.calls.some(
      ({ value, data }) =>
        value !== "0" || data.length > 2 + RESOLVER_CALLDATA_LIMIT * 2,
    ) ||
    prepared.expiresAt === undefined ||
    prepared.expiresAt <= Date.now() ||
    !details ||
    Array.isArray(details) ||
    typeof details !== "object"
  )
    rejectPlan();

  if (operation === Operation.MarketSwap) {
    const network = swapNetwork(chainId);
    if (!network) rejectPlan();
    const { router, permit2 } = network;
    const amount = inputs?.required.raw;
    if (
      !amount ||
      !market.asset.listed ||
      !market.quote.listed ||
      !isAddressEqual(final.to, router) ||
      plan.calls.length > 4 ||
      details.amountIn !== amount ||
      details.slippage !== slippage ||
      typeof details.minimumAmountOut !== "string" ||
      typeof details.estimatedAmountOut !== "string" ||
      typeof details.deadline !== "number"
    )
      rejectPlan();
    const { exactPermit } = validateAgentSwap(
      {
        chainId,
        swapper: account,
        tokenIn: market.asset.address,
        tokenOut: market.quote.address,
        amountIn: amount,
        minimumAmountOut: details.minimumAmountOut,
        estimatedAmountOut: details.estimatedAmountOut,
        routeVersion: ROUTE_VERSION,
        routing: CLASSIC_ROUTING,
        quotedAt: 0,
        expiresAt: prepared.expiresAt,
        routeId: "",
        transaction: { ...final, chainId },
      },
      {
        chainId,
        tokenIn: market.asset.address,
        tokenOut: market.quote.address,
        amount,
        swapper: account,
        slippage,
        deadline: details.deadline,
      },
      BigInt(details.minimumAmountOut),
    );
    let permitted = false;
    let approvals = 0;
    const prefix = plan.calls.slice(0, -1);
    for (const [index, call] of prefix.entries()) {
      if (isAddressEqual(call.to, permit2)) {
        const {
          args: [token, spender, limit, expiration],
        } = decodeFunctionData({ abi: permit2Abi, data: call.data });
        if (
          permitted ||
          index !== prefix.length - 1 ||
          !isAddressEqual(token, market.asset.address) ||
          !isAddressEqual(spender, router) ||
          limit !== BigInt(amount) ||
          (exactPermit
            ? expiration !== Math.ceil(prepared.expiresAt / 1000)
            : expiration < Math.ceil(prepared.expiresAt / 1000))
        )
          rejectPlan();
        permitted = true;
      } else {
        if (
          permitted ||
          !isAddressEqual(call.to, market.asset.address) ||
          approvals >= 2
        )
          rejectPlan();
        const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
        if (
          decoded.functionName !== "approve" ||
          !isAddressEqual(decoded.args[0], permit2) ||
          (decoded.args[1] !== BigInt(amount) &&
            !(
              index === 0 &&
              decoded.args[1] === 0n &&
              prefix.length > 1 &&
              isAddressEqual(prefix[1].to, market.asset.address)
            ))
        )
          rejectPlan();
        approvals++;
      }
    }
    if (exactPermit && !permitted) rejectPlan();
  } else {
    const deployment = resolverDeploymentFor(chainId);
    if (
      !deployment ||
      plan.calls.length !== 1 ||
      !isAddressEqual(final.to, deployment.resolver) ||
      !prepared.resolverProfit
    )
      rejectPlan();
    const decoded = decodeFunctionData({ abi: resolverAbi, data: final.data });
    if (decoded.functionName !== "execute") rejectPlan();
    const [orders, recipient] = decoded.args;
    if (
      !isAddressEqual(recipient, account) ||
      orders.length < 1 ||
      orders.length > RESOLVER_BATCH_SIZE ||
      new Set(orders.map(({ tickId }) => tickId)).size !== orders.length ||
      BigInt(prepared.resolverProfit.bitmap) !==
        expectedBitmap(orders.length) ||
      orders.some(
        ({ amount, flashAmount, deadline }) =>
          amount <= 0n ||
          amount > MAX_AMOUNT ||
          flashAmount <= 0n ||
          flashAmount > MAX_AMOUNT ||
          deadline * 1000n < BigInt(prepared.expiresAt!),
      )
    )
      rejectPlan();
  }
  return safeUserOperationData(
    plan.calls.map(({ to, data }) => ({ to, data, value: 0n })),
  );
}

export function validatePlan(
  prepared: PreparedTransaction,
  account: Address,
  deployment: Address,
  chainId: NetworkChainId,
  slippage = DEFAULT_SWAP_SLIPPAGE,
): { data: Hex; deadline?: number } {
  const { plan, market, inputs, operation } = prepared;
  if (plan.chainId !== chainId) rejectPlan();
  if (operation === Operation.MarketSwap || operation === Operation.Resolve)
    return { data: validateExternalPlan(prepared, account, chainId, slippage) };
  const final = plan.calls.at(-1);
  if (
    !isAddressEqual(plan.account, account) ||
    plan.calls.length < 1 ||
    plan.calls.length > 3 ||
    plan.calls.some((call) => call.value !== "0") ||
    !final ||
    !isAddressEqual(final.to, deployment) ||
    !market.asset.listed ||
    !market.quote.listed
  )
    rejectPlan();

  const approvals = plan.calls.slice(0, -1);
  for (const [index, call] of approvals.entries()) {
    const args = decodeFunctionData({ abi: erc20Abi, data: call.data });
    const cap = BigInt(inputs?.approvalCap.raw ?? "0");
    if (
      !inputs ||
      !isAddressEqual(call.to, inputs.required.token.address) ||
      !isAddressEqual(call.to, inputs.approvalCap.token.address) ||
      !isAddressEqual(
        call.to,
        operation === Operation.Swap || operation === Operation.Rent
          ? market.quote.address
          : market.asset.address,
      ) ||
      args.functionName !== "approve" ||
      !isAddressEqual(args.args[0], deployment) ||
      cap <= 0n ||
      args.args[1] !== (approvals.length === 2 && index === 0 ? 0n : cap)
    )
      rejectPlan();
  }

  const decoded = decodeFunctionData({ abi: yieldOrdersAbi, data: final.data });
  const nested = decoded.args?.[0] as Hex[] | undefined;
  if (
    decoded.functionName !== "multicall" ||
    !Array.isArray(nested) ||
    nested.length < 1 ||
    nested.length > 49
  )
    rejectPlan();

  const detail = prepared.details;
  if (!detail || typeof detail !== "object" || Array.isArray(detail))
    rejectPlan();
  const grid = operation === Operation.Grid;
  const levels = grid ? detail.levels : [detail];
  if (
    !Array.isArray(levels) ||
    (grid && (levels.length < 2 || levels.length > 16)) ||
    nested.length < levels.length
  )
    rejectPlan();

  const expected = protocolFunctions[operation];
  const setup = nested.slice(0, -levels.length);
  const primary = nested.slice(-levels.length);
  const allowedSetup = new Set<Hex>();
  const supplyTicks = new Set<bigint>();
  let totalSupply = 0n;
  let deadline: number | undefined;
  for (const [index, level] of levels.entries()) {
    if (!level || typeof level !== "object" || Array.isArray(level))
      rejectPlan();
    const call = decodeFunctionData({
      abi: yieldOrdersAbi,
      data: primary[index],
    });
    if (call.functionName !== expected) rejectPlan();
    const args = call.args ?? [];
    const argEquals = (arg: number, field: string) =>
      typeof args[arg] === "bigint" && String(args[arg]) === level[field];
    const byPosition =
      operation === Operation.Close || operation === Operation.Repay;
    if (!argEquals(0, byPosition ? "positionId" : "tickId")) rejectPlan();

    const provider =
      expected === "supply" ||
      expected === "withdraw" ||
      expected === "collect";
    if (
      provider &&
      args[expected === "collect" ? 1 : 2] !== (level.linked ?? false)
    )
      rejectPlan();

    if (["supply", "swap", "use", "withdraw", "repay"].includes(expected)) {
      if (!argEquals(1, "amount")) rejectPlan();
      const amount = args[1] as bigint;
      if (
        amount <= 0n ||
        (amount > MAX_AMOUNT &&
          !(
            expected === "withdraw" &&
            (level.linked === true || amount === maxUint256)
          ) &&
          !(expected === "repay" && amount === maxUint256))
      )
        rejectPlan();
    }

    let deadlineIndex: number | undefined;
    switch (expected) {
      case "supply": {
        if (!argEquals(3, "minOwnershipOut") || args[5] !== zeroAddress)
          rejectPlan();
        deadlineIndex = 4;
        const id = args[0] as bigint;
        if (supplyTicks.has(id)) rejectPlan();
        supplyTicks.add(id);
        totalSupply += args[1] as bigint;
        const initialize = level.initialize;
        if (initialize) {
          if (
            typeof initialize !== "object" ||
            Array.isArray(initialize) ||
            typeof initialize.tokenA !== "string" ||
            typeof initialize.tokenB !== "string" ||
            typeof initialize.durationDays !== "number" ||
            typeof initialize.priceTick !== "number" ||
            (initialize.direction !== 0 && initialize.direction !== 1)
          )
            rejectPlan();
          const tokenA = getAddress(initialize.tokenA.toLowerCase());
          const tokenB = getAddress(initialize.tokenB.toLowerCase());
          const direction = initialize.direction;
          const priceTick = initialize.priceTick;
          const durationDays = initialize.durationDays;
          const tokens = [tokenA, tokenB].sort((a, b) =>
            a.toLowerCase().localeCompare(b.toLowerCase()),
          );
          if (
            !isAddressEqual(tokens[direction], market.asset.address) ||
            !isAddressEqual(tokens[1 - direction], market.quote.address)
          )
            rejectPlan();
          const pairId = pairIdFor(tokenA, tokenB, TICK_SPACING, durationDays);
          if (tickIdFor(pairId, direction, priceTick) !== id) rejectPlan();
          allowedSetup.add(
            actionData({
              kind: "createPair",
              tokenA,
              tokenB,
              stepTicks: TICK_SPACING,
              durationDays,
            }),
          );
          allowedSetup.add(
            actionData({ kind: "createTick", pairId, direction, priceTick }),
          );
          if (level.linked) {
            const opposite = linkedCounterpart(pairId, direction, priceTick);
            allowedSetup.add(
              actionData({ kind: "createTick", pairId, ...opposite }),
            );
          }
        } else if (grid) rejectPlan();
        break;
      }
      case "swap":
        if (
          !argEquals(2, "maxQuoteIn") ||
          !argEquals(3, "minAssetOut") ||
          args[5] !== zeroAddress
        )
          rejectPlan();
        deadlineIndex = 4;
        break;
      case "use":
        if (!argEquals(2, "maxFullTermYieldAsset") || args[4] !== zeroAddress)
          rejectPlan();
        deadlineIndex = 3;
        break;
      case "withdraw":
        if (!argEquals(3, "minAssetOut") || !argEquals(4, "minQuoteOut"))
          rejectPlan();
        deadlineIndex = 5;
        break;
      case "repay":
        if (!argEquals(2, "maxYieldAsset")) rejectPlan();
        break;
    }
    if (deadlineIndex !== undefined) {
      const current = Number(args[deadlineIndex]);
      if (
        !argEquals(deadlineIndex, "deadline") ||
        !Number.isSafeInteger(current) ||
        current <= Number(prepared.timestamp)
      )
        rejectPlan();
      deadline = Math.min(deadline ?? current, current);
    }
  }
  if (setup.some((data) => !allowedSetup.delete(data))) rejectPlan();
  if (
    expected === "supply" &&
    totalSupply !== BigInt(inputs?.approvalCap.raw ?? "0")
  )
    rejectPlan();
  return {
    data: safeUserOperationData(
      plan.calls.map(({ to, data }) => ({ to, data, value: 0n })),
    ),
    deadline,
  };
}

export type AgentBundler = ReturnType<typeof createBundlerClient>;
export async function walletAuthorization(
  client: PublicClient,
  wallet: ConnectedWallet,
) {
  const { account, signer, network } = wallet;
  try {
    const verified = await verifySafeWallet(client, account, network.chain.id);
    if (verified.owners.length !== 2) return;
    const main = verified.owners.find(
      (owner) => !isAddressEqual(owner, signer.address),
    );
    if (!main || !isDeterministicAgentWallet(account, main)) return;
    const agent = await readSafeAgentSigner(
      client,
      verified.owners,
      main,
      verified.blockNumber,
    );
    if (agent && isAddressEqual(agent, signer.address)) return verified;
  } catch (error) {
    if (
      error instanceof UnsupportedSafeDeploymentError ||
      !(error instanceof UnsupportedSafeError)
    )
      throw error;
  }
}

export type WalletAuthorization = NonNullable<
  Awaited<ReturnType<typeof walletAuthorization>>
>;

export async function walletStatus(
  client: PublicClient,
  wallet: ConnectedWallet,
  { implementation, blockNumber }: WalletAuthorization,
) {
  const { account, signer, network } = wallet;
  const { balance, deposit, nonce } = await safeWalletState(
    client,
    account,
    blockNumber,
  );
  return {
    chain: network.slug,
    chainId: network.chain.id,
    account,
    implementation,
    version: safeDeployment.version,
    entryPoint: entryPoint07Address,
    balance: { wei: String(balance), eth: formatEther(balance) },
    entryPointDeposit: { wei: String(deposit), eth: formatEther(deposit) },
    signer: { address: signer.address, authorized: true },
    nonce: String(nonce),
    blockNumber: String(blockNumber),
  };
}

function assertOperationGas(gas: bigint, blockGasLimit: bigint) {
  if (gas > MAX_TRANSACTION_GAS || gas > blockGasLimit)
    throw new ExecutionError(
      "The Agent Wallet UserOperation exceeds the transaction gas limit",
    );
}

function totalOperationGas(
  operation: ReturnType<typeof createSafeUserOperation>,
) {
  return (
    operation.callGasLimit +
    operation.verificationGasLimit +
    operation.preVerificationGas
  );
}

export async function simulateExecution(
  client: PublicClient,
  bundler: AgentBundler,
  wallet: ConnectedWallet & { authorization?: WalletAuthorization },
  api: ReturnType<typeof createSkills>,
  input: CommandInput<"prepare">,
  expectedNonce?: bigint,
) {
  const { account, network } = wallet;
  const chainId = network.chain.id;
  if (input.chain !== undefined && getNetwork(input.chain).id !== network.id)
    throw new ExecutionError(
      `This Agent Wallet is connected to ${network.name}`,
    );
  if (
    input.account &&
    !isAddressEqual(getAddress(input.account), wallet.account)
  )
    throw new ExecutionError("Use the connected Agent Wallet as the sender");
  const resolver =
    input.operation === Operation.Resolve
      ? resolverDeploymentFor(chainId)
      : undefined;
  if (input.operation === Operation.Resolve && !resolver)
    throw new ExecutionError(
      `YieldResolver is not configured on ${network.name}`,
    );

  const [state, supported, bundlerChain, block] = await Promise.all([
    (async () => {
      // The MCP route verifies the signer at the start of this request.
      const authorization =
        wallet.authorization ?? (await walletAuthorization(client, wallet));
      if (!authorization)
        throw new ExecutionError(
          "The signer is not an authorized owner of a supported Safe Agent Wallet",
        );
      return safeWalletState(client, account, authorization.blockNumber);
    })(),
    bundler.getSupportedEntryPoints(),
    bundler.getChainId(),
    client.getBlock(),
  ]);
  if (bundlerChain !== chainId)
    throw new ExecutionError(
      `The bundler must be connected to ${network.name}`,
    );
  if (
    !supported.some((address) => isAddressEqual(address, entryPoint07Address))
  )
    throw new ExecutionError("The bundler must support EntryPoint v0.7");

  const { nonce, balance, deposit } = state;
  if (expectedNonce !== undefined && nonce !== expectedNonce)
    throw new ExecutionError(
      "The expected EntryPoint nonce changed. Check the preceding UserOperation status.",
    );
  const prepared = await api.prepare({
    ...input,
    chain: network.slug,
    account,
  });
  if (
    prepared.operation !== input.operation ||
    (prepared.expiresAt !== undefined && prepared.expiresAt <= Date.now())
  )
    throw new ExecutionError(
      "The executable quote expired. Request a fresh quote",
    );

  const { address: deployment } = deploymentFor(network.id);
  let validated: ReturnType<typeof validatePlan>;
  try {
    validated = validatePlan(
      prepared,
      account,
      deployment,
      chainId,
      input.slippage,
    );
  } catch (error) {
    if (error instanceof ExecutionError) throw error;
    rejectPlan();
  }
  const { deadline } = validated;
  const data = await prepareSafeUserOperationData(
    client,
    bundler,
    chainId,
    account,
    validated.data,
  );
  const executionDeadline = deadline ?? input.deadline;
  if (
    executionDeadline !== undefined &&
    BigInt(executionDeadline) >
      BigInt(prepared.timestamp) + BigInt(MAX_AGENT_DEADLINE_SECONDS)
  )
    throw new ExecutionError(
      "Execution deadline must be within ten minutes of the chain timestamp",
    );
  let resolverCallGas: bigint | undefined;
  if (resolver) {
    if (!prepared.resolverProfit) rejectPlan();
    const simulationGas = BigInt(prepared.resolverProfit.simulationGas);
    if (simulationGas <= 0n) rejectPlan();
    // Leave room for wallet dispatch and the EIP-150 forwarding cap.
    resolverCallGas = ((simulationGas + 75_000n) * 64n) / 63n + 1n;
    assertOperationGas(resolverCallGas, block.gasLimit);
    const final = prepared.plan.calls[0];
    const decoded = decodeFunctionData({ abi: resolverAbi, data: final.data });
    if (decoded.functionName !== "execute") rejectPlan();
    const [orders, recipient] = decoded.args;
    const resolverCode = await client.getCode({ address: final.to });
    if (!resolverCode || keccak256(resolverCode) !== resolver.resolverCodeHash)
      throw new ExecutionError("Unverified YieldResolver deployment");
    const [simulation] = await Promise.all([
      client.simulateContract({
        address: final.to,
        account,
        abi: resolverAbi,
        functionName: "execute",
        args: [orders, recipient],
        gas: simulationGas,
      }),
      verifyResolverLiquidity(client, resolver.morpho, orders),
    ]);
    if (simulation.result !== expectedBitmap(orders.length))
      throw new ExecutionError(
        "YieldResolver simulation shows partial batch success",
      );
  }
  if (balance + deposit === 0n)
    throw new ExecutionError(
      `Fund the Agent Wallet with ${network.chain.nativeCurrency.symbol} on ${network.name} or an EntryPoint deposit`,
    );

  const operation = await (async () => {
    try {
      // Simulate both the wallet calls and the EntryPoint operation.
      const [, fees] = await Promise.all([
        client.call({
          account: entryPoint07Address,
          to: account,
          data,
          blockTag: "pending",
        }),
        client.estimateFeesPerGas({
          chain: network.chain,
          type: "eip1559",
        }),
      ]);
      const request = {
        sender: account,
        nonce,
        callData: data,
        signature: safeUserOperationStubSignature,
        // Keep the fee buffer used by viem's bundler preparation.
        maxFeePerGas: fees.maxFeePerGas * 2n,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas * 2n,
      };
      const estimate = await bundler.estimateUserOperationGas({
        ...request,
        entryPointAddress: entryPoint07Address,
        callGasLimit: resolverCallGas,
      });
      return createSafeUserOperation(account, nonce, data, {
        ...estimate,
        maxFeePerGas: request.maxFeePerGas,
        maxPriorityFeePerGas: request.maxPriorityFeePerGas,
        callGasLimit:
          resolverCallGas !== undefined &&
          resolverCallGas > estimate.callGasLimit
            ? resolverCallGas
            : estimate.callGasLimit,
      });
    } catch (error) {
      const message = agentError(error);
      if (/AA21|prefund/i.test(message))
        throw new ExecutionError(
          `Fund the Agent Wallet with more ${network.chain.nativeCurrency.symbol} on ${network.name} or increase its EntryPoint deposit`,
          { cause: error },
        );
      throw new ExecutionError("Agent Wallet UserOperation simulation failed", {
        cause: error,
      });
    }
  })();
  const gas = {
    callGasLimit: String(operation.callGasLimit),
    verificationGasLimit: String(operation.verificationGasLimit),
    preVerificationGas: String(operation.preVerificationGas),
    maxFeePerGas: String(operation.maxFeePerGas),
    maxPriorityFeePerGas: String(operation.maxPriorityFeePerGas),
  };
  const totalGas = totalOperationGas(operation);
  assertOperationGas(totalGas, block.gasLimit);
  const cost = totalGas * operation.maxFeePerGas;
  if (balance + deposit < cost)
    throw new ExecutionError(
      `The Agent Wallet needs approximately ${formatEther(cost)} ${network.chain.nativeCurrency.symbol} on ${network.name} for this operation`,
    );

  if (prepared.resolverProfit) resolverNetProfit(prepared.resolverProfit, cost);
  return {
    nonce,
    prepared,
    deadline: executionDeadline,
    expiresAt: Math.min(prepared.expiresAt ?? Infinity, Date.now() + 90_000),
    cost,
    gas,
    operation,
  };
}

export async function broadcastExecution(
  client: PublicClient,
  bundler: AgentBundler,
  wallet: ConnectedWallet,
  current: Awaited<ReturnType<typeof simulateExecution>>,
  signal?: AbortSignal,
) {
  const chainId = wallet.network.chain.id;
  const userOperation = current.operation;
  const userOperationHash = getUserOperationHash({
    chainId,
    entryPointAddress: entryPoint07Address,
    entryPointVersion: "0.7",
    userOperation,
  });
  const submitted = {
    status: "submitted",
    userOperationHash,
    chainId,
    nonce: String(current.nonce),
  };

  try {
    const existing = await bundler.getUserOperation({
      hash: userOperationHash,
    });
    if (existing) return submitted;
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.name !== "UserOperationNotFoundError"
    )
      throw error;
  }
  const authorization = await walletAuthorization(client, wallet);
  if (!authorization)
    throw new ExecutionError("The signer is no longer authorized");
  const { blockNumber } = authorization;
  const [{ nonce, balance, deposit }, block] = await Promise.all([
    safeWalletState(client, wallet.account, blockNumber),
    client.getBlock({ blockNumber }),
  ]);
  if (nonce !== current.nonce)
    throw new ExecutionError(
      "The EntryPoint nonce changed. Check the preceding UserOperation status.",
    );
  assertOperationGas(totalOperationGas(userOperation), block.gasLimit);
  if (balance + deposit < current.cost)
    throw new ExecutionError(
      "The Agent Wallet has insufficient funds for the simulated gas budget",
    );

  const remaining = Math.floor((current.expiresAt - Date.now()) / 1000);
  // Safe evaluates signature validity against the chain timestamp.
  const validUntil = Math.min(
    Number(block.timestamp) + remaining,
    current.deadline ?? Infinity,
  );
  if (remaining <= 0 || validUntil <= Number(block.timestamp))
    throw new ExecutionError("The execution plan expired before signing");
  if (signal?.aborted) return { status: "cancelled" };
  const signature = await signSafeUserOperation(
    client,
    wallet.signer,
    userOperation,
    validUntil,
  );
  if (current.expiresAt <= Date.now())
    throw new ExecutionError("The execution plan expired before submission");
  if (signal?.aborted) return { status: "cancelled" };
  try {
    const hash = await bundler.sendUserOperation({
      ...userOperation,
      signature,
      entryPointAddress: entryPoint07Address,
    });
    if (hash !== userOperationHash)
      throw new Error("Unexpected UserOperation hash");
  } catch {
    return {
      ...submitted,
      status: "submission_uncertain",
      message:
        "Check this UserOperation hash with status before taking further action.",
    };
  }
  return submitted;
}
