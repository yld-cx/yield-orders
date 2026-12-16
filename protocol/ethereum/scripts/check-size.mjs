import { readFile } from "node:fs/promises";

const runtimeLimit = 24_576;
const initcodeLimit = 49_152;

for (const [name, path, constructorBytes] of [
  ["YieldOrders", "YieldOrders.sol", 32],
  ["YieldRange", "periphery/YieldRange.sol", 128],
  ["YieldOrdersLens", "periphery/YieldOrdersLens.sol", 32],
  ["YieldOrdersAccounts", "libraries/YieldOrdersAccounts.sol", 0],
]) {
  const artifact = JSON.parse(await readFile(new URL(`../artifacts/contracts/${path}/${name}.json`, import.meta.url)));
  const expectedLinks = name === "YieldOrders" ? ["YieldOrdersAccounts"] : [];
  for (const refs of [artifact.linkReferences, artifact.deployedLinkReferences]) {
    const linked = [...new Set(Object.values(refs ?? {}).flatMap(Object.keys))].sort();
    if (JSON.stringify(linked) !== JSON.stringify(expectedLinks)) {
      throw new Error(`${name} has unexpected production library dependencies: ${linked.join(", ")}`);
    }
  }
  const measure = (bytecode, references) => {
    for (const libraries of Object.values(references ?? {})) {
      for (const entries of Object.values(libraries)) {
        for (const { start, length } of entries) {
          const offset = 2 + start * 2;
          bytecode = bytecode.slice(0, offset) + "0".repeat(length * 2) + bytecode.slice(offset + length * 2);
        }
      }
    }
    if (typeof bytecode !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(bytecode))
      throw new Error(`${name} production artifact contains invalid bytecode`);
    return (bytecode.length - 2) / 2;
  };
  const runtime = measure(artifact.deployedBytecode, artifact.deployedLinkReferences);
  const initcode = measure(artifact.bytecode, artifact.linkReferences) + constructorBytes;
  console.log(`${name} runtime ${runtime} / ${runtimeLimit} bytes, initcode ${initcode} / ${initcodeLimit} bytes`);
  if (runtime > runtimeLimit || initcode > initcodeLimit) process.exitCode = 1;
}
