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
  return predictSafe(positionCreationArgs(owner, chainId, marketKey));
}

export function positionSafeDeployment(
  owner: Address,
  chainId: number,
  marketKey: string,
) {
  return deploySafe(positionCreationArgs(owner, chainId, marketKey));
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
