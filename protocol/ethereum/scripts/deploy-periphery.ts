import { execFileSync } from "node:child_process";
import { mkdir, rename, rmdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { coreDeploymentBlocks, DATA_SUFFIX } from "@yld-cx/sdk/ethereum";
import { network } from "hardhat";
import type { PublicClient } from "viem";
import { CREATE_X_ABI, CREATE_X_ADDRESS } from "./deployment.js";
import {
  assertPeripherySender,
  checkPeripheryDependencies,
  ensurePeripheryDeployment,
  peripheryBuild,
  peripheryManifestUrl,
  peripheryPlan,
  peripheryRuntimeHash,
  verifyPeripheryRuntime,
} from "./periphery-deployment.js";

const name = process.env.YLD_PERIPHERY;
if (name !== "YieldResolver" && name !== "YieldMultiply") throw new Error("Set YLD_PERIPHERY");
const checkOnly = process.env.YLD_CHECK_ONLY === "true";
const generatePins = process.env.YLD_GENERATE_PINS === "true";
if (generatePins && !checkOnly) throw new Error("Pin generation requires YLD_CHECK_ONLY=true");
const { viem, networkName, networkConfig } = await network.create();
if (networkConfig.type !== "http" || networkConfig.chainId == null)
  throw new Error("Select a configured production network");
const { chainId } = networkConfig;
const client = await viem.getPublicClient() as unknown as PublicClient;
const plan = await (generatePins ? peripheryBuild : peripheryPlan)(name, chainId);
await checkPeripheryDependencies(client, plan);

if (generatePins) {
  console.log(JSON.stringify({
    address: plan.address,
    creationCodeHash: plan.creationCodeHash,
    initCodeHash: plan.initCodeHash,
    runtimeCodeHash: await peripheryRuntimeHash(client, plan),
  }, null, 2));
} else if (checkOnly) {
  if (await verifyPeripheryRuntime(client, plan)) {
    console.log(`${networkName}: ${name} runtime verified at ${plan.address}`);
  } else {
    if (plan.dependencies.deploymentBlock != null) throw new Error(`Recorded ${name} deployment is missing`);
    if (await peripheryRuntimeHash(client, plan) !== plan.dependencies.runtimeCodeHash)
      throw new Error(`${name} constructor runtime differs from its pin`);
    console.log(`${networkName}: ${name} constructor runtime verified; ${plan.address} is vacant`);
  }
} else {
  const { block, hash } = await ensurePeripheryDeployment(client, plan, async () => {
    const [wallet] = await viem.getWalletClients();
    assertPeripherySender(plan, wallet?.account.address);
    return wallet.writeContract({
      address: CREATE_X_ADDRESS,
      abi: CREATE_X_ABI,
      functionName: "deployCreate3",
      args: [plan.manifest.rawSalt, plan.initCode],
      dataSuffix: DATA_SUFFIX[chainId],
    });
  }, { fromBlock: (coreDeploymentBlocks as Readonly<Partial<Record<number, bigint>>>)[chainId] });
  console.log(`${networkName}: ${name} runtime verified at ${plan.address} in block ${block}${hash ? ` (${hash})` : ""}`);

  const destination = peripheryManifestUrl(name);
  const lock = new URL(`${destination.href}.lock`);
  await mkdir(lock);
  try {
    const { manifest, dependencies } = await peripheryPlan(name, chainId);
    if (dependencies.deploymentBlock !== block) {
      dependencies.deploymentBlock = block;
      const temporary = new URL(`${destination.href}.${process.pid}.tmp`);
      await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`);
      await rename(temporary, destination);
    }
    const label = name === "YieldResolver" ? "resolver" : "multiply";
    const sync = fileURLToPath(new URL("../../../product/scripts/sync-abi.ts", import.meta.url));
    execFileSync(process.execPath, [sync, `--periphery=${label}`], { stdio: "inherit" });
  } finally {
    await rmdir(lock);
  }
}
