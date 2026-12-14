import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  multicall3Abi,
  padHex,
  parseAbi,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type MulticallReturnType,
  type PrivateKeyAccount,
  type PublicClient,
} from "viem";
import {
  entryPoint07Abi,
  entryPoint07Address,
  prepareUserOperation,
  toSmartAccount,
  toPackedUserOperation,
  type BundlerClient,
  type UserOperation,
} from "viem/account-abstraction";
import { DATA_SUFFIX } from "../ethereum/networks.ts";
import {
  UnsupportedSafeError,
  deploySafe,
  masterCopyCall,
  multicall,
  predictSafe,
  proxyCodeHash,
  safeAbi,
  safeBatch,
  safeConfigurationCalls,
  safeDeployment,
  sentinel,
  singletonSlot,
  singletonWord,
  validOwner,
  verifySafeDependencies,
  type SafeCall,
} from "./core.ts";

const namespace = "yld.cx/agents/safe/v1";
export const agentWalletLimit = 32;

export const safe4337ModuleAbi = parseAbi([
  "function SUPPORTED_ENTRYPOINT() view returns (address)",
  "function executeUserOpWithErrorString(address to, uint256 value, bytes data, uint8 operation)",
  "function getOperationHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp) view returns (bytes32)",
]);
const moduleSetupAbi = parseAbi(["function enableModules(address[] modules)"]);
const agentDependencies = [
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
    "EntryPoint v0.7",
    safeDeployment.entryPoint,
    "0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58",
  ],
] as const;

export function verifyAgentSafeDeployment(
  client: PublicClient,
  expectedChainId: number,
) {
  return verifySafeDependencies(
    client,
    expectedChainId,
    "The RPC is on the wrong network for this Agent Wallet",
    { additionalDependencies: agentDependencies },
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
  return predictSafe(creationArgs(main, index));
}

export function deployAgentWallet(main: Address, index: number) {
  return deploySafe(creationArgs(main, index));
}

type SafeInspection =
  | { address: Address; status: "verified"; owners: readonly Address[] }
  | { address: Address; status: "undeployed" | "unsupported"; reason: string };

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
  const blockNumber = await verifyAgentSafeDeployment(client, expectedChainId);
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
  const blockNumber = await verifyAgentSafeDeployment(client, chainId);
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

const multicallValueAbi = parseAbi([
  "function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
]);

export function safeNativeDeposit(
  chainId: number,
  recipient: Address,
  amount: bigint,
): SafeCall {
  if (!DATA_SUFFIX[chainId])
    return { to: recipient, value: amount, data: "0x" };
  // Sending the suffix directly to a Safe would invoke its nonpayable fallback.
  return {
    to: multicall,
    value: amount,
    data: encodeFunctionData({
      abi: multicallValueAbi,
      functionName: "aggregate3Value",
      args: [
        [
          {
            target: recipient,
            allowFailure: false,
            value: amount,
            callData: "0x",
          },
        ],
      ],
    }),
  };
}

/** Prepare the exact Safe calldata before simulation, gas estimation and signing. */
export async function prepareSafeUserOperationData(
  client: PublicClient,
  bundler: BundlerClient,
  chainId: number,
  sender: Address,
  callData: Hex,
): Promise<Hex> {
  const cannotSign = async (): Promise<never> => {
    throw new Error("Safe signing requires an explicit validity window");
  };
  const account = await toSmartAccount({
    client,
    entryPoint: {
      address: entryPoint07Address,
      abi: entryPoint07Abi,
      version: "0.7",
    },
    getAddress: async () => sender,
    getFactoryArgs: async () => ({
      factory: undefined,
      factoryData: undefined,
    }),
    encodeCalls: async (calls) =>
      safeUserOperationData(
        calls.map(({ to, data, value }) => ({
          to,
          data: data ?? "0x",
          value: value ?? 0n,
        })),
      ),
    getStubSignature: async () => safeUserOperationStubSignature,
    signMessage: cannotSign,
    signTypedData: cannotSign,
    signUserOperation: cannotSign,
  });
  const result = await prepareUserOperation(bundler, {
    account,
    callData,
    dataSuffix: DATA_SUFFIX[chainId],
    parameters: [],
  });
  return result.callData;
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
