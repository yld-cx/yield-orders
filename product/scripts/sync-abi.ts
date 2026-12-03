import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const source = JSON.parse(
  await readFile(
    require.resolve("@yld-cx/ethereum-protocol/abi/YieldOrders.json"),
    "utf8",
  ),
) as unknown;
const contents = `// Generated from @yld-cx/ethereum-protocol by scripts/sync-abi.ts. Do not edit.\nexport const protocolAbi = ${JSON.stringify(source)} as const;\n`;
const target = new URL(
  "../packages/sdk/src/ethereum/abi.generated.ts",
  import.meta.url,
);
if (process.argv.includes("--check")) {
  // Formatting is intentionally irrelevant to ABI equivalence.
  const { protocolAbi } =
    await import("../packages/sdk/src/ethereum/abi.generated.js");
  if (JSON.stringify(protocolAbi) !== JSON.stringify(source))
    throw new Error(
      "Generated ABI differs from protocol package. Run npm run sync:abi.",
    );
} else {
  await writeFile(target, contents);
}

const multiplySource = JSON.parse(
  await readFile(
    new URL("../../protocol/ethereum/abi/YieldMultiply.json", import.meta.url),
    "utf8",
  ),
) as unknown;
const multiplyManifest = JSON.parse(
  await readFile(
    new URL(
      "../../protocol/ethereum/deployments/multiply.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as unknown;
const resolverManifest = JSON.parse(
  await readFile(
    new URL(
      "../../protocol/ethereum/deployments/resolver.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { chains: Record<string, { morpho: string }> };
const multiplyMorpho = Object.fromEntries(
  Object.entries(resolverManifest.chains).map(([id, { morpho }]) => [
    id,
    morpho,
  ]),
);
const multiplyTarget = new URL(
  "../packages/sdk/src/ethereum/multiply.generated.ts",
  import.meta.url,
);
if (process.argv.includes("--check")) {
  const { multiplyAbi, multiplyDeployments, morphoDeployments } =
    await import("../packages/sdk/src/ethereum/multiply.generated.js");
  if (
    JSON.stringify(multiplyAbi) !== JSON.stringify(multiplySource) ||
    JSON.stringify(multiplyDeployments) !== JSON.stringify(multiplyManifest) ||
    JSON.stringify(morphoDeployments) !== JSON.stringify(multiplyMorpho)
  )
    throw new Error(
      "Generated Multiply data differs from protocol. Run npm run sync:abi.",
    );
} else {
  await writeFile(
    multiplyTarget,
    `// Generated from the Ethereum Multiply ABI and deployment manifest by scripts/sync-abi.ts.\nexport const multiplyAbi = ${JSON.stringify(multiplySource)} as const;\nexport const multiplyDeployments = ${JSON.stringify(multiplyManifest)} as const;\nexport const morphoDeployments = ${JSON.stringify(multiplyMorpho)} as const;\n`,
  );
}
