import {
  concatHex,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hashTypedData,
  isAddressEqual,
  keccak256,
  multicall3Abi,
  padHex,
  size,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Block,
  type Hex,
  type StateOverride,
  type WalletClient,
} from "viem";
import { pairKey } from "../registry/addresses.ts";
import {
  multiSendAbi,
  multicall,
  packSafeCalls,
  safeBatch,
  safeAbi,
  safeDeployment,
  safeOwnerExecution,
  type SafeCall,
} from "../safe/core.ts";
import {
  inspectPositionSafe,
  positionSafeAddress,
  positionSafeDeployment,
  verifyPositionSafeDeployment,
} from "../safe/multiply.ts";
import { protocolAbi } from "./abi.ts";
import type { EthereumClient } from "./client.ts";
import { getNetwork, type NetworkChainId } from "./networks.ts";
import {
  morphoDeployments,
  multiplyAbi,
  multiplyDeployments,
} from "./multiply.generated.ts";
import { Duration } from "../constants.ts";

export { multiplyAbi };
export const MULTIPLY_DAYS = Duration.Weekly;
export const MULTIPLY_TERM = BigInt(MULTIPLY_DAYS * 86400);
export const MULTIPLY_MAX_RENTALS = 8;
export const multiplySide = { dump: "dump", pump: "pump" } as const;
export type MultiplySide = (typeof multiplySide)[keyof typeof multiplySide];
export type MultiplyMarket = ReturnType<typeof multiplyMarket>;
export type MultiplyExecution = Parameters<typeof encodeExecution>[1];

export type MultiplyPosition = {
  amount: bigint;
  size: bigint;
  /** Position Safe nonce immediately after the opening transaction. */
  nonce: bigint;
};
export const emptyMultiplyPosition: Readonly<MultiplyPosition> = Object.freeze({
  amount: 0n,
  size: 0n,
  nonce: 0n,
});

export function hasMultiplyMetadata({ amount, size, nonce }: MultiplyPosition) {
  return amount !== 0n || size !== 0n || nonce !== 0n;
}

export function canRecoverMultiply(state: MultiplyState) {
  return (
    state.rentals.length === 0 &&
    (hasMultiplyMetadata(state.position) ||
      state.usdcBalance > 0n ||
      state.tokenBalance > 0n)
  );
}

export function multiplyNetwork(chainId: NetworkChainId) {
  return multiplyDeployments.chains[chainId] as {
    usdToken: Address;
    usdSymbol: string;
    multiply: Address | null;
    codeHash: Hex | null;
  };
}

export function multiplyMarket(network: string, token: Address) {
  const { id, slug, chain } = getNetwork(network);
  const { usdToken: quoteToken } = multiplyNetwork(chain.id);
  const key = pairKey(id, token.toLowerCase(), quoteToken);
  return {
    network: slug,
    chainId: chain.id,
    key,
    token: getAddress(token.toLowerCase()),
    quoteToken,
  };
}

export function predictPositionAccount(owner: Address, market: MultiplyMarket) {
  return positionSafeAddress(owner, market.chainId, market.key);
}

export function deployPositionAccount(owner: Address, market: MultiplyMarket) {
  return positionSafeDeployment(owner, market.chainId, market.key);
}

export async function verifyMultiplyDeployment(
  sdk: EthereumClient,
  market: MultiplyMarket,
  blockNumber?: bigint,
) {
  const { usdToken, multiply, codeHash } = multiplyNetwork(market.chainId);
  if (
    !multiply ||
    !codeHash ||
    sdk.chainId !== market.chainId ||
    !isAddressEqual(usdToken, market.quoteToken)
  )
    throw new Error("Real Multiply is unavailable on this network");
  const [code, deployedUsdToken] = await Promise.all([
    sdk.publicClient.getCode({ address: multiply, blockNumber }),
    sdk.publicClient.readContract({
      address: multiply,
      abi: multiplyAbi,
      functionName: "USDC",
      blockNumber,
    }),
    sdk.verifyDeployment(),
    verifyPositionSafeDeployment(sdk.publicClient, market.chainId, blockNumber),
  ]);
  if (!code || keccak256(code) !== codeHash)
    throw new Error("Unexpected YieldMultiply bytecode");
  if (!isAddressEqual(deployedUsdToken, usdToken))
    throw new Error("YieldMultiply uses a different USD token");
  return multiply;
}

export async function readPositionAccount(
  sdk: EthereumClient,
  owner: Address,
  market: MultiplyMarket,
  blockNumber: bigint,
) {
  const account = predictPositionAccount(owner, market);
  const balance = (address: Address) =>
    sdk.publicClient.readContract({
      address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account],
      blockNumber,
    });
  const [configuration, usdcBalance, tokenBalance] = await Promise.all([
    inspectPositionSafe(sdk.publicClient, account, owner, blockNumber),
    balance(market.quoteToken),
    balance(market.token),
  ]);
  return { account, ...configuration, usdcBalance, tokenBalance };
}

type Rental = Awaited<ReturnType<EthereumClient["getUsePosition"]>> & {
  id: bigint;
  tick: Awaited<ReturnType<EthereumClient["getTick"]>>;
};
export type MultiplyState = Awaited<ReturnType<typeof readMultiply>>;

export function validateMultiplyRentals(
  rentals: readonly Rental[],
  position: MultiplyPosition,
  account: Address,
  market: MultiplyMarket,
  nonce: bigint,
) {
  const [first] = rentals;
  if (
    !first ||
    rentals.length > MULTIPLY_MAX_RENTALS ||
    position.amount <= 0n ||
    position.size <= 0n ||
    nonce === 0n ||
    nonce !== position.nonce
  )
    return null;
  const side: MultiplySide = isAddressEqual(first.tick.asset, market.quoteToken)
    ? multiplySide.pump
    : multiplySide.dump;
  const asset = side === multiplySide.pump ? market.quoteToken : market.token;
  const quote = side === multiplySide.pump ? market.token : market.quoteToken;
  return rentals.every(
    (rental) =>
      rental.status === 1 &&
      isAddressEqual(rental.user, account) &&
      rental.openedAt === first.openedAt &&
      isAddressEqual(rental.tick.asset, asset) &&
      isAddressEqual(rental.tick.quote, quote) &&
      rental.maturity - rental.openedAt === MULTIPLY_TERM,
  )
    ? side
    : null;
}

export async function readMultiply(
  sdk: EthereumClient,
  owner: Address,
  market: MultiplyMarket,
  at?: bigint | Block<bigint, false, "latest">,
  positionAccount?: Awaited<ReturnType<typeof readPositionAccount>>,
) {
  const block =
    typeof at === "object"
      ? at
      : await sdk.publicClient.getBlock(
          at === undefined ? {} : { blockNumber: at },
        );
  const account = predictPositionAccount(owner, market);
  const { multiply } = multiplyNetwork(market.chainId);
  const [wallet, active, stored] = await Promise.all([
    positionAccount ?? readPositionAccount(sdk, owner, market, block.number),
    sdk.publicClient.readContract({
      address: sdk.address,
      abi: protocolAbi,
      functionName: "getUsePositions",
      args: [account, 0n, BigInt(MULTIPLY_MAX_RENTALS + 1)],
      blockNumber: block.number,
    }),
    multiply
      ? sdk.publicClient.readContract({
          address: multiply,
          abi: multiplyAbi,
          functionName: "positions",
          args: [account],
          blockNumber: block.number,
        })
      : Promise.resolve([0n, 0n, 0n] as const),
  ]);
  const ticks = new Map<bigint, ReturnType<EthereumClient["getTick"]>>();
  const rentals = await Promise.all(
    active.map(async (id): Promise<Rental> => {
      const rental = await sdk.getUsePosition(id, block.number);
      let tick = ticks.get(rental.tickId);
      if (!tick) {
        tick = sdk.getTick(rental.tickId, block.number);
        ticks.set(rental.tickId, tick);
      }
      return { ...rental, id, tick: await tick };
    }),
  );
  const [amount, size, nonce] = stored;
  const position = { amount, size, nonce };
  const side = validateMultiplyRentals(
    rentals,
    position,
    account,
    market,
    wallet.nonce,
  );
  const maturity = side
    ? rentals.reduce(
        (first, rental) => (rental.maturity < first ? rental.maturity : first),
        rentals[0].maturity,
      )
    : null;
  return {
    ...wallet,
    owner,
    market,
    position,
    rentals,
    side,
    maturity,
    valid: side !== null,
    block,
  };
}

export const multiplyKind = { open: 0, close: 1 } as const;

export function encodeExecution(
  address: Address,
  order: {
    account: Address;
    owner: Address;
    nonce: bigint;
    deadline: bigint;
    flashAmount: bigint;
    funding: bigint;
    minimumReturn: bigint;
    rentalCount: number;
    kind: number;
  },
  transactions: Hex,
  signature: Hex,
): SafeCall {
  return {
    to: address,
    value: 0n,
    data: encodeFunctionData({
      abi: multiplyAbi,
      functionName: "execute",
      args: [order, transactions, signature],
    }),
  };
}

export function multiplyCall(address: Address, data: Hex): SafeCall {
  return { to: address, value: 0n, data };
}

export function setMultiplyPosition(
  address: Address,
  { amount, size, nonce }: MultiplyPosition,
) {
  return multiplyCall(
    address,
    encodeFunctionData({
      abi: multiplyAbi,
      functionName: "setPosition",
      args: [amount, size, nonce],
    }),
  );
}

export function multiplyApproval(
  token: Address,
  spender: Address,
  amount: bigint,
) {
  return multiplyCall(
    token,
    encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, amount],
    }),
  );
}

export function confirmMultiplyBalance(
  address: Address,
  token: Address,
  expected: bigint,
) {
  return multiplyCall(
    address,
    encodeFunctionData({
      abi: multiplyAbi,
      functionName: "confirmBalance",
      args: [token, expected],
    }),
  );
}

const safeTxTypes = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

export function authorizePositionSafe(
  state: MultiplyState,
  calls: readonly SafeCall[],
) {
  const { account, owner, market, nonce } = state;
  const batch = calls.map((call) => ({ ...call }));
  const typedData = {
    domain: { chainId: market.chainId, verifyingContract: account },
    primaryType: "SafeTx",
    types: safeTxTypes,
    message: {
      ...safeBatch(batch),
      safeTxGas: 0n,
      baseGas: 0n,
      gasPrice: 0n,
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
      nonce,
    },
  } as const;
  const execution = safeOwnerExecution(account, owner, batch);
  const approval = multiplyCall(
    account,
    encodeFunctionData({
      abi: safeAbi,
      functionName: "approveHash",
      args: [hashTypedData(typedData)],
    }),
  );
  // The Safe checks the approved hash against its current nonce when called by Multicall3.
  const approvedExecution = multiplyCall(
    multicall,
    encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [
        [{ target: account, allowFailure: false, callData: execution.data }],
      ],
    }),
  );
  return {
    execution,
    approvedCalls: [approval, approvedExecution] as const,
    sign: async (wallet: WalletClient) =>
      safeOwnerExecution(
        account,
        owner,
        batch,
        await wallet.signTypedData({ ...typedData, account: owner }),
      ),
  };
}

export function authorizeMultiply(
  address: Address,
  state: MultiplyState,
  order: MultiplyExecution,
  calls: readonly SafeCall[],
) {
  const { quoteToken: usdc, chainId } = state.market;
  const step = (data: Hex) => multiplyCall(address, data);
  const transactions = calls.length ? packSafeCalls(calls) : "0x";
  const needsAllowance =
    order.flashAmount > 0n || order.kind === multiplyKind.close;
  const batch = [
    ...(order.funding > 0n
      ? [
          multiplyCall(
            usdc,
            encodeFunctionData({
              abi: erc20Abi,
              functionName: "transferFrom",
              args: [order.owner, order.account, order.funding],
            }),
          ),
        ]
      : []),
    confirmMultiplyBalance(
      address,
      usdc,
      state.usdcBalance + order.funding + order.flashAmount,
    ),
    ...calls,
    ...(needsAllowance
      ? [multiplyApproval(usdc, address, (1n << 256n) - 1n)]
      : []),
    step(
      encodeFunctionData({
        abi: multiplyAbi,
        functionName: "settle",
        args: [order],
      }),
    ),
    ...(needsAllowance ? [multiplyApproval(usdc, address, 0n)] : []),
  ];
  const typedData = {
    domain: { chainId, verifyingContract: order.account },
    primaryType: "SafeTx",
    types: safeTxTypes,
    message: {
      to: safeDeployment.multiSend,
      value: 0n,
      data: encodeFunctionData({
        abi: multiSendAbi,
        functionName: "multiSend",
        args: [packSafeCalls(batch)],
      }),
      operation: 1,
      safeTxGas: 0n,
      baseGas: 0n,
      gasPrice: 0n,
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
      nonce: order.nonce,
    },
  } as const;
  const safeTxHash = hashTypedData(typedData);
  const approval = multiplyCall(
    order.account,
    encodeFunctionData({
      abi: safeAbi,
      functionName: "approveHash",
      args: [safeTxHash],
    }),
  );
  const approvedSignature = concatHex([
    padHex(order.owner, { size: 32 }),
    zeroHash,
    "0x01",
  ]);
  const signedOrder = { ...order };
  const execute = (signature: Hex) =>
    encodeExecution(address, signedOrder, transactions, signature);
  return {
    approval,
    approvedSignature,
    approvedExecution: execute(approvedSignature),
    safeTxHash,
    typedData,
    execute,
    sign: (wallet: WalletClient) =>
      wallet.signTypedData({ ...typedData, account: signedOrder.owner }),
  };
}

/** Pack one dynamic contract-owner signature for Safe's signature checker. */
export function multiplyContractSignature(owner: Address, signature: Hex) {
  return concatHex([
    padHex(owner, { size: 32 }),
    toHex(65, { size: 32 }),
    "0x00",
    toHex(size(signature), { size: 32 }),
    signature,
  ]);
}

export type MultiplyAuthorization = ReturnType<typeof authorizeMultiply>;

function balanceSlot(owner: Address, slot: bigint) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }],
      [owner, slot],
    ),
  );
}

/** Match the configured USD token's packed or plain balance mapping against Morpho's actual balance. */
export async function findMultiplyFundingSlot(
  sdk: EthereumClient,
  market: MultiplyMarket,
  blockNumber: bigint,
  referenceBalance?: bigint,
) {
  const address = market.quoteToken;
  const holder = morphoDeployments[market.chainId];
  const actual =
    referenceBalance ??
    (await sdk.publicClient.readContract({
      address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [holder],
      blockNumber,
    }));
  if (actual === 0n) throw new Error("Simulation funding unavailable");
  const slots = await Promise.all(
    Array.from({ length: 16 }, async (_, index) => {
      const slot = BigInt(index);
      const value = await sdk.publicClient.getStorageAt({
        address,
        slot: balanceSlot(holder, slot),
        blockNumber,
      });
      return value && BigInt(value) === actual ? slot : undefined;
    }),
  );
  const matches = slots.filter((slot) => slot !== undefined);
  if (matches.length !== 1) throw new Error("Simulation funding unavailable");
  return matches[0];
}

export function simulateMultiplyFunding(
  state: MultiplyState,
  slot: bigint,
  funding: bigint,
): StateOverride {
  return [
    {
      address: state.market.quoteToken,
      stateDiff: [
        {
          slot: balanceSlot(state.owner, slot),
          value: toHex(funding, { size: 32 }),
        },
      ],
    },
  ];
}

export class MultiplySimulationRevertedError extends Error {
  constructor(cause: unknown) {
    super(
      cause instanceof Error ? cause.message : "Multiply simulation reverted",
      { cause },
    );
  }
}

export async function simulateMultiplyExecution(
  sdk: EthereumClient,
  address: Address,
  state: MultiplyState,
  auth: MultiplyAuthorization,
  preparation: readonly SafeCall[],
  options: {
    stateOverrides?: StateOverride;
    replay?: readonly SafeCall[];
    readAfter?: readonly SafeCall[];
  } = {},
) {
  const { owner, market, account } = state;
  const balance = (token: Address, holder: Address) =>
    multiplyCall(
      token,
      encodeFunctionData({
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [holder],
      }),
    );
  const ownerUSD = balance(market.quoteToken, owner);
  const position = multiplyCall(
    address,
    encodeFunctionData({
      abi: multiplyAbi,
      functionName: "positions",
      args: [account],
    }),
  );
  const calls = [...preparation, auth.approval, auth.approvedExecution];
  const replay = options.replay ?? [];
  const readAfter = options.readAfter ?? [];
  const simulation = await sdk.publicClient.simulateCalls({
    account: owner,
    blockNumber: state.block.number,
    validation: false,
    stateOverrides: options.stateOverrides,
    calls: [
      ...replay,
      ownerUSD,
      ...calls,
      ownerUSD,
      position,
      balance(market.quoteToken, account),
      balance(market.token, account),
      ...readAfter,
    ],
  });
  for (const result of simulation.results)
    if (result.status === "failure")
      throw new MultiplySimulationRevertedError(result.error);
  const results = simulation.results
    .slice(replay.length)
    .map((result) => (result.status === "success" ? result.data : "0x"));
  const amount = decodeFunctionResult({
    abi: multiplyAbi,
    functionName: "execute",
    data: results[calls.length],
  });
  const before = decodeFunctionResult({
    abi: erc20Abi,
    functionName: "balanceOf",
    data: results[0],
  });
  const after = decodeFunctionResult({
    abi: erc20Abi,
    functionName: "balanceOf",
    data: results[calls.length + 1],
  });
  const [committed, size, nonce] = decodeFunctionResult({
    abi: multiplyAbi,
    functionName: "positions",
    data: results[calls.length + 2],
  });
  const readBalance = (data: Hex) =>
    decodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", data });
  return {
    remainingUSD: readBalance(results[calls.length + 3]),
    remainingToken: readBalance(results[calls.length + 4]),
    returnAmount: amount,
    ownerDelta: after - before,
    ownerBalanceBefore: before,
    position: { amount: committed, size, nonce },
    gas: simulation.results
      .slice(replay.length + 1, replay.length + 1 + calls.length)
      .reduce((sum, result) => sum + result.gasUsed, 0n),
    blockNumber: state.block.number,
    timestamp: simulation.block.timestamp,
    reads: results.slice(calls.length + 5),
  };
}
