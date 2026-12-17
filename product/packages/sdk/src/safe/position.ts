import {
  encodeAbiParameters,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  zeroAddress,
  zeroHash,
  type Address,
  type PublicClient,
} from "viem";
import { MAX_UINT256, PositionStrategy } from "../constants.ts";
import { networks } from "../ethereum/networks.ts";
import {
  UnsupportedSafeError,
  deploySafe,
  multicall,
  predictSafe,
  proxyCodeHash,
  safeAbi,
  safeConfigurationCalls,
  safeDeployment,
  sentinel,
  singletonWord,
  validOwner,
  verifySafeDependencies,
} from "./core.ts";

export function verifyPositionSafeDeployment(
  client: PublicClient,
  expectedChainId: number,
  blockNumber?: bigint,
) {
  return verifySafeDependencies(
    client,
    expectedChainId,
    "The RPC is on the wrong network for this Position Account",
    { blockNumber },
  );
}

const POSITION_NAMESPACE = {
  [PositionStrategy.Multiply]: "yld.cx/multiply/safe/v1",
  [PositionStrategy.Range]: "yld.cx/range/safe/v1",
} as const;

export type PositionAccountKey = {
  owner: Address;
  chainId: number;
  marketKey: string;
  strategy: PositionStrategy;
  positionIndex: bigint;
};

function positionCreationArgs({
  owner,
  chainId,
  marketKey,
  strategy,
  positionIndex,
}: PositionAccountKey) {
  if (
    !validOwner(owner) ||
    !networks.some(({ chain }) => chain.id === chainId) ||
    positionIndex < 0n ||
    positionIndex > MAX_UINT256
  )
    throw new Error("Invalid Position Account owner, network or index");
  const initializer = encodeFunctionData({
    abi: safeAbi,
    functionName: "setup",
    args: [
      [owner],
      1n,
      zeroAddress,
      "0x",
      zeroAddress,
      zeroAddress,
      0n,
      zeroAddress,
    ],
  });
  const types = [
    { type: "string" },
    { type: "uint256" },
    { type: "string" },
    { type: "address" },
  ] as const;
  const values = [
    POSITION_NAMESPACE[strategy],
    BigInt(chainId),
    marketKey,
    owner,
  ] as const;
  const legacy = strategy === PositionStrategy.Multiply && positionIndex === 0n;
  const salt = legacy
    ? encodeAbiParameters(types, values)
    : encodeAbiParameters(
        [...types, { type: "uint256" }],
        [...values, positionIndex],
      );
  return [
    safeDeployment.singleton,
    initializer,
    BigInt(keccak256(salt)),
  ] as const;
}

function resolvePositionKey(
  key: PositionAccountKey | Address,
  chainId?: number,
  marketKey?: string,
) {
  if (typeof key !== "string") return key;
  if (chainId === undefined || marketKey === undefined)
    throw new Error("Missing Position Account network or market");
  return {
    owner: key,
    chainId,
    marketKey,
    strategy: PositionStrategy.Multiply,
    positionIndex: 0n,
  };
}

export function positionSafeAddress(key: PositionAccountKey): Address;
export function positionSafeAddress(
  owner: Address,
  chainId: number,
  marketKey: string,
): Address;
export function positionSafeAddress(
  key: PositionAccountKey | Address,
  chainId?: number,
  marketKey?: string,
) {
  return predictSafe(
    positionCreationArgs(resolvePositionKey(key, chainId, marketKey)),
  );
}

export function positionSafeDeployment(
  key: PositionAccountKey,
): ReturnType<typeof deploySafe>;
export function positionSafeDeployment(
  owner: Address,
  chainId: number,
  marketKey: string,
): ReturnType<typeof deploySafe>;
export function positionSafeDeployment(
  key: PositionAccountKey | Address,
  chainId?: number,
  marketKey?: string,
) {
  return deploySafe(
    positionCreationArgs(resolvePositionKey(key, chainId, marketKey)),
  );
}

export async function inspectPositionSafe(
  client: PublicClient,
  address: Address,
  owner: Address,
  blockNumber: bigint,
) {
  const code = await client.getCode({ address, blockNumber });
  if (!code || code === "0x") return { deployed: false, nonce: 0n };
  if (keccak256(code) !== proxyCodeHash)
    throw new UnsupportedSafeError("Unexpected Position Account bytecode");
  const [owners, threshold, [modules, next], handler, guard, singleton, nonce] =
    await client.multicall({
      contracts: [
        ...safeConfigurationCalls(address),
        { address, abi: safeAbi, functionName: "nonce" },
      ],
      allowFailure: false,
      multicallAddress: multicall,
      blockNumber,
    });
  if (
    owners.length !== 1 ||
    !isAddressEqual(owners[0], owner) ||
    threshold !== 1n ||
    modules.length !== 0 ||
    !isAddressEqual(next, sentinel) ||
    guard !== zeroHash ||
    handler !== zeroHash ||
    singleton.toLowerCase() !== singletonWord
  )
    throw new UnsupportedSafeError("Unexpected Position Account configuration");
  return { deployed: true, nonce };
}

export const safeTxTypes = {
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
