import { readFile } from "node:fs/promises";
import { encodeAbiParameters, encodeDeployData, getCreate2Address, keccak256, type Address, type Hex } from "viem";
import {
  BASE_RPC_URL,
  COMPILER_DESCRIPTION,
  ETHEREUM_RPC_URL,
  PROTOCOL_VERSION,
  ROBINHOOD_RPC_URL,
  SALT_NAMESPACE,
} from "../hardhat.config.js";

export const CREATE_X_ADDRESS = "0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed" as const;
export const CREATE_X_RUNTIME_HASH = "0xbd8a7ea8cfca7b4e5f5041d7d4b17bc317c5ce42cfbc42066a00cf26b43eb53f" as const;
export const NETWORKS = {
  ethereum: { chainId: 1, rpc: ETHEREUM_RPC_URL },
  base: { chainId: 8453, rpc: BASE_RPC_URL },
  robinhood: { chainId: 4663, rpc: ROBINHOOD_RPC_URL },
} as const;

type DeploymentPin = {
  rawSalt: Hex;
  guardedSalt: Hex;
  address: Address;
  creationCodeHash: Hex;
  runtimeCodeHash: Hex;
};

export const MANIFEST_URL = new URL("../deployments/config.json", import.meta.url);

export type DeploymentManifest = {
  lens: DeploymentPin | null;
  libraries: Record<LibraryName, DeploymentPin> | null;
  version: typeof PROTOCOL_VERSION;
  feeTo: Address | null;
  saltNamespace: string;
  rawSalt: Hex | null;
  guardedSalt: Hex | null;
  address: Address | null;
  creationCodeHash: Hex | null;
  runtimeCodeHash: Hex | null;
  compiler: string;
  chains: Record<(typeof NETWORKS)[keyof typeof NETWORKS]["chainId"], { deploymentBlock: number | null }>;
};

export const LIBRARIES = ["YieldOrdersAccounts"] as const;
export type LibraryName = (typeof LIBRARIES)[number];
export type ContractName = LibraryName | "YieldOrders" | "YieldOrdersLens";
type Links = Record<string, Address>;
type LinkReferences = Record<string, Record<string, { start: number; length: number }[]>>;

type Artifact = {
  abi: readonly unknown[];
  bytecode: Hex;
  deployedBytecode: Hex;
  immutableReferences: Record<string, { start: number; length: number }[]>;
  linkReferences: LinkReferences;
  deployedLinkReferences: LinkReferences;
};

export async function readArtifact(contract: ContractName = "YieldOrders"): Promise<Artifact> {
  const relative =
    contract === "YieldOrders"
      ? contract
      : contract === "YieldOrdersLens"
        ? `periphery/${contract}`
        : `libraries/${contract}`;
  return JSON.parse(
    await readFile(new URL(`../artifacts/contracts/${relative}.sol/${contract}.json`, import.meta.url), "utf8"),
  ) as Artifact;
}

export async function readManifest(): Promise<DeploymentManifest> {
  return JSON.parse(await readFile(MANIFEST_URL, "utf8")) as DeploymentManifest;
}

export function isDeploymentBlock(block: unknown): block is number {
  return typeof block === "number" && Number.isSafeInteger(block) && block >= 0;
}

export function deploymentBlockNumber(block: bigint): number {
  const height = Number(block);
  if (!isDeploymentBlock(height)) throw new Error(`Invalid deployment block ${block}`);
  return height;
}

export async function findDeploymentBlock(
  hasRuntimeAt: (block: bigint) => Promise<boolean>,
  first: bigint,
  last: bigint,
  confirmations: number,
) {
  if (last < first || !await hasRuntimeAt(last))
    throw new Error(`Wait for the existing runtime to reach ${confirmations} confirmations`);
  while (first < last) {
    const middle = (first + last) / 2n;
    if (await hasRuntimeAt(middle)) last = middle;
    else first = middle + 1n;
  }
  return first;
}

export function guardSalt(rawSalt: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }], [rawSalt]));
}

export function candidateSalt(nonce: bigint): Hex {
  return keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }], [SALT_NAMESPACE, nonce]));
}

export function librarySalt(name: LibraryName | "YieldOrdersLens"): Hex {
  return keccak256(encodeAbiParameters([{ type: "string" }, { type: "string" }], [SALT_NAMESPACE, name]));
}

function linkBytecode(bytecode: Hex, references: LinkReferences, links: Links): Hex {
  let code = bytecode.slice(2);
  for (const libraries of Object.values(references)) {
    for (const [name, positions] of Object.entries(libraries)) {
      const address = links[name];
      if (!address) throw new Error(`Missing library address for ${name}`);
      for (const { start, length } of positions) {
        if (length !== 20) throw new Error("Unexpected link reference length");
        code = code.slice(0, start * 2) + address.slice(2).toLowerCase() + code.slice((start + length) * 2);
      }
    }
  }
  if (!/^(?:[0-9a-f]{2})+$/i.test(code)) throw new Error("Unresolved or invalid bytecode");
  return `0x${code}`;
}

export function creationCode(artifact: Artifact, constructorAddress: Address | undefined, links: Links = {}): Hex {
  return encodeDeployData({
    abi: artifact.abi as any,
    bytecode: linkBytecode(artifact.bytecode, artifact.linkReferences, links),
    args: constructorAddress ? [constructorAddress] : [],
  });
}

export function expectedRuntimeCode(artifact: Artifact, immutableAddress: Address, links: Links = {}): Hex {
  let code = linkBytecode(artifact.deployedBytecode, artifact.deployedLinkReferences, links).slice(2);
  const addressWord = immutableAddress.slice(2).toLowerCase().padStart(64, "0");
  const references = Object.values(artifact.immutableReferences).flat();
  if (references.length === 0) throw new Error("Address immutable references missing from artifact");
  for (const { start, length } of references) {
    if (length !== 32) throw new Error("Unexpected immutable reference length");
    code = code.slice(0, start * 2) + addressWord + code.slice((start + length) * 2);
  }
  return `0x${code}`;
}

export function predict(artifact: Artifact, constructorAddress: Address | undefined, rawSalt: Hex, links: Links = {}) {
  const initCode = creationCode(artifact, constructorAddress, links);
  const guardedSalt = guardSalt(rawSalt);
  const creationCodeHash = keccak256(initCode);
  const address = getCreate2Address({ from: CREATE_X_ADDRESS, salt: guardedSalt, bytecodeHash: creationCodeHash });
  const runtimeCodeHash = keccak256(expectedRuntimeCode(artifact, constructorAddress ?? address, links));
  return { address, rawSalt, guardedSalt, creationCodeHash, runtimeCodeHash, initCode };
}

export function predictLens(artifact: Artifact, core: Address) {
  return predict(artifact, core, librarySalt("YieldOrdersLens"));
}

export async function predictLibraries() {
  const links: Links = {};
  const contracts = [];
  for (const name of LIBRARIES) {
    const prediction = predict(await readArtifact(name), undefined, librarySalt(name), links);
    contracts.push({ name, ...prediction, links: { ...links } });
    links[name] = prediction.address;
  }
  return { links, contracts };
}

export function deploymentPin({ initCode: _, ...pin }: ReturnType<typeof predict>): DeploymentPin {
  return pin;
}

export async function deploymentPlan(manifest: DeploymentManifest) {
  if (!manifest.feeTo || !manifest.rawSalt) throw new Error("Production deployment pins are incomplete");
  const { contracts, links } = await predictLibraries();
  for (const library of contracts) {
    assertPin(`Library ${library.name}`, manifest.libraries?.[library.name], library);
  }
  const core = predict(await readArtifact(), manifest.feeTo, manifest.rawSalt, links);
  const lens = predictLens(await readArtifact("YieldOrdersLens"), core.address);
  assertManifest(manifest, core);
  assertLensManifest(manifest, lens);
  return [
    ...contracts.map(({ name, links, ...prediction }) => ({
      name,
      ...prediction,
      constructorArgs: [],
      links,
      source: `contracts/libraries/${name}.sol:${name}`,
    })),
    {
      name: "YieldOrders",
      ...core,
      constructorArgs: [manifest.feeTo],
      links,
      source: "contracts/YieldOrders.sol:YieldOrders",
    },
    {
      name: "YieldOrdersLens",
      ...lens,
      constructorArgs: [core.address],
      links: {},
      source: "contracts/periphery/YieldOrdersLens.sol:YieldOrdersLens",
    },
  ];
}

function assertPin(name: string, pin: DeploymentPin | null | undefined, prediction: ReturnType<typeof predict>) {
  for (const field of ["rawSalt", "address", "guardedSalt", "creationCodeHash", "runtimeCodeHash"] as const) {
    if (pin?.[field]?.toLowerCase() !== prediction[field].toLowerCase())
      throw new Error(`Pinned ${name} ${field} differs from local production build`);
  }
}

export function assertLensManifest(manifest: DeploymentManifest, prediction: ReturnType<typeof predictLens>): void {
  assertPin("Lens", manifest.lens, prediction);
}

export function assertManifest(manifest: DeploymentManifest, prediction: ReturnType<typeof predict>): void {
  if (!manifest.feeTo || !manifest.rawSalt) throw new Error("production configuration is incomplete");
  if (manifest.version !== PROTOCOL_VERSION) throw new Error("Wrong protocol version");
  if (manifest.saltNamespace !== SALT_NAMESPACE) throw new Error("Wrong salt namespace");
  if (manifest.compiler !== COMPILER_DESCRIPTION) throw new Error("Wrong compiler configuration");
  if (!manifest.chains || Object.keys(manifest.chains).length !== Object.keys(NETWORKS).length)
    throw new Error("Wrong chain entries");
  if (!prediction.address.toLowerCase().startsWith("0x0000"))
    throw new Error("Protocol address must start with 0x0000");
  for (const [name, config] of Object.entries(NETWORKS)) {
    const block = manifest.chains[config.chainId]?.deploymentBlock;
    if (block !== null && !isDeploymentBlock(block))
      throw new Error(`Invalid deployment block configuration for ${name}`);
    const onChainPrediction = getCreate2Address({
      from: CREATE_X_ADDRESS,
      salt: prediction.guardedSalt,
      bytecodeHash: prediction.creationCodeHash,
    });
    if (onChainPrediction.toLowerCase() !== prediction.address.toLowerCase())
      throw new Error(`${name} predicts a different address`);
  }
  for (const field of ["address", "guardedSalt", "creationCodeHash", "runtimeCodeHash"] as const) {
    if (manifest[field]?.toLowerCase() !== prediction[field].toLowerCase())
      throw new Error(`Pinned ${field} differs from local production build`);
  }
}

export const CREATE_X_ABI = [
  {
    type: "function",
    name: "deployCreate2",
    stateMutability: "payable",
    inputs: [
      { type: "bytes32", name: "salt" },
      { type: "bytes", name: "initCode" },
    ],
    outputs: [{ type: "address", name: "newContract" }],
  },
  {
    type: "function",
    name: "deployCreate3",
    stateMutability: "payable",
    inputs: [
      { type: "bytes32", name: "salt" },
      { type: "bytes", name: "initCode" },
    ],
    outputs: [{ type: "address", name: "newContract" }],
  },
  {
    type: "function",
    name: "computeCreate3Address",
    stateMutability: "view",
    inputs: [{ type: "bytes32", name: "salt" }],
    outputs: [{ type: "address", name: "computedAddress" }],
  },
] as const;
