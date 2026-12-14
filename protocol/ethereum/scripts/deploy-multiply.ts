import { writeFile } from "node:fs/promises";
import { network } from "hardhat";
import { verifySafeDeployment } from "@yld-cx/sdk/safe";
import { keccak256, type Address, type Hex } from "viem";
import { readManifest } from "./deployment.js";
import resolver from "../deployments/resolver.json" with { type: "json" };
import manifest from "../deployments/multiply.json" with { type: "json" };
import { multiplyConstructorArgs } from "./multiply-deployment.js";

// Production deployment is deferred until this consumer is migrated to v0.5.
const core = await readManifest();
if (core.version === "0.5") throw new Error("Periphery deployment is deferred for Yield Orders v0.5");
if (!core.address || !core.runtimeCodeHash) throw new Error("v0.5 Core deployment is unavailable");

const { viem, networkName } = await network.create();
const client = await viem.getPublicClient();
const chainId = await client.getChainId();
if (core.networks[networkName as keyof typeof core.networks] !== chainId)
  throw new Error("Select the matching production network");
const id = String(chainId) as keyof typeof manifest.chains;
const config = manifest.chains[id] as {
  usdToken: string;
  usdSymbol: string;
  multiply: Address | null;
  codeHash: Hex | null;
};
if (!config || config.multiply) throw new Error("Multiply deployment already recorded or unsupported network");
const constructorArgs = multiplyConstructorArgs(core.address, resolver.chains[id].morpho, config.usdToken);
const [yld, morpho, usdToken] = constructorArgs;
const [yldCode, morphoCode, usdTokenCode] = await Promise.all([
  client.getCode({ address: yld }),
  client.getCode({ address: morpho }),
  client.getCode({ address: usdToken }),
  verifySafeDeployment(client as unknown as Parameters<typeof verifySafeDeployment>[0], chainId, "position"),
]);
if (!yldCode || keccak256(yldCode) !== core.runtimeCodeHash) throw new Error("Canonical Yield Orders runtime mismatch");
if (!morphoCode || !usdTokenCode) throw new Error("Morpho or the configured USD token is unavailable");

const deployment = await viem.deployContract("YieldMultiply", [...constructorArgs]);
const code = await client.getCode({ address: deployment.address });
if (!code) throw new Error("Missing deployment runtime");
config.multiply = deployment.address;
config.codeHash = keccak256(code);
await writeFile(new URL("../deployments/multiply.json", import.meta.url), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify({ chainId, ...config }));
