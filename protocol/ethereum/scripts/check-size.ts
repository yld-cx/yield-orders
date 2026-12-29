import { artifactGraph, type References } from "./artifact-graph.ts";

const runtimeLimit = 24_576;
const initcodeLimit = 49_152;

for (const { name, artifact, links } of await artifactGraph()) {
  const inputs = artifact.abi.find((entry) => entry.type === "constructor")?.inputs ?? [];
  if (inputs.some((input) => input.type !== "address")) throw new Error(`Unexpected ${name} constructor inputs`);
  const constructorBytes = 32 * inputs.length;
  const measure = (bytecode: string, references: References): number => {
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
  console.log(
    `${name} [${links.join(", ")}] runtime ${runtime} / ${runtimeLimit} bytes, initcode ${initcode} / ${initcodeLimit} bytes`,
  );
  if (runtime > runtimeLimit || initcode > initcodeLimit) process.exitCode = 1;
}
