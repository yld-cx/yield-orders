import { execFileSync } from "node:child_process";
import { mkdir, rename, rmdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  keccak256,
  zeroAddress,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import hre from "hardhat";
import { TEST_FEE_TO, YLD_CHECK_ONLY, YLD_NETWORK } from "../hardhat.config.js";
import {
  CREATE_X_ABI,
  CREATE_X_ADDRESS,
  CREATE_X_RUNTIME_HASH,
  MANIFEST_URL,
  NETWORKS,
  deploymentBlockNumber,
  deploymentPlan,
  findDeploymentBlock,
  readManifest,
} from "./deployment.js";

const manifest = await readManifest();
const contracts = await deploymentPlan(manifest);

function clientFor(name: keyof typeof NETWORKS) {
  const network = NETWORKS[name];
  const chain = defineChain({
    id: network.chainId,
    name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [network.rpc] } },
  });
  return { chain, publicClient: createPublicClient({ chain, transport: http(network.rpc) }) };
}
const clients = {
  ethereum: clientFor("ethereum"),
  base: clientFor("base"),
  robinhood: clientFor("robinhood"),
};

// All three networks must pass preflight before a transaction is sent on any one network.
for (const [name, network] of Object.entries(NETWORKS)) {
  const { publicClient } = clients[name as keyof typeof NETWORKS];
  const actualChainId = await publicClient.getChainId();
  if (actualChainId !== network.chainId) throw new Error(`${name} RPC reports chain ${actualChainId}`);
  const factoryCode = await publicClient.getCode({ address: CREATE_X_ADDRESS });
  if (!factoryCode || keccak256(factoryCode) !== CREATE_X_RUNTIME_HASH)
    throw new Error(`${name} CreateX factory missing or bytecode mismatch`);
  for (const contract of contracts) {
    if (getAddress(`0x${contract.rawSalt.slice(2, 42)}`) === zeroAddress)
      throw new Error("CreateX raw salt cannot use the zero-address prefix");
    const existing = await publicClient.getCode({ address: contract.address });
    if (existing && keccak256(existing) !== contract.runtimeCodeHash)
      throw new Error(`${name} ${contract.name} address occupied by unexpected code`);
    if (!existing && contract.name === "YieldOrders" && manifest.chains[network.chainId].deploymentBlock !== null)
      throw new Error(`${name} recorded YieldOrders deployment is missing`);
    console.log(`${name} ${contract.name} ${contract.address} ${existing ? "already deployed" : "vacant"}`);
  }
}

if (YLD_CHECK_ONLY) process.exit(0);
if (manifest.feeTo?.toLowerCase() === TEST_FEE_TO.toLowerCase())
  throw new Error("Temporary FEE_TO cannot be used for production deployment");
const target = YLD_NETWORK as keyof typeof NETWORKS | undefined;
if (!target || !(target in NETWORKS)) throw new Error("Set YLD_NETWORK to ethereum, base, or robinhood");
const { chain, publicClient } = clients[target];
const chainId = NETWORKS[target].chainId;
const confirmations = 2;
let deploymentBlock = manifest.chains[chainId].deploymentBlock;
async function deployerWallet(name: keyof typeof NETWORKS) {
  const accounts = hre.config.networks[name].accounts;
  const firstAccount = Array.isArray(accounts) ? accounts[0] : undefined;
  if (!firstAccount || !("_type" in firstAccount) || firstAccount._type !== "ResolvedConfigurationVariable")
    throw new Error("YLD_DEPLOYER is required");
  const account = privateKeyToAccount((await firstAccount.getHexString()) as Hex);
  for (const contract of contracts) {
    if (getAddress(`0x${contract.rawSalt.slice(2, 42)}`) === account.address)
      throw new Error("CreateX raw salt prefix equals deployer; guarded-salt prediction would change");
  }
  return createWalletClient({ account, chain, transport: http(NETWORKS[name].rpc) });
}
let wallet: Awaited<ReturnType<typeof deployerWallet>> | undefined;
for (const contract of contracts) {
  const existing = await publicClient.getCode({ address: contract.address });
  if (existing) {
    if (keccak256(existing) !== contract.runtimeCodeHash)
      throw new Error(`Unexpected runtime at ${contract.name} address`);
    if (contract.name === "YieldOrders" && deploymentBlock === null) {
      const confirmedHead = await publicClient.getBlockNumber({ cacheTime: 0 }) - BigInt(confirmations - 1);
      const block = await findDeploymentBlock(async (blockNumber) => {
        const code = await publicClient.getCode({ address: contract.address, blockNumber });
        if (!code) return false;
        if (keccak256(code) !== contract.runtimeCodeHash)
          throw new Error(`Unexpected runtime at ${contract.name} address in block ${blockNumber}`);
        return true;
      }, 0n, confirmedHead, confirmations);
      deploymentBlock = deploymentBlockNumber(block);
    }
    console.log(`Existing correct ${contract.name} at ${contract.address}`);
    continue;
  }
  if (contract.name === "YieldOrders" && deploymentBlock !== null)
    throw new Error(`${target} recorded YieldOrders deployment is missing`);
  wallet ??= await deployerWallet(target);
  const hash = await wallet.writeContract({
    address: CREATE_X_ADDRESS,
    abi: CREATE_X_ABI,
    functionName: "deployCreate2",
    args: [contract.rawSalt, contract.initCode],
    chain,
    account: wallet.account,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations });
  if (receipt.status !== "success") throw new Error(`Deployment reverted: ${hash}`);
  const runtime = await publicClient.getCode({ address: contract.address, blockNumber: receipt.blockNumber });
  if (!runtime || keccak256(runtime) !== contract.runtimeCodeHash)
    throw new Error(`Post-deployment runtime bytecode mismatch for ${contract.name}`);
  if (contract.name === "YieldOrders") deploymentBlock = deploymentBlockNumber(receipt.blockNumber);
  console.log(`${target} deployed ${contract.name} at ${contract.address}; runtime verified; tx ${hash}`);
}

if (deploymentBlock === null) throw new Error("YieldOrders deployment block was not determined");
const lock = new URL(`${MANIFEST_URL.href}.lock`);
await mkdir(lock);
try {
  const current = await readManifest();
  const chainConfig = current.chains[chainId];
  if (current.address !== manifest.address || current.runtimeCodeHash !== manifest.runtimeCodeHash || !chainConfig)
    throw new Error("YieldOrders deployment pins changed during deployment");
  if (chainConfig.deploymentBlock !== deploymentBlock) {
    if (chainConfig.deploymentBlock !== null) throw new Error("Recorded YieldOrders deployment block differs");
    chainConfig.deploymentBlock = deploymentBlock;
    const temporary = new URL(`${MANIFEST_URL.href}.${process.pid}.tmp`);
    await writeFile(temporary, `${JSON.stringify(current, null, 2)}\n`);
    await rename(temporary, MANIFEST_URL);
  }
  const sync = fileURLToPath(new URL("../../../product/scripts/sync-abi.ts", import.meta.url));
  execFileSync(process.execPath, [sync, "--core-deployment"], { stdio: "inherit" });
  console.log(`${target} YieldOrders deployment recorded at block ${deploymentBlock}`);
} finally {
  await rmdir(lock);
}
