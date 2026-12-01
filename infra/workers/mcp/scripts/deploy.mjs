import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { experimental_readRawConfig } from "wrangler";

export function deploy(config, { run, save }) {
  const binding = config.d1_databases.find(({ binding }) => binding === "DB");
  const findDatabase = () =>
    JSON.parse(run(["d1", "list", "--json"], true)).find(
      ({ name }) => name === binding.database_name,
    )?.uuid;

  let id = binding.database_id || findDatabase();
  if (!id) {
    const configPath = save(config);
    try {
      // Let Wrangler provision D1 without routing traffic to the new version.
      run(["versions", "upload", "--config", configPath]);
    } catch (error) {
      // Another build may have created the named database after discovery.
      id = findDatabase();
      if (!id) throw error;
    }
    id ||= findDatabase();
  }
  if (!id)
    throw new Error(`Cannot resolve the ${binding.database_name} database`);

  // Pin the same database for migrations and deployment.
  binding.database_id = id;
  const configPath = save(config);
  run([
    "d1",
    "migrations",
    "apply",
    binding.binding,
    "--remote",
    "--config",
    configPath,
  ]);
  run(["deploy", "--config", configPath, "--no-x-provision"]);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const wrangler = fileURLToPath(
    new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
  );
  const config = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
  const temporary = new URL(`../.deploy-${randomUUID()}.json`, import.meta.url);
  const run = (args, capture = false) => {
    const result = spawnSync(process.execPath, [wrangler, ...args], {
      cwd,
      stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit",
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(`Wrangler ${args.join(" ")} failed`);
    return result.stdout;
  };
  try {
    deploy(experimental_readRawConfig({ config }).rawConfig, {
      run,
      save: (value) => {
        writeFileSync(temporary, JSON.stringify(value));
        return fileURLToPath(temporary);
      },
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    rmSync(temporary, { force: true });
  }
}
