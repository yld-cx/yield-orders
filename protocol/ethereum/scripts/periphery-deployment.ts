import { readFile } from "node:fs/promises";
import { proxyCodeHash, safeDeployment, verifySafeDeployment } from "@yld-cx/sdk/safe";
import {
  encodeAbiParameters,
  encodeDeployData,
  getAddress,
  isAddressEqual,
  keccak256,
  zeroAddress,
  type Abi,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
} from "viem";
import {
  CREATE_X_ABI,
  CREATE_X_ADDRESS,
  CREATE_X_RUNTIME_HASH,
  deploymentBlockNumber,
  findDeploymentBlock,
  isDeploymentBlock,
  readManifest,
} from "./deployment.js";

const peripheryLabels = {
  YieldResolver: "resolver",
  YieldMultiply: "multiply",
  YieldRange: "range",
} as const;
export type PeripheryName = keyof typeof peripheryLabels;
export function isPeripheryName(value: string | undefined): value is PeripheryName {
  return value !== undefined && Object.hasOwn(peripheryLabels, value);
}
export function peripheryLabel(name: PeripheryName) {
  return peripheryLabels[name];
}
type ChainDependencies = {
  morpho?: Address;
  router?: Address;
  permit2?: Address;
  usdToken?: Address;
  initCodeHash: Hex;
  runtimeCodeHash: Hex;
  deploymentBlock: number | null;
};
type Manifest = {
  address: Address;
  deployer: Address;
  rawSalt: Hex;
  guardedSalt: Hex;
  creationCodeHash: Hex;
  chains: Record<string, ChainDependencies>;
};

export function peripheryManifestUrl(name: PeripheryName) {
  return new URL(`../deployments/${peripheryLabel(name)}.json`, import.meta.url);
}

function requiredAddress(address: Address | undefined): Address {
  if (!address || isAddressEqual(getAddress(address), zeroAddress)) throw new Error("Missing deployment address");
  return getAddress(address);
}

export async function peripheryBuild(name: PeripheryName, chainId: number) {
  const manifest = JSON.parse(await readFile(peripheryManifestUrl(name), "utf8")) as Manifest;
  const dependencies = manifest.chains[chainId];
  if (!dependencies) throw new Error(`${name} has no deployment configuration for chain ${chainId}`);
  if (dependencies.deploymentBlock !== null && !isDeploymentBlock(dependencies.deploymentBlock))
    throw new Error(`Invalid deployment block configuration for ${name} on chain ${chainId}`);
  const deployer = requiredAddress(manifest.deployer);
  const { rawSalt } = manifest;
  if (!/^0x[0-9a-f]{40}00[0-9a-f]{22}$/i.test(rawSalt) || rawSalt.slice(0, 42).toLowerCase() !== deployer.toLowerCase())
    throw new Error(`${name} raw salt must use the authorized sender and a 0x00 chain flag`);

  // CreateX hashes the ABI-encoded sender and raw salt for this salt layout.
  const guardedSalt = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [deployer, rawSalt]));
  if (guardedSalt !== manifest.guardedSalt) throw new Error(`${name} guarded salt differs from its pin`);

  const core = await readManifest();
  const yld = requiredAddress(core.address ?? undefined);
  if (!core.runtimeCodeHash) throw new Error("Core deployment pins are unavailable");
  const safe = [safeDeployment.multiSend, safeDeployment.singleton, proxyCodeHash] as const;
  const constructorArgs = name === "YieldRange"
    ? [yld, ...safe] as const
    : name === "YieldResolver"
      ? [yld, requiredAddress(dependencies.morpho), requiredAddress(dependencies.router), requiredAddress(dependencies.permit2)] as const
      : [yld, requiredAddress(dependencies.morpho), requiredAddress(dependencies.usdToken), ...safe] as const;
  const artifact = JSON.parse(await readFile(
    new URL(`../artifacts/contracts/periphery/${name}.sol/${name}.json`, import.meta.url), "utf8",
  )) as { abi: Abi; bytecode: Hex };
  const creationCodeHash = keccak256(artifact.bytecode);
  const initCode = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: constructorArgs });
  return {
    name, chainId, manifest, dependencies, deployer, guardedSalt, constructorArgs, initCode, creationCodeHash,
    initCodeHash: keccak256(initCode), address: requiredAddress(manifest.address), coreRuntimeCodeHash: core.runtimeCodeHash,
  };
}

type PeripheryBuild = Awaited<ReturnType<typeof peripheryBuild>>;

export async function peripheryPlan(name: PeripheryName, chainId: number) {
  const build = await peripheryBuild(name, chainId);
  if (build.creationCodeHash !== build.manifest.creationCodeHash)
    throw new Error(`${name} creation bytecode differs from its pin`);
  if (build.initCodeHash !== build.dependencies.initCodeHash)
    throw new Error(`${name} initialization bytecode differs from its pin`);
  if (!/^0x[0-9a-f]{64}$/.test(build.dependencies.runtimeCodeHash))
    throw new Error(`${name} runtime bytecode pin is missing or invalid`);
  return build;
}

export async function checkPeripheryDependencies(client: PublicClient, build: PeripheryBuild) {
  if (await client.getChainId() !== build.chainId) throw new Error("RPC chain mismatch");
  for (const [address, hash] of [
    [CREATE_X_ADDRESS, CREATE_X_RUNTIME_HASH],
    [build.constructorArgs[0], build.coreRuntimeCodeHash],
  ] as const) {
    const code = await client.getCode({ address });
    if (!code || keccak256(code) !== hash) throw new Error(`Canonical runtime mismatch at ${address}`);
  }
  const predicted = await client.readContract({
    address: CREATE_X_ADDRESS,
    abi: CREATE_X_ABI,
    functionName: "computeCreate3Address",
    args: [build.guardedSalt],
  });
  if (!isAddressEqual(predicted, build.address)) throw new Error(`${build.name} CREATE3 address differs from its pin`);

  const targets = build.name === "YieldRange" ? [] : [
    requiredAddress(build.dependencies.morpho),
    ...(build.name === "YieldResolver"
      ? [requiredAddress(build.dependencies.router), requiredAddress(build.dependencies.permit2)]
      : [requiredAddress(build.dependencies.usdToken)]),
  ];
  for (const address of targets) {
    if (!await client.getCode({ address })) throw new Error(`Dependency unavailable at ${address}`);
  }
  if (build.name !== "YieldResolver")
    await verifySafeDeployment(client as unknown as Parameters<typeof verifySafeDeployment>[0], build.chainId, "position");
}

export function assertPeripherySender(plan: PeripheryBuild, sender: Address | undefined) {
  if (!sender || !isAddressEqual(sender, plan.deployer))
    throw new Error(`${plan.name} requires authorized deployment sender ${plan.deployer}`);
}

export async function peripheryRuntimeHash(client: PublicClient, plan: PeripheryBuild) {
  const { data } = await client.call({ data: plan.initCode });
  if (!data || data === "0x") throw new Error(`Constructor returned no runtime for ${plan.name}`);
  return keccak256(data);
}

export async function verifyPeripheryRuntime(client: PublicClient, plan: PeripheryBuild, blockNumber?: bigint) {
  const code = await client.getCode({ address: plan.address, blockNumber });
  if (!code) return false;
  if (keccak256(code) !== plan.dependencies.runtimeCodeHash)
    throw new Error(`Unexpected ${plan.name} runtime at ${plan.address}`);
  return true;
}

export async function ensurePeripheryDeployment(
  client: PublicClient,
  plan: PeripheryBuild,
  send: () => Promise<Hash>,
  { fromBlock = 0n, confirmations = 2 } = {},
) {
  if (await verifyPeripheryRuntime(client, plan)) {
    if (plan.dependencies.deploymentBlock != null) return { block: plan.dependencies.deploymentBlock };
    // Recover the manifest if CreateX succeeded before the receipt could be recorded.
    const confirmedHead = await client.getBlockNumber({ cacheTime: 0 }) - BigInt(confirmations - 1);
    const block = await findDeploymentBlock(
      (height) => verifyPeripheryRuntime(client, plan, height), fromBlock, confirmedHead, confirmations,
    );
    return { block: deploymentBlockNumber(block) };
  }

  if (plan.dependencies.deploymentBlock != null) throw new Error(`Recorded ${plan.name} deployment is missing`);
  if (await peripheryRuntimeHash(client, plan) !== plan.dependencies.runtimeCodeHash)
    throw new Error(`${plan.name} constructor runtime differs from its pin`);
  const hash = await send();
  const receipt = await client.waitForTransactionReceipt({ hash, confirmations });
  if (receipt.status !== "success" || !await verifyPeripheryRuntime(client, plan, receipt.blockNumber))
    throw new Error(`Deployment runtime verification failed for ${hash}`);
  return { block: deploymentBlockNumber(receipt.blockNumber), hash };
}
