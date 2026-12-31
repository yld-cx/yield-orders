import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { getAddress, getContractAddress, keccak256, parseAbi, parseEther, type Hex } from "viem";
import {
  addressPlan,
  assertPins,
  buildPlan,
  checkFactory,
  component,
  CREATE_X_ADDRESS,
  CREATE_X_INIT_CODE_HASH,
  deriveSalt,
  DeployAction,
  existingDeployment,
  findSalt,
  parseDeployAction,
  pinPlan,
  predictAddress,
  readManifest,
  sendDeployment,
  withManifestLock,
} from "../scripts/deployment.ts";
import { fixture } from "./fixture.js";

it("reuses the deployer-independent vanity salt and resolves independent targets without a signer", async () => {
  const manifest = await readManifest();
  const { address, salt } = manifest.contracts.YieldOrders;
  assert.equal(salt, deriveSalt(manifest.version, "YieldOrders", 473363n));
  assert.ok(salt);
  assert.equal(predictAddress(salt).address, address);
  assert.ok(address?.toLowerCase().startsWith("0x00007"));
  assert.equal(address, "0x00007c2a466B803967dAA3C05E8Ec472075f7A8a");
  assert.deepEqual(findSalt(manifest.version, "YieldOrders", "0x00007", 473362n, 1n), { next: 473363n });
  const result = findSalt(manifest.version, "YieldOrders", "0x00007", 473363n, 1n);
  assert.ok("salt" in result);
  assert.equal(result.salt, salt);
  assert.throws(
    () => predictAddress("0x00000000000000000000000000000000000000000182506df96660a646083a5d"),
    /zero-address/,
  );
  const lens = await addressPlan(manifest, "YieldLens");
  assert.deepEqual(
    lens.map(({ name, dependencyOnly }) => [name, dependencyOnly]),
    [
      ["ProductSum", true],
      ["YieldEngine", true],
      ["YieldOrders", true],
      ["YieldLens", false],
    ],
  );
  assert.deepEqual(
    (await addressPlan(manifest, "YieldOrders")).map(({ name }) => name),
    ["ProductSum", "YieldEngine", "YieldOrders"],
  );
  assertPins(manifest, await buildPlan(manifest));
  await assert.rejects(buildPlan({ ...manifest, feeTo: null }), /feeTo/);
});

it("accepts only the five deployment actions", () => {
  for (const action of Object.values(DeployAction)) assert.equal(parseDeployAction(action), action);
  for (const action of [undefined, "", "pin", "infra", "Deploy"]) {
    assert.throws(() => parseDeployAction(action), /deployment command/);
  }
});

it("plans a missing vanity salt using the shared miner and preserves existing pins", async () => {
  const manifest = await readManifest();
  manifest.feeTo = getAddress("0x0000000000000000000000000000000000000001");
  const original = { ...manifest.contracts.YieldOrders };
  manifest.contracts.YieldOrders = { addressPrefix: original.addressPrefix };
  const before = JSON.stringify(manifest);
  await assert.rejects(buildPlan(manifest, "YieldOrders"), /Plan and pin/);
  await assert.rejects(
    buildPlan(manifest, "YieldOrders", { start: 473362n, count: 1n }),
    /YLD_SALT_START=473363/,
  );
  assert.equal(JSON.stringify(manifest), before);
  const plan = await buildPlan(manifest, "YieldOrders", { start: 473363n, count: 1n });
  assert.equal(JSON.stringify(manifest), before);
  const core = plan.contracts.find(({ name }) => name === "YieldOrders")!;
  assert.equal(core.pin.salt, original.salt);
  assert.equal(core.pin.address, original.address);
  pinPlan(manifest, plan);
  assertPins(manifest, plan);
  // An existing salt must be reused even if the provided search interval would miss it.
  const repeated = await buildPlan(manifest, "YieldOrders", { start: 473362n, count: 1n });
  assertPins(manifest, repeated);
  assert.throws(() => pinPlan(manifest, {
    ...plan,
    contracts: plan.contracts.map((contract) => contract.name === "YieldOrders"
      ? { ...contract, pin: { ...contract.pin, runtimeCodeHash: contract.pin.initCodeHash } }
      : contract),
  }), /runtimeCodeHash/);
});

it("serializes writes to the canonical deployment manifest", async () => {
  await withManifestLock(async () => {
    await assert.rejects(
      withManifestLock(async () => undefined),
      { code: "EEXIST" },
    );
  });
});

it("deploys and recovers the linked CREATE3 suite from different signers", async () => {
  const f = await fixture();
  const client = f.publicClient;
  const localChain = await client.getChainId();
  const factory = CREATE_X_ADDRESS;
  const canonicalInitPath = process.env.YLD_CREATEX_INITCODE_FILE;
  if (canonicalInitPath) {
    const initCode: Hex = JSON.parse(await readFile(canonicalInitPath, "utf8"));
    assert.equal(keccak256(initCode), CREATE_X_INIT_CODE_HASH);
    const origin = getAddress("0xeD456e05CaAb11d66C4c797dD6c1D6f9A7F352b5");
    assert.equal(getContractAddress({ from: origin, nonce: 0n }), factory);
    await f.networkHelpers.setBalance(origin, parseEther("1"));
    await f.networkHelpers.impersonateAccount(origin);
    const wallet = await f.viem.getWalletClient(origin);
    const hash = await wallet.sendTransaction({ data: initCode, gas: 3_000_000n });
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(getAddress(receipt.contractAddress!), factory);
  } else {
    const harness = await f.viem.deployContract("Create3Harness");
    const code = await client.getCode({ address: harness.address });
    assert.ok(code);
    await f.networkHelpers.setCode(factory, code);
  }

  const manifest = await readManifest();
  const feeTo = manifest.feeTo;
  assert.ok(feeTo);
  for (const record of [...Object.values(manifest.libraries), ...Object.values(manifest.contracts)]) {
    delete record.initCodeHash;
    delete record.runtimeCodeHash;
    delete record.deployments;
  }
  const plan = await buildPlan(manifest);
  const names = plan.contracts.map(({ name }) => name);
  assert.deepEqual(names, ["ProductSum", "YieldEngine", "YieldOrders", "YieldLens", "YieldFlash"]);
  const singleLens = await buildPlan(manifest, "YieldLens");
  assert.deepEqual([...singleLens.selected], ["YieldLens"]);
  assert.throws(() => pinPlan(manifest, singleLens), /manifest pin/);
  pinPlan(manifest, plan);
  assertPins(manifest, plan);
  await assert.rejects(checkFactory(client, 8453, plan.contracts), /chain ID/);
  if (canonicalInitPath) await checkFactory(client, localChain, plan.contracts);
  else await assert.rejects(checkFactory(client, localChain, plan.contracts), /runtime/);

  const abi = parseAbi(["function computeCreate3Address(bytes32 salt) view returns (address)"]);
  for (const [i, contract] of plan.contracts.entries()) {
    assert.equal(
      await client.readContract({
        address: factory,
        abi,
        functionName: "computeCreate3Address",
        args: [contract.guardedSalt],
      }),
      contract.pin.address,
    );
    assert.equal(await existingDeployment(client, contract, null, 1), null);
    const signer = i % 2 === 0 ? f.owner : f.stranger;
    const deployed = await sendDeployment(client, contract, (data) => signer.sendTransaction({ to: factory, data }), 1);
    assert.deepEqual(await existingDeployment(client, contract, null, 1), deployed);
    assert.deepEqual(await existingDeployment(client, contract, deployed, 1), deployed);
    await assert.rejects(
      existingDeployment(client, contract, { ...deployed, deploymentBlock: deployed.deploymentBlock + 1 }, 1),
      /receipt block/,
    );
    await assert.rejects(
      existingDeployment(client, { ...contract, calldata: "0x1234" }, null, 1),
      /transaction differs/,
    );
    component(manifest, contract.name).deployments![1] = deployed;
  }

  assertPins(manifest, plan);
  const corePin = manifest.contracts.YieldOrders;
  const core = await f.viem.getContractAt("YieldOrders", corePin.address!);
  assert.equal(await core.read.FEE_TO(), getAddress(feeTo));
  const peripheryAbi = parseAbi(["function CORE() view returns (address)"]);
  for (const name of ["YieldLens", "YieldFlash"] as const) {
    const boundCore = await client.readContract({
      address: manifest.contracts[name].address!,
      abi: peripheryAbi,
      functionName: "CORE",
    });
    assert.equal(boundCore, core.address);
  }

  manifest.feeTo = f.bob.account.address;
  const altered = await buildPlan(manifest);
  const changedCore = altered.contracts.find(({ name }) => name === "YieldOrders")!;
  assert.equal(changedCore.pin.address, core.address);
  assert.throws(() => assertPins(manifest, altered), /initCodeHash/);
  await assert.rejects(existingDeployment(client, changedCore, null, 1), /runtime differs/);

  const undeployed = { ...changedCore, pin: { ...changedCore.pin, address: f.treasury.account.address } };
  await assert.rejects(existingDeployment(client, undeployed, null, 1), /proxy is consumed/);
});
