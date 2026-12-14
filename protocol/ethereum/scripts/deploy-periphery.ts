import { rename, writeFile } from "node:fs/promises";
import { coreDeploymentBlocks, DATA_SUFFIX } from "@yld-cx/sdk/ethereum";
import { network } from "hardhat";
import { keccak256, type PublicClient } from "viem";
import { CREATE_X_ABI, CREATE_X_ADDRESS, NETWORKS } from "./deployment.js";
import {
  assertCreateXSalt,
  checkPeripheryDependencies,
  peripheryManifestUrl,
  peripheryPlan,
} from "./periphery-deployment.js";

const name = process.env.YLD_PERIPHERY;
if (name !== "YieldResolver" && name !== "YieldMultiply") throw new Error("Set YLD_PERIPHERY");
const { viem, networkName } = await network.create();
if (!Object.hasOwn(NETWORKS, networkName)) throw new Error("Select a supported production network");
const { chainId } = NETWORKS[networkName as keyof typeof NETWORKS];
const client = await viem.getPublicClient();
const { manifest, dependencies, address, initCode } = await peripheryPlan(name, chainId);
await checkPeripheryDependencies(client as unknown as PublicClient, name, chainId, dependencies);
const checkOnly = process.env.YLD_CHECK_ONLY === "true";
let deploymentBlock = dependencies.deploymentBlock;
const existing = await client.getCode({ address });
if (existing) {
  if (keccak256(existing) !== dependencies.runtimeCodeHash)
    throw new Error("Unexpected runtime at the deterministic address");
  console.log(`${networkName}: ${name} runtime verified at ${address}`);
  if (deploymentBlock == null && !checkOnly) {
    let first: bigint = coreDeploymentBlocks[chainId];
    let last = (await client.getBlockNumber()) - 1n;
    const confirmedCode = await client.getCode({ address, blockNumber: last });
    if (!confirmedCode || keccak256(confirmedCode) !== dependencies.runtimeCodeHash)
      throw new Error("Wait for the existing runtime to reach two confirmations");
    // Recover the manifest if CreateX succeeded before the script could record the receipt.
    while (first < last) {
      const middle = (first + last) / 2n;
      if (await client.getCode({ address, blockNumber: middle })) last = middle;
      else first = middle + 1n;
    }
    deploymentBlock = Number(first);
  }
} else {
  if (checkOnly) {
    console.log(`${networkName}: ${name} dependencies verified; ${address} is vacant`);
    process.exit(0);
  }
  if (chainId !== 8453 && manifest.chains[8453]?.deploymentBlock == null)
    throw new Error("Verify the Base deployment first");
  const [wallet] = await viem.getWalletClients();
  assertCreateXSalt(manifest.rawSalt, wallet.account.address);
  const hash = await wallet.writeContract({
    address: CREATE_X_ADDRESS,
    abi: CREATE_X_ABI,
    functionName: "deployCreate2",
    args: [manifest.rawSalt, initCode],
    dataSuffix: DATA_SUFFIX[chainId],
  });
  const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 2 });
  const runtime = await client.getCode({ address });
  if (receipt.status !== "success" || !runtime || keccak256(runtime) !== dependencies.runtimeCodeHash)
    throw new Error(`Deployment runtime verification failed for ${hash}`);
  deploymentBlock = Number(receipt.blockNumber);
  console.log(`${networkName}: deployed and verified ${name} at ${address} in ${hash}`);
}
if (deploymentBlock !== dependencies.deploymentBlock) {
  const { manifest: current, dependencies: chain } = await peripheryPlan(name, chainId);
  chain.deploymentBlock = deploymentBlock;
  const destination = peripheryManifestUrl(name);
  const temporary = new URL(`${destination.href}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(current, null, 2)}\n`);
  await rename(temporary, destination);
}
