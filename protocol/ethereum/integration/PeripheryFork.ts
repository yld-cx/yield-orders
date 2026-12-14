import {
  DATA_SUFFIX,
  deploymentFor,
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
  keccak256,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
  type PublicClient,
} from "viem";
import { CREATE_X_ABI, CREATE_X_ADDRESS, NETWORKS } from "../scripts/deployment.js";
import { assertCreateXSalt, checkPeripheryDependencies, peripheryPlan } from "../scripts/periphery-deployment.js";

describe("deterministic periphery deployment", async () => {
  const { networkName, viem } = await network.create();
  const slug = networkName.replace(/Fork$/, "") as keyof typeof NETWORKS;
  if (!Object.hasOwn(NETWORKS, slug)) throw new Error("Use a supported chain fork");
  const { chainId } = NETWORKS[slug];
  const client = await viem.getPublicClient();
  const [wallet] = await viem.getWalletClients();
  for (const contract of ["YieldResolver", "YieldMultiply"] as const) {
    it(`deploys ${contract} through CreateX and verifies the pinned runtime`, async () => {
      const { manifest, dependencies, initCode, address } = await peripheryPlan(contract, chainId);
      await checkPeripheryDependencies(client as unknown as PublicClient, contract, chainId, dependencies);
      assertCreateXSalt(manifest.rawSalt, wallet.account.address);
      if (!(await client.getCode({ address }))) {
        const hash = await wallet.writeContract({
          address: CREATE_X_ADDRESS,
          abi: CREATE_X_ABI,
          functionName: "deployCreate2",
          args: [manifest.rawSalt, initCode],
          dataSuffix: DATA_SUFFIX[chainId],
        });
        assert.equal((await client.waitForTransactionReceipt({ hash })).status, "success");
        const { input } = await client.getTransaction({ hash });
        const data = encodeFunctionData({
          abi: CREATE_X_ABI,
          functionName: "deployCreate2",
          args: [manifest.rawSalt, initCode],
        });
        const suffix = DATA_SUFFIX[chainId];
        assert.equal(input, suffix ? concatHex([data, suffix]) : data);
      }
      const code = await client.getCode({ address });
      assert.ok(code);
      assert.equal(keccak256(code), dependencies.runtimeCodeHash);
    });
  }
  it("executes an attributed Resolver swap through Base Morpho and Uniswap", { skip: chainId !== 8453 }, async () => {
    const weth = "0x4200000000000000000000000000000000000006";
    const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const core = deploymentFor("base").address;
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
