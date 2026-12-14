import hre from "hardhat";
import { verifyContract } from "@nomicfoundation/hardhat-verify/verify";
import { createPublicClient, defineChain, http, keccak256 } from "viem";
import { YLD_NETWORK } from "../hardhat.config.js";
import { NETWORKS, deploymentPlan, readManifest } from "./deployment.js";

const target = YLD_NETWORK as keyof typeof NETWORKS | undefined;
if (!target || !(target in NETWORKS)) throw new Error("Set YLD_NETWORK to ethereum, base, or robinhood");
const network = NETWORKS[target];
const contracts = await deploymentPlan(await readManifest());
const chain = defineChain({
  id: network.chainId,
  name: target,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [network.rpc] } },
});
const client = createPublicClient({ chain, transport: http(network.rpc) });
if ((await client.getChainId()) !== network.chainId) throw new Error("RPC chain mismatch");
for (const prediction of contracts) {
  const runtime = await client.getCode({ address: prediction.address });
  if (!runtime || keccak256(runtime) !== prediction.runtimeCodeHash)
    throw new Error(`Runtime bytecode does not match pinned ${prediction.source}`);
  await verifyContract(
    {
      address: prediction.address,
      contract: prediction.source,
      constructorArgs: prediction.constructorArgs,
      libraries: prediction.links,
      provider: "etherscan",
    },
    hre,
  );
  console.log(`${target}: verified ${prediction.address}`);
}
