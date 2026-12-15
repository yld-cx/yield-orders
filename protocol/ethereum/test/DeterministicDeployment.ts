import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256 } from "viem";
import { CREATE_X_ABI, CREATE_X_ADDRESS, deploymentPlan, readManifest } from "../scripts/deployment.js";

describe("deterministic deployment pins", () => {
  it("recreates the pinned library, Core and Lens runtime hashes in dependency order", async () => {
    const { viem } = await network.create();
    const [wallet] = await viem.getWalletClients();
    const publicClient = await viem.getPublicClient();
    const testClient = await viem.getTestClient();
    const harness = await viem.deployContract("Create2FactoryHarness");
    const code = await publicClient.getCode({ address: harness.address });
    assert.ok(code);
    await testClient.setCode({ address: CREATE_X_ADDRESS, bytecode: code });
    const manifest = await readManifest();
    const plan = await deploymentPlan(manifest);
    assert.deepEqual(
      plan.map(({ name }) => name),
      ["YieldOrdersAccounts", "YieldOrders", "YieldOrdersLens"],
    );
    for (const contract of plan) {
      const hash = await wallet.writeContract({
        address: CREATE_X_ADDRESS,
        abi: CREATE_X_ABI,
        functionName: "deployCreate2",
        args: [contract.rawSalt, contract.initCode],
      });
      assert.equal((await publicClient.waitForTransactionReceipt({ hash })).status, "success");
      const runtime = await publicClient.getCode({ address: contract.address });
      assert.ok(runtime);
      assert.equal(keccak256(runtime), contract.runtimeCodeHash);
    }
    const core = await viem.getContractAt("YieldOrders", manifest.address!);
    const lens = await viem.getContractAt("YieldOrdersLens", manifest.lens!.address);
    assert.equal((await core.read.FEE_TO()).toLowerCase(), manifest.feeTo!.toLowerCase());
    assert.equal((await lens.read.CORE()).toLowerCase(), manifest.address!.toLowerCase());
  });
});
