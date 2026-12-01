import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { experimental_readRawConfig } from "wrangler";
import { deploy } from "../scripts/deploy.mjs";

const database = {
  name: "yld-memos",
  uuid: "11111111-1111-4111-8111-111111111111",
};
const config = () =>
  experimental_readRawConfig({
    config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
  }).rawConfig;
const list = ["d1", "list", "--json"];
const provision = ["versions", "upload", "--config", "deploy.json"];
const migrate = [
  "d1",
  "migrations",
  "apply",
  "DB",
  "--remote",
  "--config",
  "deploy.json",
];
const publish = ["deploy", "--config", "deploy.json", "--no-x-provision"];

function harness({
  exists = false,
  competingBuild = false,
  failMigration = false,
} = {}) {
  const commands = [];
  let provisioned = exists;
  let savedBinding;
  return {
    commands,
    run(args, capture) {
      commands.push(args);
      if (args[1] === "list") {
        assert.equal(capture, true);
        return JSON.stringify(provisioned ? [database] : []);
      }
      if (args[0] === "versions" && args[1] === "upload") {
        assert.equal(savedBinding.database_id, undefined);
        provisioned = true;
        if (competingBuild)
          throw new Error("A database with that name already exists");
      }
      if (args[1] === "migrations") {
        assert.equal(savedBinding.database_id, database.uuid);
        if (failMigration) throw new Error("Migration failed");
      }
      if (args[0] === "deploy")
        assert.equal(savedBinding.database_id, database.uuid);
    },
    save(value) {
      savedBinding = {
        ...value.d1_databases.find(({ binding }) => binding === "DB"),
      };
      return "deploy.json";
    },
  };
}

test("the first MCP build creates and migrates D1 before publishing the Worker", () => {
  const io = harness();
  deploy(config(), io);
  assert.deepEqual(io.commands, [list, provision, list, migrate, publish]);
});

test("subsequent MCP builds reuse the existing database", () => {
  const io = harness({ exists: true });
  deploy(config(), io);
  assert.deepEqual(io.commands, [list, migrate, publish]);
});

test("MCP deploy recovers when another build creates the database first", () => {
  const io = harness({ competingBuild: true });
  deploy(config(), io);
  assert.deepEqual(io.commands, [list, provision, list, migrate, publish]);
});

test("a failed memo migration stops MCP deployment", () => {
  const io = harness({ failMigration: true });
  assert.throws(() => deploy(config(), io), /Migration failed/);
  assert.deepEqual(io.commands, [list, provision, list, migrate]);
});
