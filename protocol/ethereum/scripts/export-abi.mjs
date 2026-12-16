import { mkdir, readFile, writeFile } from "node:fs/promises";

const protocolArtifact = JSON.parse(
  await readFile(new URL("../artifacts/contracts/YieldOrders.sol/YieldOrders.json", import.meta.url)),
);
await writeFile(
  new URL("../abi/YieldOrders.json", import.meta.url),
  `${JSON.stringify(protocolArtifact.abi, null, 2)}\n`,
);
const lensArtifact = JSON.parse(
  await readFile(new URL("../artifacts/contracts/periphery/YieldOrdersLens.sol/YieldOrdersLens.json", import.meta.url)),
);
await writeFile(
  new URL("../abi/YieldOrdersLens.json", import.meta.url),
  `${JSON.stringify(lensArtifact.abi, null, 2)}\n`,
);
const resolverArtifact = JSON.parse(
  await readFile(new URL("../artifacts/contracts/periphery/YieldResolver.sol/YieldResolver.json", import.meta.url)),
);
await writeFile(
  new URL("../abi/YieldResolver.json", import.meta.url),
  `${JSON.stringify(resolverArtifact.abi, null, 2)}\n`,
);
const multiplyArtifact = JSON.parse(
  await readFile(new URL("../artifacts/contracts/periphery/YieldMultiply.sol/YieldMultiply.json", import.meta.url)),
);
await writeFile(
  new URL("../abi/YieldMultiply.json", import.meta.url),
  `${JSON.stringify(multiplyArtifact.abi, null, 2)}\n`,
);
const rangeArtifact = JSON.parse(
  await readFile(new URL("../artifacts/contracts/periphery/YieldRange.sol/YieldRange.json", import.meta.url)),
);
await writeFile(
  new URL("../abi/YieldRange.json", import.meta.url),
  `${JSON.stringify(rangeArtifact.abi, null, 2)}\n`,
);
await mkdir(new URL("../test/abi/", import.meta.url), { recursive: true });

const mockArtifacts = {
  adversarialToken: "../artifacts/contracts/test/AdversarialToken.sol/AdversarialToken.json",
  mockERC20: "../artifacts/contracts/test/MockERC20.sol/MockERC20.json",
  feeOnTransferToken: "../artifacts/contracts/test/MockERC20.sol/FeeOnTransferToken.json",
  reentrantToken: "../artifacts/contracts/test/MockERC20.sol/ReentrantToken.json",
};
let mocks = "// Generated test fixtures; not part of the public protocol ABI.\n";
for (const [name, path] of Object.entries(mockArtifacts)) {
  const artifact = JSON.parse(await readFile(new URL(path, import.meta.url)));
  mocks += `export const ${name}Abi = ${JSON.stringify(artifact.abi)} as const;\n`;
}
await writeFile(new URL("../test/abi/mocks.ts", import.meta.url), mocks);
