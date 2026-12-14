import { readFile } from "node:fs/promises";
import { getCreate2Address, getAddress, isAddressEqual, keccak256, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { CREATE_X_ADDRESS, CREATE_X_RUNTIME_HASH, guardSalt, readManifest } from "./deployment.js";
import { safeDeployment, verifySafeDeployment } from "@yld-cx/sdk/safe";

export type PeripheryName = "YieldResolver" | "YieldMultiply";
type ChainDependencies = {
  morpho: Address;
  router?: Address;
  permit2?: Address;
  usdToken?: Address;
  runtimeCodeHash: Hex;
  deploymentBlock: number | null;
};
type Manifest = {
  address: Address;
  rawSalt: Hex;
  guardedSalt: Hex;
  creationCodeHash: Hex;
  chains: Record<string, ChainDependencies>;
};
export function peripheryManifestUrl(name: PeripheryName) {
  return new URL(`../deployments/${name === "YieldResolver" ? "resolver" : "multiply"}.json`, import.meta.url);
}

export async function peripheryPlan(name: PeripheryName, chainId: number) {
  const manifest = JSON.parse(await readFile(peripheryManifestUrl(name), "utf8")) as Manifest;
  const dependencies = manifest.chains[chainId];
  if (!dependencies) throw new Error(`Unsupported chain ${chainId}`);
  const artifact = JSON.parse(await readFile(
    new URL(`../artifacts/contracts/periphery/${name}.sol/${name}.json`, import.meta.url), "utf8",
  )) as { bytecode: Hex };
  const creationCodeHash = keccak256(artifact.bytecode);
  const guardedSalt = guardSalt(manifest.rawSalt);
  const address = getCreate2Address({ from: CREATE_X_ADDRESS, salt: guardedSalt, bytecodeHash: creationCodeHash });
  if (
    creationCodeHash !== manifest.creationCodeHash ||
    guardedSalt !== manifest.guardedSalt ||
    !isAddressEqual(address, manifest.address) ||
    !dependencies.runtimeCodeHash
  ) throw new Error(`${name} deployment pins differ from the production build`);
  return { manifest, dependencies, initCode: artifact.bytecode, address };
}

export async function checkPeripheryDependencies(
  client: PublicClient,
  name: PeripheryName,
  chainId: number,
  dependencies: ChainDependencies,
) {
  if (await client.getChainId() !== chainId) throw new Error("RPC chain mismatch");
  const core = await readManifest();
  if (!core.address || !core.runtimeCodeHash) throw new Error("Core deployment pins are unavailable");
  for (const [address, hash] of [
    [CREATE_X_ADDRESS, CREATE_X_RUNTIME_HASH],
    [core.address, core.runtimeCodeHash],
  ] as const) {
    const code = await client.getCode({ address });
    if (!code || keccak256(code) !== hash) throw new Error(`Canonical runtime mismatch at ${address}`);
  }
  const targets = name === "YieldResolver"
    ? [dependencies.morpho, dependencies.router, dependencies.permit2]
    : [dependencies.morpho, dependencies.usdToken, safeDeployment.singleton, safeDeployment.multiSend];
  for (const address of targets) {
    if (!address || !await client.getCode({ address: getAddress(address.toLowerCase()) }))
      throw new Error(`Dependency unavailable at ${address}`);
  }
  if (name === "YieldMultiply") await verifySafeDeployment(client as unknown as Parameters<typeof verifySafeDeployment>[0], chainId, "position");
}

export function assertCreateXSalt(rawSalt: Hex, deployer: Address) {
  const prefix = getAddress(`0x${rawSalt.slice(2, 42)}`);
  if (isAddressEqual(prefix, zeroAddress) || isAddressEqual(prefix, deployer))
    throw new Error("CreateX salt prefix changes guarded-salt derivation");
}
