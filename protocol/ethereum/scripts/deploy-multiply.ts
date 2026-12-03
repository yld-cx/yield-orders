import { writeFile } from "node:fs/promises";
import { network } from "hardhat";
import { getAddress, keccak256, type Address, type Hex } from "viem";
import core from "../deployments/config.json" with { type: "json" };
import resolver from "../deployments/resolver.json" with { type: "json" };
import manifest from "../deployments/multiply.json" with { type: "json" };

const multiSend = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2";
const multiSendHash = "0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939";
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
const usdToken = getAddress(config.usdToken);
const morpho = getAddress(resolver.chains[id].morpho.toLowerCase());
const [yldCode, safeCode, morphoCode, usdTokenCode] = await Promise.all(
  ([core.address as Address, multiSend, morpho, usdToken] as const).map((address) => client.getCode({ address })),
);
if (!yldCode || keccak256(yldCode) !== core.runtimeCodeHash || !safeCode || keccak256(safeCode) !== multiSendHash)
  throw new Error("Canonical Yield Orders or MultiSend runtime mismatch");
if (!morphoCode || !usdTokenCode) throw new Error("Morpho or the configured USD token is unavailable");

const deployment = await viem.deployContract("YieldMultiply", [core.address as Address, morpho, usdToken, multiSend]);
const code = await client.getCode({ address: deployment.address });
if (!code) throw new Error("Missing deployment runtime");
config.multiply = deployment.address;
config.codeHash = keccak256(code);
await writeFile(new URL("../deployments/multiply.json", import.meta.url), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify({ chainId, ...config }));
