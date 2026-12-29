import hre from "hardhat";
import { verifyContract } from "@nomicfoundation/hardhat-verify/verify";
import { createPublicClient, http } from "viem";
import { BASE_RPC_URL, ETHEREUM_RPC_URL, ROBINHOOD_RPC_URL } from "../hardhat.config.js";
import {
  assertPins,
  buildPlan,
  checkFactory,
  checkSafe,
  component,
  CREATE_X_ADDRESS,
  DeployAction,
  existingDeployment,
  findSalt,
  NETWORKS,
  parseDeployAction,
  pinPlan,
  readManifest,
  saveManifest,
  sendDeployment,
  withManifestLock,
  type Target,
} from "./deployment.ts";

const action = parseDeployAction(process.env.YLD_DEPLOY_ACTION);
const target = (process.env.YLD_DEPLOY_TARGET || (action === DeployAction.Mine ? "YieldOrders" : "all")) as Target;
const offline = action === DeployAction.Plan || action === DeployAction.Mine;

const connection = offline ? undefined : await hre.network.create();
const network = connection?.networkName as keyof typeof NETWORKS | undefined;
if (!offline && (!network || !Object.hasOwn(NETWORKS, network))) throw new Error("Select base, ethereum, or robinhood");

async function run(): Promise<void> {
  const manifest = await readManifest();
  if (action === DeployAction.Mine) {
    if (target === "all") throw new Error("Select a component using YLD_DEPLOY_TARGET");
    const result = findSalt(
      manifest.version,
      target,
      component(manifest, target).addressPrefix,
      BigInt(process.env.YLD_SALT_START ?? "0"),
      BigInt(process.env.YLD_SALT_COUNT ?? "100000"),
    );
    if ("next" in result) console.log(`No match in the requested interval. Resume with YLD_SALT_START=${result.next}`);
    else
      console.log(
        JSON.stringify({ index: result.index.toString(), salt: result.salt, address: result.address }, null, 2),
      );
    return;
  }
  const plan = await buildPlan(
    manifest,
    target,
    action === DeployAction.Plan
      ? { start: BigInt(process.env.YLD_SALT_START ?? "0"), count: BigInt(process.env.YLD_SALT_COUNT ?? "1000000") }
      : undefined,
  );
  if (action === DeployAction.Plan) {
    if (process.env.YLD_REPIN === "true") {
      // Replacement is limited to the same predicted addresses with no broadcast evidence on any target.
      const rpc = { base: BASE_RPC_URL, ethereum: ETHEREUM_RPC_URL, robinhood: ROBINHOOD_RPC_URL };
      const selected = plan.contracts.filter(({ name }) => plan.selected.has(name));
      for (const { name } of selected) {
        if (Object.keys(component(manifest, name).deployments ?? {}).length)
          throw new Error(`${name} has a recorded deployment`);
      }
      for (const chain of Object.keys(NETWORKS) as (keyof typeof NETWORKS)[]) {
        const client = createPublicClient({ transport: http(rpc[chain]) });
        await checkFactory(client, NETWORKS[chain], selected);
        for (const contract of selected) {
          if (await existingDeployment(client, contract, null))
            throw new Error(`${contract.name} is already occupied`);
        }
      }
      for (const { name } of selected) {
        const record = component(manifest, name);
        delete record.initCodeHash;
        delete record.runtimeCodeHash;
        delete record.deployments;
      }
    }
    pinPlan(manifest, plan);
    await saveManifest(manifest);
    const contracts = plan.contracts.map(({ name, pin }) => ({
      name,
      ...pin,
      dependencyOnly: !plan.selected.has(name),
    }));
    console.log(JSON.stringify({ feeTo: manifest.feeTo, target, contracts }, null, 2));
    return;
  }

  if (!connection || !network) throw new Error("Live checks require a configured target network");
  const chainId = NETWORKS[network];
  assertPins(manifest, plan);
  const client = await connection.viem.getPublicClient();
  await checkFactory(client, chainId, plan.contracts);
  if (action === DeployAction.Check || action === DeployAction.Deploy) {
    // Safe availability must not block independent core or read-only periphery deployment.
    if (plan.selected.has("YieldFlash")) {
      await checkSafe(client, manifest);
      console.log(`${network}: CreateX and all six Safe v1.5.0 runtimes verified`);
    } else {
      console.log(`${network}: CreateX verified; Safe validation is not required for this target`);
    }
  }

  // Check all addresses and recorded receipts before sending the first transaction.
  const existing = new Map(
    await Promise.all(
      plan.contracts.map(
        async (contract) =>
          [
            contract.name,
            await existingDeployment(
              client,
              contract,
              component(manifest, contract.name).deployments?.[chainId] ?? null,
            ),
          ] as const,
      ),
    ),
  );
  for (const { name } of plan.contracts) {
    if (!plan.selected.has(name) && !existing.get(name))
      throw new Error(`Deploy and verify ${name} on ${network} first`);
    if (action === DeployAction.Verify && !existing.get(name))
      throw new Error(`Deploy ${name} on ${network} before source verification`);
  }
  const [wallet] = action === DeployAction.Deploy ? await connection.viem.getWalletClients() : [];
  if (action === DeployAction.Deploy && !wallet) throw new Error("Configure the YLD_DEPLOYER signing wallet");
  if (action === DeployAction.Deploy && process.env.YLD_ACCEPT_PUBLIC_CREATE3 !== "true") {
    throw new Error("Explicitly accept the public CREATE3 deployment procedure before broadcasting");
  }

  for (const contract of plan.contracts) {
    if (!plan.selected.has(contract.name)) continue;
    let deployed = existing.get(contract.name);
    if (!deployed && wallet) {
      deployed = await sendDeployment(client, contract, (data) =>
        wallet.sendTransaction({ to: CREATE_X_ADDRESS, data }),
      );
    }
    if (!deployed) {
      console.log(`${network} ${contract.name} ready at ${contract.pin.address}`);
      continue;
    }
    if (action === DeployAction.Deploy) {
      const record = component(manifest, contract.name);
      (record.deployments ??= {})[chainId] = deployed;
      await saveManifest(manifest);
    }
    console.log(
      `${network} ${contract.name} verified onchain at ${contract.pin.address} in block ${deployed.deploymentBlock}`,
    );
    if (action === DeployAction.Verify) {
      await verifyContract(
        {
          address: contract.pin.address,
          contract: contract.source,
          constructorArgs: [...contract.constructorArgs],
          libraries: contract.links,
          provider: "etherscan",
        },
        hre,
      );
      console.log(`${network} ${contract.name} explorer source verified`);
    }
  }
}

if (action === DeployAction.Plan || action === DeployAction.Deploy) await withManifestLock(run);
else await run();
