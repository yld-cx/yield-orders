import { mkdir, readFile, writeFile } from "node:fs/promises";
import { products, sourcePath, type Artifact } from "./artifact-graph.ts";

const directory = new URL("../abi/", import.meta.url);
await mkdir(directory, { recursive: true });

for (const name of products) {
  const artifact: Pick<Artifact, "abi"> = JSON.parse(
    await readFile(new URL(`../artifacts/${sourcePath(name)}/${name}.json`, import.meta.url), "utf8"),
  );
  await writeFile(new URL(`${name}.json`, directory), `${JSON.stringify(artifact.abi, null, 2)}\n`);
}
