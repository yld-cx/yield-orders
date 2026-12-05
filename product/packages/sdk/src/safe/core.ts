import {
  concatHex,
  decodeFunctionResult,
  encodeFunctionData,
  encodePacked,
  getCreate2Address,
  isAddress,
  isAddressEqual,
  keccak256,
  padHex,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { entryPoint07Address } from "viem/account-abstraction";
import { networks } from "../ethereum/networks.ts";

// Canonical v1.4.1 and v0.3.0 deployments on Ethereum, Base and Robinhood.
export const safeDeployment = {
  version: "1.4.1",
  moduleVersion: "0.3.0",
  factory: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67",
  singleton: "0x41675C099F32341bf84BFc5382aF534df5C7461a",
  moduleSetup: "0x2dd68b007B46fBe91B9A7c3EDa5A7a1063cB5b47",
  module: "0x75cf11467937ce3F2f357CE24ffc3DBF8fD5c226",
  multiSend: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2",
  entryPoint: entryPoint07Address,
} as const;

export const multicall = "0xca11bde05977b3631167028862be2a173976ca11";
const dependencies = [
  [
    "SafeProxyFactory",
    safeDeployment.factory,
    "0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317",
  ],
  [
    "Safe singleton",
    safeDeployment.singleton,
    "0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4",
  ],
  [
    "MultiSendCallOnly",
    safeDeployment.multiSend,
    "0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939",
  ],
  [
    "Multicall3",
    multicall,
    "0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891",
  ],
] as const;
export const proxyCodeHash =
  "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c";
// keccak256(factory.proxyCreationCode() ++ abi.encode(singleton))
const proxyInitCodeHash =
  "0x76733d705f71b79841c0ee960a0ca880f779cde7ef446c989e6d23efc0a4adfb";
export const singletonSlot = zeroHash;
const fallbackSlot = BigInt(
  keccak256(toHex("fallback_manager.handler.address")),
);
const guardSlot = BigInt(keccak256(toHex("guard_manager.guard.address")));
export const sentinel = "0x0000000000000000000000000000000000000001";
export const safeFactoryAbi = parseAbi([
  "function proxyCreationCode() pure returns (bytes)",
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "event ProxyCreation(address indexed proxy, address singleton)",
]);
export const safeAbi = parseAbi([
  "function masterCopy() view returns (address)",
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function nonce() view returns (uint256)",
  "function approveHash(bytes32 hashToApprove)",
  "function approvedHashes(address owner, bytes32 hash) view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function isOwner(address owner) view returns (bool)",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function getStorageAt(uint256 offset, uint256 length) view returns (bytes)",
  "function addOwnerWithThreshold(address owner, uint256 threshold)",
  "function removeOwner(address prevOwner, address owner, uint256 threshold)",
  "function swapOwner(address prevOwner, address oldOwner, address newOwner)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
  "event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 indexed txHash, uint256 payment)",
]);
export const multiSendAbi = parseAbi([
  "function multiSend(bytes transactions) payable",
]);

export class UnsupportedSafeError extends Error {}
export class UnsupportedSafeDeploymentError extends UnsupportedSafeError {}

export function validOwner(owner: Address) {
  return (
    isAddress(owner) &&
    !isAddressEqual(owner, zeroAddress) &&
    !isAddressEqual(owner, sentinel)
  );
}

type SafeDependency = readonly [name: string, address: Address, codeHash: Hex];
export type SafeCreationArgs = readonly [
  singleton: Address,
  initializer: Hex,
  nonce: bigint,
];

export function predictSafe([, initializer, nonce]: SafeCreationArgs) {
  return getCreate2Address({
    from: safeDeployment.factory,
    salt: keccak256(
      encodePacked(["bytes32", "uint256"], [keccak256(initializer), nonce]),
    ),
    bytecodeHash: proxyInitCodeHash,
  });
}

export function deploySafe(args: SafeCreationArgs): SafeCall {
  return {
    to: safeDeployment.factory,
    value: 0n,
    data: encodeFunctionData({
      abi: safeFactoryAbi,
      functionName: "createProxyWithNonce",
      args,
    }),
  };
}

export async function verifySafeDependencies(
  client: PublicClient,
  expectedChainId: number,
  wrongNetworkMessage: string,
  options: {
    additionalDependencies?: readonly SafeDependency[];
    blockNumber?: bigint;
  } = {},
) {
  const [chainId, blockNumber] = await Promise.all([
    client.getChainId(),
    options.blockNumber ?? client.getBlockNumber({ cacheTime: 0 }),
  ]);
  if (
    chainId !== expectedChainId ||
    !networks.some(({ chain }) => chain.id === chainId)
  )
    throw new UnsupportedSafeDeploymentError(wrongNetworkMessage);
  await Promise.all(
    [...dependencies, ...(options.additionalDependencies ?? [])].map(
      async ([name, address, hash]) => {
        const code = await client.getCode({ address, blockNumber });
        if (!code || keccak256(code) !== hash)
          throw new UnsupportedSafeDeploymentError(
            `Unsupported Safe deployment on chain ${chainId}: ${name} bytecode did not match`,
          );
      },
    ),
  );
  return blockNumber;
}

export const masterCopyCall = encodeFunctionData({
  abi: safeAbi,
  functionName: "masterCopy",
});
export const singletonWord = padHex(safeDeployment.singleton, {
  size: 32,
}).toLowerCase();

export function safeConfigurationCalls(address: Address) {
  const call = { address, abi: safeAbi } as const;
  return [
    { ...call, functionName: "getOwners" },
    { ...call, functionName: "getThreshold" },
    { ...call, functionName: "getModulesPaginated", args: [sentinel, 1n] },
    { ...call, functionName: "getStorageAt", args: [fallbackSlot, 1n] },
    { ...call, functionName: "getStorageAt", args: [guardSlot, 1n] },
    { ...call, functionName: "getStorageAt", args: [0n, 1n] },
  ] as const;
}

export type SafeCall = { to: Address; value: bigint; data: Hex };

export function safeBatch(calls: readonly SafeCall[]) {
  if (!calls.length)
    throw new Error("Safe execution requires at least one call");
  for (const { to, value, data } of calls) {
    if (
      !isAddress(to) ||
      isAddressEqual(to, zeroAddress) ||
      value < 0n ||
      value >= 2n ** 256n ||
      !/^0x(?:[0-9a-f]{2})*$/i.test(data)
    )
      throw new Error("Invalid Safe execution call");
  }
  if (calls.length === 1) return { ...calls[0], operation: 0 };
  return {
    to: safeDeployment.multiSend,
    value: 0n,
    operation: 1,
    data: encodeFunctionData({
      abi: multiSendAbi,
      functionName: "multiSend",
      args: [packSafeCalls(calls)],
    }),
  };
}

export function packSafeCalls(calls: readonly SafeCall[]) {
  return concatHex(
    calls.map(({ to, value, data }) =>
      encodePacked(
        ["uint8", "address", "uint256", "uint256", "bytes"],
        [0, to, value, BigInt((data.length - 2) / 2), data],
      ),
    ),
  );
}

export function safeOwnerExecution(
  account: Address,
  owner: Address,
  calls: readonly SafeCall[],
  signature = concatHex([padHex(owner, { size: 32 }), zeroHash, "0x01"]),
) {
  const { to, value, data, operation } = safeBatch(calls);
  return {
    to: account,
    value: 0n,
    data: encodeFunctionData({
      abi: safeAbi,
      functionName: "execTransaction",
      args: [
        to,
        value,
        data,
        operation,
        0n,
        0n,
        0n,
        zeroAddress,
        zeroAddress,
        signature,
      ],
    }),
  };
}

export function assertSafeExecutionResult(data: Hex | undefined) {
  if (
    !data ||
    !decodeFunctionResult({
      abi: safeAbi,
      functionName: "execTransaction",
      data,
    })
  )
    throw new Error("Safe transaction execution failed");
}

export function assertSafeExecution(
  receipt: TransactionReceipt,
  account: Address,
  expectedHash?: Hex,
) {
  const events = parseEventLogs({
    abi: safeAbi,
    eventName: ["ExecutionSuccess", "ExecutionFailure"],
    logs: receipt.logs.filter(({ address }) =>
      isAddressEqual(address, account),
    ),
  });
  if (
    receipt.status !== "success" ||
    events.length !== 1 ||
    events[0].eventName !== "ExecutionSuccess" ||
    (expectedHash !== undefined && events[0].args.txHash !== expectedHash)
  )
    throw new Error("Safe transaction execution failed");
}
