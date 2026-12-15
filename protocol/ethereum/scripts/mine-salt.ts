import { writeFile } from "node:fs/promises";
import { getAddress, getCreate2Address, keccak256, zeroAddress } from "viem";
import { COMPILER_DESCRIPTION, PROTOCOL_VERSION, SALT_NAMESPACE, TEST_FEE_TO, YLD_FEE_TO } from "../hardhat.config.js";
import {
  candidateSalt,
  CREATE_X_ADDRESS,
  creationCode,
  guardSalt,
  deploymentPin,
  predictLibraries,
  NETWORKS,
  MANIFEST_URL,
  predictLens,
  predict,
  readArtifact,
  readManifest,
} from "./deployment.js";

const [artifact, lensArtifact] = await Promise.all([readArtifact(), readArtifact("YieldOrdersLens")]);
const currentManifest = await readManifest();
if (currentManifest.saltNamespace !== SALT_NAMESPACE) throw new Error("Wrong salt namespace");
if (
  currentManifest.rawSalt ||
  currentManifest.guardedSalt ||
  currentManifest.address ||
  currentManifest.creationCodeHash ||
  currentManifest.runtimeCodeHash ||
  currentManifest.lens ||
  currentManifest.libraries
)
  throw new Error("Clear the previous deployment result before mining a new salt");
if (!YLD_FEE_TO && !currentManifest.feeTo)
  throw new Error(`Set final production YLD_FEE_TO before mining a v${PROTOCOL_VERSION} salt`);
const feeTo = getAddress(YLD_FEE_TO ?? currentManifest.feeTo!);
if (currentManifest.feeTo && currentManifest.feeTo.toLowerCase() !== feeTo.toLowerCase())
  throw new Error("YLD_FEE_TO differs from the manifest fee receiver");
if (feeTo === zeroAddress || feeTo.toLowerCase() === TEST_FEE_TO.toLowerCase())
  throw new Error("YLD_FEE_TO must be a nonzero frozen production receiver");
const { links, contracts } = await predictLibraries();
const libraries = Object.fromEntries(contracts.map(({ name, links: _, ...result }) => [name, deploymentPin(result)]));
const creationCodeHash = keccak256(creationCode(artifact, feeTo, links));
let found = false;
for (let nonce = 0n; nonce < 2_000_000n; ++nonce) {
  const rawSalt = candidateSalt(nonce);
  const address = getCreate2Address({
    from: CREATE_X_ADDRESS,
    salt: guardSalt(rawSalt),
    bytecodeHash: creationCodeHash,
  });
  if (!address.toLowerCase().startsWith("0x0000")) continue;
  const result = predict(artifact, feeTo, rawSalt, links);
  const lens = deploymentPin(predictLens(lensArtifact, result.address));
  const manifest = {
    lens,
    libraries,
    version: PROTOCOL_VERSION,
    feeTo,
    saltNamespace: SALT_NAMESPACE,
    rawSalt,
    guardedSalt: result.guardedSalt,
    address: result.address,
    creationCodeHash: result.creationCodeHash,
    runtimeCodeHash: result.runtimeCodeHash,
    compiler: COMPILER_DESCRIPTION,
    chains: Object.fromEntries(Object.values(NETWORKS).map(({ chainId }) => [chainId, { deploymentBlock: null }])),
  };
  await writeFile(MANIFEST_URL, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Mined salt at nonce ${nonce}: ${result.address}`);
  found = true;
  break;
}
if (!found) throw new Error("No 0x0000 salt found within two million candidates");
