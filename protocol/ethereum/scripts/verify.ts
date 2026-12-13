import hre from "hardhat";
import { verifyContract } from "@nomicfoundation/hardhat-verify/verify";
import { createPublicClient, defineChain, http, keccak256 } from "viem";
import { YLD_NETWORK } from "../hardhat.config.js";
import {
  assertLensManifest,
  assertManifest,
  NETWORKS,
  predict,
  predictLens,
  readArtifact,
  readManifest,
} from "./deployment.js";

const target = YLD_NETWORK as keyof typeof NETWORKS | undefined;
if (!target || !(target in NETWORKS)) throw new Error("Set YLD_NETWORK to ethereum, base, or robinhood");
const network = NETWORKS[target];
const [artifact, lensArtifact] = await Promise.all([readArtifact(), readArtifact("YieldOrdersLens")]);
const manifest = await readManifest();
if (!manifest.feeTo || !manifest.rawSalt) throw new Error("production configuration is incomplete");
const core = predict(artifact, manifest.feeTo, manifest.rawSalt);
const lens = predictLens(lensArtifact, core.address);
assertManifest(manifest, core);
assertLensManifest(manifest, lens);
const chain = defineChain({
  id: network.chainId,
  name: target,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [network.rpc] } },
});
const client = createPublicClient({ chain, transport: http(network.rpc) });
if ((await client.getChainId()) !== network.chainId) throw new Error("RPC chain mismatch");
for (const [prediction, contract, immutableAddress] of [
  [core, "contracts/YieldOrders.sol:YieldOrders", manifest.feeTo],
  [lens, "contracts/periphery/YieldOrdersLens.sol:YieldOrdersLens", core.address],
] as const) {
  const runtime = await client.getCode({ address: prediction.address });
  if (!runtime || keccak256(runtime) !== prediction.runtimeCodeHash)
    throw new Error(`Runtime bytecode does not match pinned ${contract}`);
  await verifyContract(
    {
      address: prediction.address,
      contract,
      constructorArgs: [immutableAddress],
      provider: "etherscan",
    },
    hre,
  );
  console.log(`${target}: verified ${prediction.address}`);
}
