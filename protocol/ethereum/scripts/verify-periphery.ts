import { verifyContract } from "@nomicfoundation/hardhat-verify/verify";
import hre from "hardhat";
import { keccak256 } from "viem";
import { NETWORKS } from "./deployment.js";
import { peripheryPlan } from "./periphery-deployment.js";

const name = process.env.YLD_PERIPHERY;
if (name !== "YieldResolver" && name !== "YieldMultiply") throw new Error("Set YLD_PERIPHERY");
const target = hre.globalOptions.network;
if (!target || !Object.hasOwn(NETWORKS, target)) throw new Error("Select a supported network");
const { chainId } = NETWORKS[target as keyof typeof NETWORKS];
const { viem } = await hre.network.create();
const client = await viem.getPublicClient();
if (await client.getChainId() !== chainId) throw new Error("RPC chain mismatch");
const { address, dependencies } = await peripheryPlan(name, chainId);
const runtime = await client.getCode({ address });
if (!runtime || keccak256(runtime) !== dependencies.runtimeCodeHash) throw new Error("Runtime differs from deployment pin");
await verifyContract({
  address, contract: `contracts/periphery/${name}.sol:${name}`, constructorArgs: [], provider: "etherscan",
}, hre);
