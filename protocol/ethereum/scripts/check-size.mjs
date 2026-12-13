import { readFile } from "node:fs/promises";

const runtimeLimit = 24_576;
const initcodeLimit = 49_152;

for (const [name, path] of [
  ["YieldOrders", "YieldOrders.sol"],
  ["YieldOrdersLens", "periphery/YieldOrdersLens.sol"],
]) {
  const artifact = JSON.parse(await readFile(new URL(`../artifacts/contracts/${path}/${name}.json`, import.meta.url)));
  const measure = (bytecode) => {
    if (typeof bytecode !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(bytecode))
      throw new Error(`${name} production artifact contains invalid bytecode`);
    return (bytecode.length - 2) / 2;
  };
  const runtime = measure(artifact.deployedBytecode);
  // Both constructors have one ABI-encoded address argument.
  const initcode = measure(artifact.bytecode) + 32;
  console.log(`${name} runtime ${runtime} / ${runtimeLimit} bytes, initcode ${initcode} / ${initcodeLimit} bytes`);
  if (runtime > runtimeLimit || initcode > initcodeLimit) process.exitCode = 1;
}
