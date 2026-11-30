import {
  agentError,
  createSkills,
  jsonSafe,
  yieldOrdersAbi,
  commandInputs,
  MAX_AGENT_DEADLINE_SECONDS,
  Operation,
  resolverDeploymentFor,
  resolverNetProfit,
  type CommandInput,
  type PreparedTransaction,
} from "@yld-cx/skills";
import { MAX_AMOUNT } from "@yld-cx/sdk";
import {
  createSafeUserOperation,
  isDeterministicAgentWallet,
  readSafeAgentSigner,
  safeDeployment,
  safeUserOperationData,
  safeUserOperationNonce,
  safeUserOperationStubSignature,
  safeWalletFunds,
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
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
} from "viem";
import {
  DEFAULT_SWAP_SLIPPAGE,
  ROUTE_VERSION,
  permit2Abi,
  swapNetwork,
  validateAgentSwap,
} from "@yld-cx/sdk/uniswap";
import {
  resolverAbi,
  RESOLVER_BATCH_SIZE,
  RESOLVER_CALLDATA_LIMIT,
  expectedBitmap,
  verifyResolverLiquidity,
  deploymentFor,
  getNetwork,
  networkChainIds,
  type NetworkChainId,
} from "@yld-cx/sdk/ethereum";
import {
  createBundlerClient,
  entryPoint07Address,
  getUserOperationHash,
} from "viem/account-abstraction";
import { z } from "zod";

export class ExecutionError extends Error {}

export interface ConnectedWallet {
  account: Address;
  signer: PrivateKeyAccount;
  network: ReturnType<typeof getNetwork>;
}

const protocolFunctions = {
  [Operation.Provide]: "supply",
  [Operation.Rent]: "use",
  [Operation.Swap]: "swap",
  [Operation.Repay]: "repay",
  [Operation.Withdraw]: "withdraw",
  [Operation.Collect]: "collect",
  [Operation.Close]: "close",
  [Operation.Settle]: "settle",
} as const;
const deadlineOperations: ReadonlySet<Operation> = new Set([
  Operation.Rent,
  Operation.Swap,
  Operation.Withdraw,
]);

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
        mode: "wallet-router",
        tokenIn: market.asset.address,
        tokenOut: market.quote.address,
        amountIn: amount,
        minimumAmountOut: details.minimumAmountOut,
        estimatedAmountOut: details.estimatedAmountOut,
        routeVersion: ROUTE_VERSION,
        routing: "CLASSIC",
        quotedAt: 0,
        expiresAt: prepared.expiresAt,
        routeId: "",
        transaction: { ...final, chainId },
      },
      {
        chainId,
        mode: "wallet-router",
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
    nested.length > 3
  )
    rejectPlan();
  const calls = nested.map((data) =>
    decodeFunctionData({ abi: yieldOrdersAbi, data }),
  );
  const primary = calls.at(-1);
  const expected = protocolFunctions[operation];
  if (!primary || !expected || primary.functionName !== expected) rejectPlan();
  if (
    calls.length > 1 &&
    (operation !== Operation.Provide ||
      calls.at(-2)?.functionName !== "createTick" ||
      (calls.length === 3 && calls[0].functionName !== "createPair"))
  )
    rejectPlan();

  const detail = prepared.details;
  if (!detail || typeof detail !== "object" || Array.isArray(detail))
    rejectPlan();
  const args = primary.args ?? [];
  const argEquals = (index: number, key: string) =>
    typeof args[index] === "bigint" && String(args[index]) === detail[key];
  if (
    !argEquals(
      0,
      operation === Operation.Repay || operation === Operation.Close
        ? "positionId"
        : "tickId",
    )
  )
    rejectPlan();
  if (
    operation === Operation.Provide ||
    operation === Operation.Swap ||
    operation === Operation.Rent ||
    operation === Operation.Withdraw
  ) {
    if (
      !argEquals(1, "amount") ||
      (args[1] as bigint) <= 0n ||
      (args[1] as bigint) > MAX_AMOUNT
    )
      rejectPlan();
  }
  if (operation === Operation.Provide && args[2] !== zeroAddress) rejectPlan();
  if (
    (operation === Operation.Swap && !argEquals(2, "maxQuoteIn")) ||
    (operation === Operation.Rent && !argEquals(2, "maxFullTermYieldAsset")) ||
    (operation === Operation.Withdraw && !argEquals(2, "minImmediateAssetOut")) ||
    (operation === Operation.Repay && !argEquals(1, "maxYieldAsset"))
  )
    rejectPlan();
  let deadline: number | undefined;
  if (deadlineOperations.has(operation)) {
    const callDeadline = args[3];
    if (
      typeof callDeadline !== "bigint" ||
      String(callDeadline) !== detail.deadline ||
      callDeadline <= BigInt(prepared.timestamp)
    )
      rejectPlan();
    if (operation !== Operation.Withdraw && args[4] !== zeroAddress) rejectPlan();
    deadline = Number(callDeadline);
    if (!Number.isSafeInteger(deadline)) rejectPlan();
  }
  if (calls.length > 1) {
    const initialize = detail.initialize;
    const tick = calls.at(-2)?.args;
    if (
      !initialize ||
      typeof initialize !== "object" ||
      Array.isArray(initialize) ||
      !tick ||
      tick[1] !== initialize.direction ||
      tick[2] !== initialize.priceTick ||
      String(tick[3]) !== String(initialize.durationDays)
    )
      rejectPlan();
    if (calls.length === 3) {
      const pair = calls[0].args;
      if (
        String(pair?.[0]).toLowerCase() !==
          String(initialize.tokenA).toLowerCase() ||
        String(pair?.[1]).toLowerCase() !==
          String(initialize.tokenB).toLowerCase()
      )
        rejectPlan();
    }
  }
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
  const { balance, deposit } = await safeWalletFunds(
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
    blockNumber: String(blockNumber),
  };
}

const uint = z.string().regex(/^\d{1,78}$/);
const gasFields = z.strictObject({
  callGasLimit: uint,
  verificationGasLimit: uint,
  preVerificationGas: uint,
  maxFeePerGas: uint,
  maxPriorityFeePerGas: uint,
});
export const confirmationState = z.strictObject({
  account: z.string(),
  signer: z.string(),
  chainId: z.literal(networkChainIds),
  nonce: uint,
  planHash: z.string(),
  requestHash: z.string(),
  deadline: commandInputs.prepare.shape.deadline,
  prepared: z
    .custom<PreparedTransaction>(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        "operation" in value &&
        (value.operation === Operation.MarketSwap ||
          value.operation === Operation.Resolve),
    )
    .optional(),
  maxEstimatedCost: uint,
  gas: gasFields,
  expiresAt: z.number().int(),
});
export type ConfirmationState = z.infer<typeof confirmationState>;

export function executionRequestHash(input: CommandInput<"prepare">) {
  return keccak256(
    stringToHex(JSON.stringify(commandInputs.prepare.parse(input))),
  );
}

export async function simulateExecution(
  client: PublicClient,
  bundler: AgentBundler,
  wallet: ConnectedWallet,
  api: ReturnType<typeof createSkills>,
  input: CommandInput<"prepare">,
  state?: ConfirmationState,
) {
  const { network } = wallet;
  const chainId = network.chain.id;
  if (
    input.chain !== undefined &&
    getNetwork(input.chain).id !== network.id
  )
    throw new ExecutionError(`This Agent Wallet is connected to ${network.name}`);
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

  const [authorization, supported, bundlerChain] = await Promise.all([
    walletAuthorization(client, wallet),
    bundler.getSupportedEntryPoints(),
    bundler.getChainId(),
  ]);
  if (!authorization)
    throw new ExecutionError(
      "The signer is not an authorized owner of a supported Safe Agent Wallet",
    );
  if (bundlerChain !== chainId)
    throw new ExecutionError(
      `The bundler must be connected to ${network.name}`,
    );
  if (
    !supported.some((address) => isAddressEqual(address, entryPoint07Address))
  )
    throw new ExecutionError("The bundler must support EntryPoint v0.7");

  const { account, signer } = wallet;
  const [nonce, funds] = await Promise.all([
    safeUserOperationNonce(client, account, authorization.blockNumber),
    safeWalletFunds(client, account, authorization.blockNumber),
  ]);
  const request = { ...input, chain: network.slug };
  const requestHash = executionRequestHash(request);
  if (
    state &&
    (state.expiresAt <= Date.now() ||
      state.account !== account ||
      state.signer !== signer.address ||
      state.chainId !== chainId ||
      state.requestHash !== requestHash ||
      state.nonce !== String(nonce))
  )
    throw new ExecutionError(
      "The authorization expired, the request changed, or the EntryPoint nonce advanced",
    );
  const prepared =
    state?.prepared ??
    (await api.prepare({
      ...request,
      account,
      deadline: state?.deadline ?? input.deadline,
    }));
  if (
    prepared.operation !== input.operation ||
    (prepared.expiresAt !== undefined && prepared.expiresAt <= Date.now())
  )
    throw new ExecutionError(
      "The executable quote expired. Request a fresh preview",
    );

  const { address: deployment } = deploymentFor(network.id);
  let validated: ReturnType<typeof validatePlan>;
  try {
    validated = validatePlan(prepared, account, deployment, chainId, input.slippage);
  } catch (error) {
    if (error instanceof ExecutionError) throw error;
    rejectPlan();
  }
  const { data, deadline } = validated;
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
    if (simulationGas <= 0n || simulationGas > 16_000_000n) rejectPlan();
    // Leave room for wallet dispatch and the EIP-150 forwarding cap.
    resolverCallGas = ((simulationGas + 75_000n) * 64n) / 63n + 1n;
    const final = prepared.plan.calls[0];
    const decoded = decodeFunctionData({ abi: resolverAbi, data: final.data });
    if (decoded.functionName !== "execute") rejectPlan();
    const [orders, recipient] = decoded.args;
    const resolverCode = await client.getCode({ address: final.to });
    if (
      !resolverCode ||
      keccak256(resolverCode) !== resolver.resolverCodeHash
    )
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
      verifyResolverLiquidity(
        client,
        resolver.morpho,
        orders,
      ),
    ]);
    if (simulation.result !== expectedBitmap(orders.length))
      throw new ExecutionError(
        "YieldResolver simulation shows partial batch success",
      );
  }
  if (funds.balance + funds.deposit === 0n)
    throw new ExecutionError(
      `Fund the Agent Wallet with ${network.chain.nativeCurrency.symbol} on ${network.name} or an EntryPoint deposit`,
    );

  const operation = await (async () => {
    try {
      // Simulate both the wallet calls and the EntryPoint operation.
      await client.call({
        account: entryPoint07Address,
        to: account,
        data,
        blockTag: "pending",
      });
      const fees = await client.estimateFeesPerGas({
        chain: network.chain,
        type: "eip1559",
      });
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
        callGasLimit: resolverCallGas ?? estimate.callGasLimit,
      });
    } catch (error) {
      const message = agentError(error);
      if (/AA21|prefund/i.test(message))
        throw new ExecutionError(
          `Fund the Agent Wallet with more ${network.chain.nativeCurrency.symbol} on ${network.name} or increase its EntryPoint deposit`,
        );
      throw new ExecutionError(
        `Agent Wallet UserOperation simulation failed: ${message}`,
      );
    }
  })();
  const gas = {
    callGasLimit: String(operation.callGasLimit),
    verificationGasLimit: String(operation.verificationGasLimit),
    preVerificationGas: String(operation.preVerificationGas),
    maxFeePerGas: String(operation.maxFeePerGas),
    maxPriorityFeePerGas: String(operation.maxPriorityFeePerGas),
  };
  const cost =
    (operation.callGasLimit +
      operation.verificationGasLimit +
      operation.preVerificationGas) *
    operation.maxFeePerGas;
  if (funds.balance + funds.deposit < cost)
    throw new ExecutionError(
      `The Agent Wallet needs approximately ${formatEther(cost)} ${network.chain.nativeCurrency.symbol} on ${network.name} for this operation`,
    );

  if (prepared.resolverProfit)
    resolverNetProfit(
      prepared.resolverProfit,
      state ? BigInt(state.maxEstimatedCost) : cost,
    );
  return {
    nonce,
    requestHash,
    prepared,
    deadline,
    cost,
    gas,
    operation,
    planHash: keccak256(
      stringToHex(
        JSON.stringify(
          jsonSafe({
            chainId,
            account,
            signer: signer.address,
            nonce,
            callData: data,
            plan: prepared.plan,
            approvalCap: prepared.inputs?.approvalCap,
          }),
        ),
      ),
    ),
  };
}

export async function broadcastExecution(
  client: PublicClient,
  bundler: AgentBundler,
  wallet: ConnectedWallet,
  current: Awaited<ReturnType<typeof simulateExecution>>,
  state: ConfirmationState,
) {
  const chainId = wallet.network.chain.id;
  if (
    state.expiresAt < Date.now() ||
    state.account !== wallet.account ||
    state.signer !== wallet.signer.address ||
    state.chainId !== chainId ||
    state.nonce !== String(current.nonce) ||
    state.planHash !== current.planHash ||
    state.requestHash !== current.requestHash ||
    current.cost > BigInt(state.maxEstimatedCost) ||
    Object.entries(current.gas).some(
      ([key, value]) =>
        BigInt(value) > BigInt(state.gas[key as keyof typeof state.gas]),
    )
  )
    throw new ExecutionError(
      "The authorization is stale or the plan changed. Review a new preview before submitting.",
    );

  const userOperation = createSafeUserOperation(
    wallet.account,
    current.nonce,
    current.operation.callData,
    {
      callGasLimit: BigInt(state.gas.callGasLimit),
      verificationGasLimit: BigInt(state.gas.verificationGasLimit),
      preVerificationGas: BigInt(state.gas.preVerificationGas),
      maxFeePerGas: BigInt(state.gas.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(state.gas.maxPriorityFeePerGas),
    },
  );
  const userOperationHash = getUserOperationHash({
    chainId,
    entryPointAddress: entryPoint07Address,
    entryPointVersion: "0.7",
    userOperation,
  });

  try {
    const existing = await bundler.getUserOperation({
      hash: userOperationHash,
    });
    if (existing)
      return { status: "submitted", userOperationHash, chainId };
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
  const [nonce, block, funds] = await Promise.all([
    safeUserOperationNonce(client, wallet.account, authorization.blockNumber),
    client.getBlock({ blockNumber: authorization.blockNumber }),
    safeWalletFunds(client, wallet.account, authorization.blockNumber),
  ]);
  if (nonce !== current.nonce)
    throw new ExecutionError(
      "The EntryPoint nonce changed. Check the preceding UserOperation status.",
    );
  if (funds.balance + funds.deposit < BigInt(state.maxEstimatedCost))
    throw new ExecutionError("The Agent Wallet has insufficient funds for the confirmed gas budget");

  const remaining = Math.floor((state.expiresAt - Date.now()) / 1000);
  // Safe evaluates signature validity against the chain timestamp.
  const validUntil = Math.min(
    Number(block.timestamp) + remaining,
    current.deadline ?? Infinity,
  );
  if (remaining <= 0 || validUntil <= Number(block.timestamp))
    throw new ExecutionError(
      "The execution confirmation expired before signing",
    );
  const signature = await signSafeUserOperation(
    client,
    wallet.signer,
    userOperation,
    validUntil,
  );
  if (state.expiresAt <= Date.now())
    throw new ExecutionError(
      "The execution confirmation expired before submission",
    );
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
      status: "submission_uncertain",
      userOperationHash,
      chainId,
      message:
        "Check this UserOperation hash with status before taking further action.",
    };
  }
  return { status: "submitted", userOperationHash, chainId };
}
