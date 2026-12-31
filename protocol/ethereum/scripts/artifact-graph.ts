import { readFile } from "node:fs/promises";
import type { Abi, Hex } from "viem";

export type Product = "YieldOrders" | "YieldLens" | "YieldFlash";
export type Primitive = "YieldEngine" | "ProductSum" | "YieldMath";
export type ComponentName = Product | Primitive;
export type Positions = { start: number; length: number }[];
export type References = Record<string, Record<string, Positions>>;
export type Artifact = {
  inputSourceName: string;
  contractName: string;
  abi: Abi;
  bytecode: Hex;
  deployedBytecode: Hex;
  linkReferences: References;
  deployedLinkReferences: References;
  immutableReferences: Record<string, Positions>;
};
export type ArtifactGraphEntry = {
  name: ComponentName;
  source: string;
  artifact: Artifact;
  links: Primitive[];
  library: boolean;
};

export const products: Product[] = ["YieldOrders", "YieldLens", "YieldFlash"];
const libraries: Primitive[] = ["YieldEngine", "ProductSum", "YieldMath"];

function isPrimitive(name: string): name is Primitive {
  return libraries.some((library) => library === name);
}

export function sourcePath(name: ComponentName): string {
  if (name === "YieldOrders") return "contracts/YieldOrders.sol";
  if (products.some((product) => product === name)) return `contracts/periphery/${name}.sol`;
  if (isPrimitive(name)) return `contracts/libraries/${name}.sol`;
  throw new Error(`Unexpected deployment component ${name}`);
}

function linkedNames(artifact: Artifact, owner: ComponentName): Primitive[] {
  const links = new Map<Primitive, string>();
  for (const refs of [artifact.linkReferences, artifact.deployedLinkReferences]) {
    for (const [source, definitions] of Object.entries(refs)) {
      for (const name of Object.keys(definitions)) {
        if (!isPrimitive(name) || source !== `project/${sourcePath(name)}`) {
          throw new Error(`Unexpected fully qualified library ${source}:${name} in ${owner}`);
        }
        if (links.has(name) && links.get(name) !== source) throw new Error(`Ambiguous library ${name} in ${owner}`);
        links.set(name, source);
      }
    }
  }
  return [...links.keys()].sort();
}

export async function artifactGraph(): Promise<ArtifactGraphEntry[]> {
  const resolved = new Map<ComponentName, ArtifactGraphEntry>();
  const visiting = new Set<ComponentName>();
  async function visit(name: ComponentName): Promise<void> {
    if (resolved.has(name)) return;
    if (visiting.has(name)) throw new Error(`Cyclic library link at ${name}`);
    visiting.add(name);
    const source = sourcePath(name);
    const artifact: Artifact = JSON.parse(
      await readFile(new URL(`../artifacts/${source}/${name}.json`, import.meta.url), "utf8"),
    );
    if (artifact.inputSourceName !== `project/${source}` || artifact.contractName !== name) {
      throw new Error(`Artifact identity differs for ${name}`);
    }
    const links = linkedNames(artifact, name);
    for (const dependency of links) await visit(dependency);
    resolved.set(name, { name, source, artifact, links, library: isPrimitive(name) });
    visiting.delete(name);
  }
  for (const product of products) await visit(product);
  return [...resolved.values()];
}
