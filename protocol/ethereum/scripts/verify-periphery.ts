import { verifyContract } from "@nomicfoundation/hardhat-verify/verify";
import hre from "hardhat";
import type { PublicClient } from "viem";
import { checkPeripheryDependencies, peripheryPlan, verifyPeripheryRuntime } from "./periphery-deployment.js";

const name = process.env.YLD_PERIPHERY;
if (name !== "YieldResolver" && name !== "YieldMultiply") throw new Error("Set YLD_PERIPHERY");
const { viem, networkConfig } = await hre.network.create();
if (networkConfig.type !== "http" || networkConfig.chainId == null) throw new Error("Select a configured production network");
const client = await viem.getPublicClient() as unknown as PublicClient;
const plan = await peripheryPlan(name, networkConfig.chainId);
await checkPeripheryDependencies(client, plan);
if (!await verifyPeripheryRuntime(client, plan)) throw new Error(`Missing runtime at ${plan.address}`);
await verifyContract({
  address: plan.address,
  contract: `contracts/periphery/${name}.sol:${name}`,
  constructorArgs: [...plan.constructorArgs],
  provider: "etherscan",
}, hre);
