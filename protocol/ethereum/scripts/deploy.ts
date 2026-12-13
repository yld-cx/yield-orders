import { rename, writeFile } from "node:fs/promises";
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
  assertLensManifest,
  assertManifest,
  CREATE_X_ABI,
  CREATE_X_ADDRESS,
  CREATE_X_RUNTIME_HASH,
  NETWORKS,
  predict,
  predictLens,
  readArtifact,
  readManifest,
} from "./deployment.js";

const manifest = await readManifest();
if (!manifest.address || !manifest.lens?.address || !manifest.feeTo || !manifest.rawSalt)
  throw new Error("Core and Lens deployment pins are incomplete");
const [artifact, lensArtifact] = await Promise.all([readArtifact(), readArtifact("YieldOrdersLens")]);
const core = predict(artifact, manifest.feeTo, manifest.rawSalt);
const lens = predictLens(lensArtifact, core.address);
assertManifest(manifest, core);
assertLensManifest(manifest, lens);
const contracts = [
  { name: "YieldOrders", rawSalt: manifest.rawSalt, ...core },
  { name: "YieldOrdersLens", ...lens },
];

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
    console.log(`${name} ${contract.name} ${contract.address} ${existing ? "already deployed" : "vacant"}`);
  }
}

if (YLD_CHECK_ONLY) process.exit(0);
if (manifest.feeTo.toLowerCase() === TEST_FEE_TO.toLowerCase())
  throw new Error("Temporary FEE_TO cannot be used for production deployment");
const target = YLD_NETWORK as keyof typeof NETWORKS | undefined;
if (!target || !(target in NETWORKS)) throw new Error("Set YLD_NETWORK to ethereum, base, or robinhood");
const accounts = hre.config.networks[target].accounts;
const firstAccount = Array.isArray(accounts) ? accounts[0] : undefined;
if (!firstAccount || !("_type" in firstAccount) || firstAccount._type !== "ResolvedConfigurationVariable")
  throw new Error("YLD_DEPLOYER is required");
const key = (await firstAccount.getHexString()) as Hex;
const { chain, publicClient } = clients[target];
const account = privateKeyToAccount(key);
const wallet = createWalletClient({ account, chain, transport: http(NETWORKS[target].rpc) });
for (const contract of contracts) {
  if (getAddress(`0x${contract.rawSalt.slice(2, 42)}`) === account.address)
    throw new Error("CreateX raw salt prefix equals deployer; guarded-salt prediction would change");
}
for (const contract of contracts) {
  const existing = await publicClient.getCode({ address: contract.address });
  if (existing) {
    if (keccak256(existing) !== contract.runtimeCodeHash)
      throw new Error(`Unexpected runtime at ${contract.name} address`);
    console.log(`Existing correct ${contract.name} at ${contract.address}`);
    continue;
  }
  const hash = await wallet.writeContract({
    address: CREATE_X_ADDRESS,
    abi: CREATE_X_ABI,
    functionName: "deployCreate2",
    args: [contract.rawSalt, contract.initCode],
    chain,
    account,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2 });
  if (receipt.status !== "success") throw new Error(`Deployment reverted: ${hash}`);
  const runtime = await publicClient.getCode({ address: contract.address });
  if (!runtime || keccak256(runtime) !== contract.runtimeCodeHash)
    throw new Error(`Post-deployment runtime bytecode mismatch for ${contract.name}`);
  console.log(`${target} deployed ${contract.name} at ${contract.address}; runtime verified; tx ${hash}`);
}

const record = {
  version: manifest.version,
  chainId: NETWORKS[target].chainId,
  feeTo: manifest.feeTo,
  compiler: manifest.compiler,
  contracts: contracts.map(({ name, address, creationCodeHash, runtimeCodeHash }) => ({
    name,
    address,
    creationCodeHash,
    runtimeCodeHash,
  })),
};
const destination = new URL(`../deployments/${target}.v${manifest.version}.json`, import.meta.url);
const temporary = new URL(`${destination.href}.${process.pid}.tmp`);
await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`);
await rename(temporary, destination);
