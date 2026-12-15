import {
  coreDeploymentBlocks,
  DATA_SUFFIX,
  deploymentFor,
  multiplyAbi,
  protocolAbi,
  resolverAbi,
  resolverDeployments,
  swapAssetOut,
} from "@yld-cx/sdk/ethereum";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  isAddressEqual,
  keccak256,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
  type PublicClient,
} from "viem";
import { CREATE_X_ABI, CREATE_X_ADDRESS, NETWORKS } from "../scripts/deployment.js";
import {
  assertPeripherySender,
  checkPeripheryDependencies,
  ensurePeripheryDeployment,
  peripheryPlan,
} from "../scripts/periphery-deployment.js";

describe("deterministic periphery deployment", async () => {
  const { networkName, viem, networkHelpers } = await network.create();
  const slug = networkName.replace(/Fork$/, "") as keyof typeof NETWORKS;
  if (!Object.hasOwn(NETWORKS, slug)) throw new Error("Use a supported chain fork");
  const { chainId } = NETWORKS[slug];
  const client = await viem.getPublicClient();
  const deploymentClient = client as unknown as PublicClient;
  const [wallet] = await viem.getWalletClients();
  for (const contract of ["YieldResolver", "YieldMultiply"] as const) {
    it(`pins one ${contract} address and distinct constructor runtimes across all three chains`, async () => {
      const plans = await Promise.all(Object.values(NETWORKS).map(({ chainId }) => peripheryPlan(contract, chainId)));
      assert.equal(new Set(plans.map(({ address }) => address)).size, 1);
      assert.equal(new Set(plans.map(({ initCodeHash }) => initCodeHash)).size, plans.length);
      assert.equal(new Set(plans.map(({ dependencies }) => dependencies.runtimeCodeHash)).size, plans.length);
    });

    it(`deploys ${contract} through CreateX and verifies the pinned runtime`, async () => {
      const plan = await peripheryPlan(contract, chainId);
      const { manifest, dependencies, address, deployer, initCode, constructorArgs } = plan;
      await checkPeripheryDependencies(deploymentClient, plan);
      assert.throws(() => assertPeripherySender(plan, wallet.account.address), /authorized deployment sender/);
      const deployment = {
        address: CREATE_X_ADDRESS,
        abi: CREATE_X_ABI,
        functionName: "deployCreate3",
        args: [manifest.rawSalt, initCode],
      } as const;
      const before = await client.getCode({ address });
      const { result: unauthorizedAddress } = await client.simulateContract({ ...deployment, account: wallet.account });
      assert.ok(!isAddressEqual(unauthorizedAddress, address));
      assert.equal(await client.getCode({ address }), before);

      const fromBlock = before ? coreDeploymentBlocks[chainId] : await client.getBlockNumber();
      const options = { fromBlock, confirmations: 1 };
      const { block, hash } = await ensurePeripheryDeployment(deploymentClient, plan, async () => {
        assert.equal(before, undefined);
        await networkHelpers.impersonateAccount(deployer);
        try {
          await networkHelpers.setBalance(deployer, 10n ** 18n);
          const signer = await viem.getWalletClient(deployer);
          assertPeripherySender(plan, signer.account.address);
          return await signer.writeContract({ ...deployment, dataSuffix: DATA_SUFFIX[chainId] });
        } finally {
          await networkHelpers.stopImpersonatingAccount(deployer);
        }
      }, options);
      if (hash) {
        const { input } = await client.getTransaction({ hash });
        const data = encodeFunctionData(deployment);
        const suffix = DATA_SUFFIX[chainId];
        assert.equal(keccak256(input), keccak256(suffix ? concatHex([data, suffix]) : data));
      }
      assert.equal(Boolean(hash), !before);
      const recovered = await ensurePeripheryDeployment(deploymentClient, plan, async () => {
        assert.fail("Existing runtime should never be redeployed");
      }, options);
      assert.deepEqual(recovered, { block });

      const code = await client.getCode({ address });
      assert.ok(code);
      assert.equal(keccak256(code), dependencies.runtimeCodeHash);
      const abi = contract === "YieldResolver" ? resolverAbi : multiplyAbi;
      for (const [index, functionName] of ["YLD", "MORPHO"].entries()) {
        const value = await client.readContract({ address, abi, functionName: functionName as "YLD" | "MORPHO" });
        assert.ok(isAddressEqual(value, constructorArgs[index]));
      }
      if (contract === "YieldResolver") {
        const router = await client.readContract({ address, abi: resolverAbi, functionName: "UNIVERSAL_ROUTER" });
        const permit2 = await client.readContract({ address, abi: resolverAbi, functionName: "PERMIT2" });
        assert.ok(isAddressEqual(router, constructorArgs[2]));
        assert.ok(isAddressEqual(permit2, constructorArgs[3]));
      } else {
        const usd = await client.readContract({ address, abi: multiplyAbi, functionName: "USDC" });
        const multiSend = await client.readContract({ address, abi: multiplyAbi, functionName: "MULTISEND" });
        assert.ok(isAddressEqual(usd, constructorArgs[2]));
        assert.ok(isAddressEqual(multiSend, constructorArgs[3]));
      }
    });
  }
  it("executes an attributed Resolver swap through Base Morpho and Uniswap", { skip: chainId !== 8453 }, async () => {
    const weth = "0x4200000000000000000000000000000000000006";
    const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const core = deploymentFor("eip155:8453").address;
    const resolver = resolverDeployments.address;
    const send = async (hash: Awaited<ReturnType<typeof wallet.sendTransaction>>) => {
      assert.equal((await client.waitForTransactionReceipt({ hash })).status, "success");
    };
    const pair = [weth, usdc, 100, 177n] as const;
    const [pairId, token0, , exists] = await client.readContract({
      address: core,
      abi: protocolAbi,
      functionName: "getPair",
      args: pair,
    });
    if (!exists)
      await send(
        await wallet.writeContract({ address: core, abi: protocolAbi, functionName: "createPair", args: pair }),
      );
    const tick = await client.simulateContract({
      address: core,
      abi: protocolAbi,
      functionName: "createTick",
      args: [pairId, token0 === weth ? 0 : 1, -230000],
    });
    await send(await wallet.writeContract(tick.request));
    const amount = 10n ** 15n;
    const deadline = (await client.getBlock()).timestamp + 600n;
    await send(
      await wallet.writeContract({
        address: weth,
        abi: parseAbi(["function deposit() payable"]),
        functionName: "deposit",
        value: amount,
      }),
    );
    await send(
      await wallet.writeContract({ address: weth, abi: erc20Abi, functionName: "approve", args: [core, amount] }),
    );
    await send(
      await wallet.writeContract({
        address: core,
        abi: protocolAbi,
        functionName: "supply",
        args: [tick.result, amount, false, 0n, deadline, zeroAddress],
      }),
    );
    const { priceX128 } = await client.readContract({
      address: core,
      abi: protocolAbi,
      functionName: "getTick",
      args: [tick.result],
    });
    const flashAmount = (amount * priceX128 + (1n << 128n) - 1n) >> 128n;
    const path = encodePacked(["address", "uint24", "address"], [weth, 500, usdc]);
    const postSwapData = encodeFunctionData({
      abi: parseAbi(["function execute(bytes,bytes[],uint256) payable"]),
      functionName: "execute",
      args: [
        "0x00",
        [
          encodeAbiParameters(parseAbiParameters("address, uint256, uint256, bytes, bool, uint256[]"), [
            resolver,
            swapAssetOut(amount),
            flashAmount,
            path,
            true,
            [],
          ]),
        ],
        deadline,
      ],
    });
    const owner = wallet.account.address;
    const args = [
      [{ tickId: tick.result, amount, flashToken: usdc, flashAmount, deadline, preSwapData: "0x", postSwapData }],
      owner,
    ] as const;
    const execution = { address: resolver, abi: resolverAbi, functionName: "execute", args } as const;
    const simulation = await client.simulateContract({ ...execution, account: owner, gas: 4_000_000n });
    assert.equal(simulation.result, 1n);
    const hash = await wallet.writeContract({ ...simulation.request, dataSuffix: DATA_SUFFIX[chainId] });
    await send(hash);
    assert.equal(
      (await client.getTransaction({ hash })).input,
      concatHex([encodeFunctionData(execution), DATA_SUFFIX[8453]!]),
    );
    assert.equal(
      await client.readContract({ address: weth, abi: erc20Abi, functionName: "balanceOf", args: [resolver] }),
      0n,
    );
    assert.equal(
      await client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [resolver] }),
      0n,
    );
  });
});
