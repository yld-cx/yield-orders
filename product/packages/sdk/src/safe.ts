import {
  concatHex,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getCreate2Address,
  isAddress,
  isAddressEqual,
  keccak256,
  multicall3Abi,
  padHex,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type MulticallReturnType,
  type PrivateKeyAccount,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import {
  entryPoint07Abi,
  entryPoint07Address,
  toPackedUserOperation,
  type UserOperation,
} from "viem/account-abstraction";
import { networks } from "./ethereum/networks.ts";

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

const multicall = "0xca11bde05977b3631167028862be2a173976ca11";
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
    "SafeModuleSetup",
    safeDeployment.moduleSetup,
    "0xaf2d170bb766d2773c3fa88717f5b3599827478074d3767d1dee55e5c2f3fbcb",
  ],
  [
    "Safe4337Module",
    safeDeployment.module,
    "0x2aea997c4e3cf0e2f333025372e219abcfde81c21fc2f8fb066414a5685dd3e0",
  ],
  [
    "MultiSendCallOnly",
    safeDeployment.multiSend,
    "0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939",
  ],
  [
    "EntryPoint v0.7",
    safeDeployment.entryPoint,
    "0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58",
  ],
  [
    "Multicall3",
    multicall,
    "0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891",
  ],
] as const;
const proxyCodeHash =
  "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c";
// keccak256(factory.proxyCreationCode() ++ abi.encode(singleton))
const proxyInitCodeHash =
  "0x76733d705f71b79841c0ee960a0ca880f779cde7ef446c989e6d23efc0a4adfb";
const singletonSlot = zeroHash;
const fallbackSlot = BigInt(
  keccak256(toHex("fallback_manager.handler.address")),
);
const guardSlot = BigInt(keccak256(toHex("guard_manager.guard.address")));
const sentinel = "0x0000000000000000000000000000000000000001";
const namespace = "yld.cx/agents/safe/v1";
export const agentWalletLimit = 32;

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
export const safe4337ModuleAbi = parseAbi([
  "function SUPPORTED_ENTRYPOINT() view returns (address)",
  "function executeUserOpWithErrorString(address to, uint256 value, bytes data, uint8 operation)",
  "function getOperationHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp) view returns (bytes32)",
]);
const moduleSetupAbi = parseAbi(["function enableModules(address[] modules)"]);
export const multiSendAbi = parseAbi([
  "function multiSend(bytes transactions) payable",
]);

export class UnsupportedSafeError extends Error {}
export class UnsupportedSafeDeploymentError extends UnsupportedSafeError {}

function validOwner(owner: Address) {
  return (
    isAddress(owner) &&
    !isAddressEqual(owner, zeroAddress) &&
    !isAddressEqual(owner, sentinel)
  );
}

function creationArgs(main: Address, index: number) {
  if (
    !validOwner(main) ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= agentWalletLimit
  )
    throw new Error("Invalid Agent Wallet owner or index");
  const initializer = encodeFunctionData({
    abi: safeAbi,
    functionName: "setup",
    args: [
      [main],
      1n,
      safeDeployment.moduleSetup,
      encodeFunctionData({
        abi: moduleSetupAbi,
        functionName: "enableModules",
        args: [[safeDeployment.module]],
      }),
      safeDeployment.module,
      zeroAddress,
      0n,
      zeroAddress,
    ],
  });
  const nonce = BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "string" }, { type: "uint256" }],
        [namespace, BigInt(index)],
      ),
    ),
  );
  return [safeDeployment.singleton, initializer, nonce] as const;
}

export function predictAgentWallet(main: Address, index: number) {
  const [, initializer, nonce] = creationArgs(main, index);
  return getCreate2Address({
    from: safeDeployment.factory,
    salt: keccak256(
      encodePacked(["bytes32", "uint256"], [keccak256(initializer), nonce]),
    ),
    bytecodeHash: proxyInitCodeHash,
  });
}

export function deployAgentWallet(main: Address, index: number) {
  return {
    to: safeDeployment.factory,
    value: 0n,
    data: encodeFunctionData({
      abi: safeFactoryAbi,
      functionName: "createProxyWithNonce",
      args: creationArgs(main, index),
    }),
  };
}

export async function verifySafeDeployment(
  client: PublicClient,
  expectedChainId: number,
  purpose: "agent" | "position" = "agent",
) {
  const [chainId, blockNumber] = await Promise.all([
    client.getChainId(),
    client.getBlockNumber({ cacheTime: 0 }),
  ]);
  if (
    chainId !== expectedChainId ||
    !networks.some(({ chain }) => chain.id === chainId)
  )
    throw new UnsupportedSafeDeploymentError(
      purpose === "agent"
        ? "The RPC is on the wrong network for this Agent Wallet"
        : "The RPC is on the wrong network for this Position Account",
    );
  await Promise.all(
    dependencies
      .filter(
        ([name]) =>
          purpose === "agent" ||
          !["SafeModuleSetup", "Safe4337Module", "EntryPoint v0.7"].includes(
            name,
          ),
      )
      .map(async ([name, address, hash]) => {
        const code = await client.getCode({ address, blockNumber });
        if (!code || keccak256(code) !== hash)
          throw new UnsupportedSafeDeploymentError(
            `Unsupported Safe deployment on chain ${chainId}: ${name} bytecode did not match`,
          );
      }),
  );
  return blockNumber;
}

type SafeInspection =
  | { address: Address; status: "verified"; owners: readonly Address[] }
  | { address: Address; status: "undeployed" | "unsupported"; reason: string };

const masterCopyCall = encodeFunctionData({
  abi: safeAbi,
  functionName: "masterCopy",
});
const singletonWord = padHex(safeDeployment.singleton, {
  size: 32,
}).toLowerCase();

function safeConfigurationCalls(address: Address) {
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

type SafeConfiguration = MulticallReturnType<
  ReturnType<typeof safeConfigurationCalls>,
  false
>;

async function inspectSafeWallets(
  client: PublicClient,
  addresses: readonly Address[],
  blockNumber: bigint,
  probedSingletons?: ReadonlyMap<Address, Hex>,
) {
  // Product batches these RPC reads. Only inspect storage on known proxies.
  const proxies = await Promise.all(
    addresses.map(async (address) => {
      const code = await client.getCode({ address, blockNumber });
      if (!code || code === "0x") return "undeployed";
      if (keccak256(code) !== proxyCodeHash) return "unsupported";
      if (probedSingletons)
        return probedSingletons.get(address)?.toLowerCase() === singletonWord
          ? "verified"
          : "unsupported";
      const singleton = await client.getStorageAt({
        address,
        slot: singletonSlot,
        blockNumber,
      });
      return singleton?.toLowerCase() === singletonWord
        ? "verified"
        : "unsupported";
    }),
  );
  const groups = addresses.flatMap((address, index) =>
    proxies[index] === "verified" ? [safeConfigurationCalls(address)] : [],
  );
  const results = groups.length
    ? await client.multicall({
        contracts: groups.flat(),
        allowFailure: false,
        batchSize: 0,
        multicallAddress: multicall,
        blockNumber,
      })
    : [];
  const callsPerWallet = groups[0]?.length ?? 0;
  let offset = 0;
  return addresses.map((address, index): SafeInspection => {
    const status = proxies[index];
    if (status !== "verified")
      return {
        address,
        status,
        reason:
          status === "undeployed"
            ? "Safe Agent Wallet is not deployed"
            : "Unsupported Safe proxy or singleton",
      };
    const [owners, threshold, [modules, next], handler, guard, singleton] =
      results.slice(offset, offset + callsPerWallet) as SafeConfiguration;
    offset += callsPerWallet;
    if (
      singleton.toLowerCase() !== singletonWord ||
      threshold !== 1n ||
      owners.length < 1 ||
      owners.length > 2 ||
      owners.some(
        (owner) => !validOwner(owner) || isAddressEqual(owner, address),
      ) ||
      new Set(owners.map((owner) => owner.toLowerCase())).size !==
        owners.length ||
      modules.length !== 1 ||
      !isAddressEqual(modules[0], safeDeployment.module) ||
      !isAddressEqual(next, sentinel) ||
      handler.toLowerCase() !==
        padHex(safeDeployment.module, { size: 32 }).toLowerCase() ||
      guard !== zeroHash
    )
      return {
        address,
        status: "unsupported",
        reason:
          "Unsupported Safe owner, module, fallback handler or guard configuration",
      };
    return { address, status, owners };
  });
}

export async function verifySafeWallet(
  client: PublicClient,
  address: Address,
  expectedChainId: number,
) {
  const blockNumber = await verifySafeDeployment(client, expectedChainId);
  const [wallet] = await inspectSafeWallets(client, [address], blockNumber);
  if (wallet.status !== "verified")
    throw new UnsupportedSafeError(wallet.reason);
  return { ...wallet, blockNumber, implementation: safeDeployment.singleton };
}

export interface AgentWallet {
  address: Address;
  index: number;
}

export async function discoverAgentWallets(
  client: PublicClient,
  main: Address,
  chainId: number,
  { walletsPerBatch = agentWalletLimit }: { walletsPerBatch?: number } = {},
) {
  if (
    !Number.isInteger(walletsPerBatch) ||
    walletsPerBatch < 1 ||
    walletsPerBatch > agentWalletLimit
  )
    throw new RangeError(
      `Agent Wallet batch size must be between 1 and ${agentWalletLimit}`,
    );
  const blockNumber = await verifySafeDeployment(client, chainId);
  const slots = Array.from({ length: agentWalletLimit }, (_, index) => ({
    address: predictAgentWallet(main, index),
    index,
  }));
  const probes = await client.readContract({
    address: multicall,
    abi: multicall3Abi,
    functionName: "aggregate3",
    args: [
      slots.map(({ address }) => ({
        target: address,
        callData: masterCopyCall,
        allowFailure: true,
      })),
    ],
    blockNumber,
  });
  if (probes.length !== slots.length)
    throw new Error("Incomplete Agent Wallet discovery response");

  const candidates = slots.filter(
    (_, index) => !probes[index].success || probes[index].returnData !== "0x",
  );
  const probedSingletons = new Map(
    candidates.flatMap(({ address, index }) =>
      probes[index].success
        ? [[address, probes[index].returnData] as const]
        : [],
    ),
  );
  const inspectCandidates = async () => {
    const inspected: SafeInspection[] = [];
    for (
      let offset = 0;
      offset < candidates.length;
      offset += walletsPerBatch
    ) {
      const addresses = candidates
        .slice(offset, offset + walletsPerBatch)
        .map(({ address }) => address);
      inspected.push(
        ...(await inspectSafeWallets(
          client,
          addresses,
          blockNumber,
          probedSingletons,
        )),
      );
    }
    return inspected;
  };
  const [inspected, firstEmpty] = await Promise.all([
    inspectCandidates(),
    findEmptySlot(client, slots, probes, blockNumber),
  ]);
  const wallets = inspected.flatMap((wallet, index) =>
    wallet.status === "verified" &&
    wallet.owners.some((owner) => isAddressEqual(owner, main))
      ? [{ ...candidates[index], owners: wallet.owners }]
      : [],
  );
  const emptyCandidate = inspected.findIndex(
    ({ status }) => status === "undeployed",
  );
  const candidate = candidates[emptyCandidate];
  const next =
    candidate && (!firstEmpty.next || candidate.index < firstEmpty.next.index)
      ? candidate
      : firstEmpty.next;
  const unsupported = inspected.filter(
    ({ status }) => status === "unsupported",
  );
  return {
    blockNumber,
    wallets,
    next,
    unsupported: [...unsupported, ...firstEmpty.occupied],
  };
}

async function findEmptySlot(
  client: PublicClient,
  slots: readonly AgentWallet[],
  probes: readonly { success: boolean; returnData: Hex }[],
  blockNumber: bigint,
) {
  const occupied: SafeInspection[] = [];
  for (const slot of slots) {
    const { success, returnData } = probes[slot.index];
    if (!success || returnData !== "0x") continue;
    // An empty call result can also come from a contract with an empty fallback.
    const code = await client.getCode({ address: slot.address, blockNumber });
    if (!code || code === "0x") return { next: slot, occupied };
    occupied.push({
      address: slot.address,
      status: "unsupported",
      reason: "Unsupported Safe proxy",
    });
  }
  return { next: undefined, occupied };
}

export function isDeterministicAgentWallet(account: Address, main: Address) {
  if (!validOwner(main)) return false;
  for (let index = 0; index < agentWalletLimit; index++) {
    if (isAddressEqual(account, predictAgentWallet(main, index))) return true;
  }
  return false;
}

export function safeAgentSigner(owners: readonly Address[], main: Address) {
  if (!owners.some((owner) => isAddressEqual(owner, main)))
    throw new UnsupportedSafeError(
      "The connected wallet is not an authorized Safe owner",
    );
  return owners.find((owner) => !isAddressEqual(owner, main)) ?? null;
}

export async function readSafeAgentSigner(
  client: PublicClient,
  owners: readonly Address[],
  main: Address,
  blockNumber: bigint,
) {
  const signer = safeAgentSigner(owners, main);
  if (signer) {
    const code = await client.getCode({ address: signer, blockNumber });
    if (code && code !== "0x")
      throw new UnsupportedSafeError(
        "The agent owner of this Safe has contract code",
      );
  }
  return signer;
}

export function safeOwnerChange(
  account: Address,
  main: Address,
  owners: readonly Address[],
  next: Address | null,
) {
  const current = safeAgentSigner(owners, main);
  if (
    next &&
    (!validOwner(next) ||
      isAddressEqual(next, account) ||
      owners.some((owner) => isAddressEqual(owner, next)))
  )
    throw new Error("Invalid new agent signer");
  const call = (data: Hex) => ({ to: account, value: 0n, data });
  const swap = (previous: Address, oldOwner: Address, newOwner: Address) =>
    call(
      encodeFunctionData({
        abi: safeAbi,
        functionName: "swapOwner",
        args: [previous, oldOwner, newOwner],
      }),
    );

  if (current) {
    const previous = owners[owners.indexOf(current) - 1] ?? sentinel;
    return [
      next
        ? swap(previous, current, next)
        : call(
            encodeFunctionData({
              abi: safeAbi,
              functionName: "removeOwner",
              args: [previous, current, 1n],
            }),
          ),
    ];
  }
  if (!next) throw new Error("No agent signer is connected");
  // A successful add prepends the agent. Assert the main owner is still first
  // so that two pending connects cannot both add an agent. Both swaps and the
  // add run atomically and only call this Safe's native owner methods.
  return [
    swap(sentinel, main, next),
    swap(sentinel, next, main),
    call(
      encodeFunctionData({
        abi: safeAbi,
        functionName: "addOwnerWithThreshold",
        args: [next, 1n],
      }),
    ),
  ];
}

export type SafeCall = { to: Address; value: bigint; data: Hex };

function safeBatch(calls: readonly SafeCall[]) {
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
) {
  const { to, value, data, operation } = safeBatch(calls);
  // A prevalidated signature is accepted when the Safe sees that owner as msg.sender.
  const signature = concatHex([padHex(owner, { size: 32 }), zeroHash, "0x01"]);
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
    events[0].eventName !== "ExecutionSuccess"
  )
    throw new Error("Safe transaction execution failed");
}

export function safeUserOperationData(calls: readonly SafeCall[]) {
  const { to, value, data, operation } = safeBatch(calls);
  return encodeFunctionData({
    abi: safe4337ModuleAbi,
    functionName: "executeUserOpWithErrorString",
    args: [to, value, data, operation],
  });
}

export function safeEntryPointDeposit(
  client: PublicClient,
  address: Address,
  blockNumber?: bigint,
) {
  return client.readContract({
    address: entryPoint07Address,
    abi: entryPoint07Abi,
    functionName: "balanceOf",
    args: [address],
    blockNumber,
  });
}

function safeWalletFundingCalls(address: Address) {
  return [
    {
      address: multicall,
      abi: multicall3Abi,
      functionName: "getEthBalance",
      args: [address],
    },
    {
      address: entryPoint07Address,
      abi: entryPoint07Abi,
      functionName: "balanceOf",
      args: [address],
    },
  ] as const;
}

export async function safeWalletFunds(
  client: PublicClient,
  address: Address,
  blockNumber?: bigint,
) {
  const [balance, deposit] = await client.multicall({
    contracts: safeWalletFundingCalls(address),
    allowFailure: false,
    multicallAddress: multicall,
    blockNumber,
  });
  return { balance, deposit };
}

export function safeWithdrawDeposit(recipient: Address, amount: bigint) {
  return {
    to: entryPoint07Address,
    value: 0n,
    data: encodeFunctionData({
      abi: entryPoint07Abi,
      functionName: "withdrawTo",
      args: [recipient, amount],
    }),
  };
}

export function safeUserOperationNonce(
  client: PublicClient,
  address: Address,
  blockNumber?: bigint,
) {
  return client.readContract({
    address: entryPoint07Address,
    abi: entryPoint07Abi,
    functionName: "getNonce",
    args: [address, 0n],
    blockNumber,
  });
}

export async function safeWalletState(
  client: PublicClient,
  address: Address,
  blockNumber: bigint,
) {
  const [balance, deposit, nonce] = await client.multicall({
    contracts: [
      ...safeWalletFundingCalls(address),
      {
        address: entryPoint07Address,
        abi: entryPoint07Abi,
        functionName: "getNonce",
        args: [address, 0n],
      },
    ],
    allowFailure: false,
    multicallAddress: multicall,
    blockNumber,
  });
  return { balance, deposit, nonce };
}

// A dummy ECDSA signature with nonzero bytes keeps calldata gas estimates conservative.
export const safeUserOperationStubSignature = concatHex([
  "0x000000000000ffffffffffff",
  "0x42a40e3103ceb428384f66c48ea4e575c9cbeb4931772f449242db8bc4844b25267930d06479ed0938e3e53f02876a67e0ca447b7d75d55d1abd3c1beea2bcbd1c",
]);

type SafeUserOperationGas = Pick<
  UserOperation<"0.7">,
  | "callGasLimit"
  | "verificationGasLimit"
  | "preVerificationGas"
  | "maxFeePerGas"
  | "maxPriorityFeePerGas"
>;

export function createSafeUserOperation(
  sender: Address,
  nonce: bigint,
  callData: Hex,
  gas: SafeUserOperationGas,
): UserOperation<"0.7"> {
  const {
    callGasLimit,
    verificationGasLimit,
    preVerificationGas,
    maxFeePerGas,
    maxPriorityFeePerGas,
  } = gas;
  return {
    sender,
    nonce,
    callData,
    signature: "0x",
    callGasLimit,
    verificationGasLimit,
    preVerificationGas,
    maxFeePerGas,
    maxPriorityFeePerGas,
  };
}

export async function signSafeUserOperation(
  client: PublicClient,
  signer: PrivateKeyAccount,
  operation: UserOperation<"0.7">,
  validUntil: number,
) {
  if (
    !Number.isSafeInteger(validUntil) ||
    validUntil <= 0 ||
    validUntil >= 2 ** 48 ||
    operation.factory ||
    operation.paymaster
  )
    throw new Error("Invalid deployed Safe UserOperation");
  const validity = concatHex([
    "0x000000000000",
    toHex(validUntil, { size: 6 }),
  ]);
  const hash = await client.readContract({
    address: safeDeployment.module,
    abi: safe4337ModuleAbi,
    functionName: "getOperationHash",
    args: [toPackedUserOperation({ ...operation, signature: validity })],
  });
  return concatHex([validity, await signer.sign({ hash })]);
}

const positionNamespace = "yld.cx/multiply/safe/v1";

function positionCreationArgs(
  owner: Address,
  chainId: number,
  marketKey: string,
) {
  if (!validOwner(owner) || !networks.some(({ chain }) => chain.id === chainId))
    throw new Error("Invalid Position Account owner or network");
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
  const nonce = BigInt(
    keccak256(
      encodeAbiParameters(
        [
          { type: "string" },
          { type: "uint256" },
          { type: "string" },
          { type: "address" },
        ],
        [positionNamespace, BigInt(chainId), marketKey, owner],
      ),
    ),
  );
  return [safeDeployment.singleton, initializer, nonce] as const;
}

export function positionSafeAddress(
  owner: Address,
  chainId: number,
  marketKey: string,
) {
  const [, initializer, nonce] = positionCreationArgs(
    owner,
    chainId,
    marketKey,
  );
  return getCreate2Address({
    from: safeDeployment.factory,
    salt: keccak256(
      encodePacked(["bytes32", "uint256"], [keccak256(initializer), nonce]),
    ),
    bytecodeHash: proxyInitCodeHash,
  });
}

export function positionSafeDeployment(
  owner: Address,
  chainId: number,
  marketKey: string,
): SafeCall {
  return {
    to: safeDeployment.factory,
    value: 0n,
    data: encodeFunctionData({
      abi: safeFactoryAbi,
      functionName: "createProxyWithNonce",
      args: positionCreationArgs(owner, chainId, marketKey),
    }),
  };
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
