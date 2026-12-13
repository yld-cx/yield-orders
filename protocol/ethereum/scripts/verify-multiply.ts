import { verifyContract } from "@nomicfoundation/hardhat-verify/verify";
import hre from "hardhat";
import { getAddress, keccak256 } from "viem";
import { readManifest } from "./deployment.js";
import manifest from "../deployments/multiply.json" with { type: "json" };
import resolver from "../deployments/resolver.json" with { type: "json" };
import { multiplyConstructorArgs } from "./multiply-deployment.js";

const core = await readManifest();
if (!core.address || !core.runtimeCodeHash) throw new Error("v0.5 Core deployment is unavailable");

const target = hre.globalOptions.network;
if (!target || !Object.hasOwn(core.networks, target)) throw new Error("Select ethereum, base, or robinhood");
const chainId = core.networks[target as keyof typeof core.networks];
const id = String(chainId) as keyof typeof manifest.chains;
const { multiply, codeHash, usdToken } = manifest.chains[id];
if (!multiply || !codeHash) throw new Error(`${target}: Multiply deployment address or runtime hash is missing`);

const { viem } = await hre.network.create();
const client = await viem.getPublicClient();
if ((await client.getChainId()) !== chainId) throw new Error(`${target}: RPC chain mismatch`);
const address = getAddress(multiply);
const runtime = await client.getCode({ address });
if (!runtime || keccak256(runtime) !== codeHash.toLowerCase()) {
  throw new Error(`${target}: Multiply runtime bytecode does not match the deployment manifest`);
}

await verifyContract(
  {
    address,
    contract: "contracts/periphery/YieldMultiply.sol:YieldMultiply",
    constructorArgs: [...multiplyConstructorArgs(core.address, resolver.chains[id].morpho, usdToken)],
    provider: "etherscan",
  },
  hre,
);
console.log(`${target}: verified Multiply at ${address}`);
