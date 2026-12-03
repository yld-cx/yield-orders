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
  padHex,
  size,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import { pairKey } from "../registry/addresses.ts";
import {
  inspectPositionSafe,
  multiSendAbi,
  packSafeCalls,
  positionSafeAddress,
  positionSafeDeployment,
  safeAbi,
  safeDeployment,
  verifySafeDeployment,
  type SafeCall,
} from "../safe.ts";
import { protocolAbi } from "./abi.ts";
import type { EthereumClient } from "./client.ts";
import { getNetwork, type NetworkChainId } from "./networks.ts";
import { multiplyAbi, multiplyDeployments } from "./multiply.generated.ts";

export { multiplyAbi };
export const MULTIPLY_DAYS = 7;
export const MULTIPLY_TERM = BigInt(MULTIPLY_DAYS * 86400);
export const MULTIPLY_MAX_RENTALS = 8;
const PAGE_SIZE = 32n;
export type MultiplySide = "dump" | "pump";
export type MultiplyMarket = ReturnType<typeof multiplyMarket>;
export type MultiplyExecution = Parameters<typeof encodeExecution>[1];
export type MultiplyPosition = { amount: bigint; size: bigint; index: bigint };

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
    sdk.publicClient.getCode({ address: multiply }),
    sdk.publicClient.readContract({
      address: multiply,
      abi: multiplyAbi,
      functionName: "USDC",
    }),
    sdk.verifyDeployment(),
    verifySafeDeployment(sdk.publicClient, market.chainId, "position"),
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
) {
  const latest = rentals.reduce<Rental | undefined>(
    (current, rental) =>
      !current || rental.id > current.id ? rental : current,
    undefined,
  );
  if (
    !latest ||
    position.amount <= 0n ||
    position.size <= 0n ||
    latest.id !== position.index
  )
    return null;
  const side: MultiplySide = isAddressEqual(
    latest.tick.asset,
    market.quoteToken,
  )
    ? "pump"
    : "dump";
  const asset = side === "pump" ? market.quoteToken : market.token;
  const quote = side === "pump" ? market.token : market.quoteToken;
  return rentals.every(
    (rental) =>
      rental.status === 1 &&
      isAddressEqual(rental.user, account) &&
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
  blockNumber?: bigint,
) {
  const block = await sdk.publicClient.getBlock(
    blockNumber === undefined ? {} : { blockNumber },
  );
  const account = predictPositionAccount(owner, market);
  const { multiply } = multiplyNetwork(market.chainId);
  const ids = async () => {
    const active: bigint[] = [];
    for (let offset = 0n; ; offset += PAGE_SIZE) {
      const page = await sdk.publicClient.readContract({
        address: sdk.address,
        abi: protocolAbi,
        functionName: "getUsePositions",
        args: [account, offset, PAGE_SIZE],
        blockNumber: block.number,
      });
      active.push(...page);
      if (page.length < PAGE_SIZE) return active;
    }
  };
  const [wallet, active, stored] = await Promise.all([
    readPositionAccount(sdk, owner, market, block.number),
    ids(),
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
  const [amount, size, index] = stored;
  const position = { amount, size, index };
  const side = validateMultiplyRentals(rentals, position, account, market);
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

const executionParam = multiplyAbi.find(
  (item) => item.type === "function" && item.name === "contextHash",
)!.inputs[0];
export const multiplyKind = { pump: 0, dump: 1, close: 2, recover: 3 } as const;

export function encodeExecution(
  address: Address,
  order: {
    account: Address;
    owner: Address;
    token: Address;
    nonce: bigint;
    deadline: bigint;
    flashAmount: bigint;
    funding: bigint;
    minimumReturn: bigint;
    recoveryUSDC: bigint;
    recoveryToken: bigint;
    kind: number;
    prefunded: boolean;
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

export function authorizeMultiply(
  address: Address,
  state: MultiplyState,
  order: MultiplyExecution,
  calls: readonly SafeCall[],
) {
  const { quoteToken: usdc, chainId } = state.market;
  const hash = keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        executionParam,
      ],
      [BigInt(chainId), address, usdc, order],
    ),
  );
  const step = (data: Hex) => multiplyCall(address, data);
  const usdcBaseline =
    state.usdcBalance - (order.prefunded ? order.funding : order.recoveryUSDC);
  const tokenBaseline = state.tokenBalance - order.recoveryToken;
  const transactions = calls.length ? packSafeCalls(calls) : "0x";
  const batch = [
    step(
      encodeFunctionData({
        abi: multiplyAbi,
        functionName: "confirmContext",
        args: [hash],
      }),
    ),
    ...(!order.prefunded && order.funding > 0n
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
    step(
      encodeFunctionData({
        abi: multiplyAbi,
        functionName: "confirmFunding",
        args: [
          usdcBaseline + order.funding + order.flashAmount + order.recoveryUSDC,
        ],
      }),
    ),
    ...calls,
    ...(order.kind >= multiplyKind.close
      ? [multiplyApproval(order.token, address, (1n << 256n) - 1n)]
      : []),
    multiplyApproval(usdc, address, (1n << 256n) - 1n),
    step(
      encodeFunctionData({
        abi: multiplyAbi,
        functionName: "finish",
        args: [order, usdcBaseline, tokenBaseline],
      }),
    ),
    multiplyApproval(usdc, address, 0n),
    ...(order.kind >= multiplyKind.close
      ? [multiplyApproval(order.token, address, 0n)]
      : []),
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
  const approval = multiplyCall(
    order.account,
    encodeFunctionData({
      abi: safeAbi,
      functionName: "approveHash",
      args: [hashTypedData(typedData)],
    }),
  );
  const approvedSignature = concatHex([
    padHex(order.owner, { size: 32 }),
    zeroHash,
    "0x01",
  ]);
  return {
    approval,
    approvedSignature,
    typedData,
    execute: (signature: Hex) =>
      encodeExecution(address, order, transactions, signature),
    sign: (wallet: WalletClient) =>
      wallet.signTypedData({ ...typedData, account: order.owner }),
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

export async function simulateMultiplyExecution(
  sdk: EthereumClient,
  address: Address,
  state: MultiplyState,
  auth: MultiplyAuthorization,
  preparation: readonly SafeCall[],
) {
  const { owner, market, account } = state;
  const balance = multiplyCall(
    market.quoteToken,
    encodeFunctionData({
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
    }),
  );
  const position = multiplyCall(
    address,
    encodeFunctionData({
      abi: multiplyAbi,
      functionName: "positions",
      args: [account],
    }),
  );
  const execution = auth.execute(auth.approvedSignature);
  const simulation = await sdk.publicClient.simulateCalls({
    account: owner,
    blockNumber: state.block.number,
    validation: false,
    calls: [
      balance,
      ...preparation,
      auth.approval,
      execution,
      balance,
      position,
    ],
  });
  for (const result of simulation.results)
    if (result.status === "failure") throw result.error;
  const results = simulation.results.map((result) =>
    result.status === "success" ? result.data : "0x",
  );
  const amount = decodeFunctionResult({
    abi: multiplyAbi,
    functionName: "execute",
    data: results.at(-3)!,
  });
  const before = decodeFunctionResult({
    abi: erc20Abi,
    functionName: "balanceOf",
    data: results[0],
  });
  const after = decodeFunctionResult({
    abi: erc20Abi,
    functionName: "balanceOf",
    data: results.at(-2)!,
  });
  const [committed, size, index] = decodeFunctionResult({
    abi: multiplyAbi,
    functionName: "positions",
    data: results.at(-1)!,
  });
  return {
    returnAmount: amount,
    ownerDelta: after - before,
    position: { amount: committed, size, index },
    gas: simulation.results
      .slice(1, -2)
      .reduce((sum, result) => sum + result.gasUsed, 0n),
    blockNumber: state.block.number,
    timestamp: simulation.block.timestamp,
  };
}
