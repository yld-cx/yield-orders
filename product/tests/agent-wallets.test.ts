import {
  agentWalletLimit,
  assertSafeExecution,
  assertSafeExecutionResult,
  deployAgentWallet,
  discoverAgentWallets,
  isDeterministicAgentWallet,
  predictAgentWallet,
  safe4337ModuleAbi,
  safeAbi,
  safeAgentSigner,
  safeDeployment,
  safeFactoryAbi,
  safeOwnerChange,
  safeOwnerExecution,
  safeUserOperationData,
  safeUserOperationStubSignature,
  verifySafeWallet,
} from "@yld-cx/sdk/safe";
import { describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  isAddressEqual,
  multicall3Abi,
  padHex,
  parseAbi,
  size,
  zeroAddress,
  zeroHash,
  type Address,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { agentMcpUrl, requireMainOwner } from "@/lib/agent-wallets";
import { networks } from "@yld-cx/sdk/ethereum";
import { base } from "viem/chains";
import { safeRpc, testMain as main, type TestSafe } from "./fixtures/safe-rpc";

const signer = "0x00000000000000000000000000000000000000A2";
const nextSigner = "0x00000000000000000000000000000000000000A3";
const sentinel = "0x0000000000000000000000000000000000000001";
const account = predictAgentWallet(main, 0);
function client(wallets = new Map<string, TestSafe>()) {
  const rpc = vi.fn(safeRpc(base.id, (address) => wallets.get(address)));
  return {
    rpc,
    client: createPublicClient({
      chain: base,
      transport: custom(
        { request: async (request) => rpc(request) },
        { retryCount: 0 },
      ),
    }) as PublicClient,
  };
}

describe("Safe Agent Wallet discovery", () => {
  it("predicts fixed slots and encodes the sole owner and ERC-4337 configuration atomically", () => {
    expect(account).toBe("0x8F62c0fdC2BE7C186F4f7e7608843065403Eb84D");
    const deployment = deployAgentWallet(main, 2);
    expect(deployment.to).toBe(safeDeployment.factory);
    const factoryCall = decodeFunctionData({
      abi: safeFactoryAbi,
      data: deployment.data,
    });
    expect(factoryCall.functionName).toBe("createProxyWithNonce");
    if (factoryCall.functionName !== "createProxyWithNonce")
      throw new Error("Unexpected factory method");
    expect(factoryCall.args[0]).toBe(safeDeployment.singleton);
    const setup = decodeFunctionData({
      abi: safeAbi,
      data: factoryCall.args[1],
    });
    expect(setup.functionName).toBe("setup");
    expect(setup.args).toEqual([
      [main],
      1n,
      safeDeployment.moduleSetup,
      expect.any(String),
      safeDeployment.module,
      zeroAddress,
      0n,
      zeroAddress,
    ]);
    expect(
      decodeFunctionData({
        abi: parseAbi(["function enableModules(address[])"]),
        data: setup.args[3] as `0x${string}`,
      }),
    ).toEqual({
      functionName: "enableModules",
      args: [[safeDeployment.module]],
    });
    expect(isDeterministicAgentWallet(account, main)).toBe(true);
    expect(isDeterministicAgentWallet(account, signer)).toBe(false);
    expect(predictAgentWallet(main, 2)).not.toBe(account);
    expect(() => predictAgentWallet(main, 32)).toThrow(/index/);
  });

  it("finds owned wallets past gaps and skips occupied unsupported and unowned slots", async () => {
    const { client: publicClient, rpc } = client(
      new Map([
        [account.toLowerCase(), { owners: [main], code: "0x1234" }],
        [predictAgentWallet(main, 2).toLowerCase(), { owners: [signer, main] }],
        [predictAgentWallet(main, 3).toLowerCase(), { owners: [signer] }],
        [predictAgentWallet(main, 31).toLowerCase(), { owners: [main] }],
      ]),
    );
    const snapshot = await discoverAgentWallets(publicClient, main, base.id);
    expect(
      rpc.mock.calls.filter(([request]) => request.method === "eth_call"),
    ).toHaveLength(2);
    expect(snapshot.wallets.map(({ index }) => index)).toEqual([2, 31]);
    expect(safeAgentSigner(snapshot.wallets[0].owners, main)).toBe(signer);
    expect(snapshot.unsupported.map(({ address }) => address)).toEqual([
      account,
    ]);
    expect(snapshot.next).toEqual({
      address: predictAgentWallet(main, 1),
      index: 1,
    });
  });

  it("probes empty wallets in one Multicall and verifies only the proposed slot's bytecode", async () => {
    const { client: publicClient, rpc } = client();
    const snapshot = await discoverAgentWallets(publicClient, main, base.id);
    expect(snapshot.wallets).toEqual([]);
    expect(snapshot.next).toEqual({ address: account, index: 0 });
    const requests = rpc.mock.calls.map(([request]) => request);
    expect(requests).toHaveLength(11);
    expect(requests.filter(({ method }) => method === "eth_call")).toHaveLength(
      1,
    );
    expect(
      requests.filter(
        ({ method, params }) =>
          method === "eth_getCode" &&
          (params?.[0] as string).toLowerCase() === account.toLowerCase(),
      ),
    ).toHaveLength(1);
  });

  it("limits each verification batch and discovers every occupied slot across gaps", async () => {
    const indices = [0, 2, 6, 17, 31];
    const { client: publicClient, rpc } = client(
      new Map(
        indices.map((index) => [
          predictAgentWallet(main, index).toLowerCase(),
          { owners: [main] },
        ]),
      ),
    );
    const snapshot = await discoverAgentWallets(publicClient, main, base.id, {
      walletsPerBatch: 2,
    });
    expect(snapshot.wallets.map(({ index }) => index)).toEqual(indices);
    expect(snapshot.next?.index).toBe(1);
    const groupSizes = rpc.mock.calls.flatMap(([request]) => {
      if (request.method !== "eth_call") return [];
      const { data } = request.params![0] as { data: `0x${string}` };
      const call = decodeFunctionData({ abi: multicall3Abi, data });
      if (call.functionName !== "aggregate3")
        throw new Error("Expected Multicall3");
      return [new Set(call.args[0].map(({ target }) => target)).size];
    });
    expect(groupSizes).toEqual([agentWalletLimit, 2, 2, 1]);
  });

  it.each([0, 1.5, agentWalletLimit + 1])(
    "rejects an invalid verification batch size of %s before querying the RPC",
    async (walletsPerBatch) => {
      const { client: publicClient, rpc } = client();
      await expect(
        discoverAgentWallets(publicClient, main, base.id, { walletsPerBatch }),
      ).rejects.toThrow(RangeError);
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it("checks bytecode before offering a slot with an empty Multicall result", async () => {
    const { client: rpc } = client(
      new Map([[account.toLowerCase(), { owners: [], code: "0x00" }]]),
    );
    const snapshot = await discoverAgentWallets(rpc, main, base.id);
    expect(snapshot.next?.index).toBe(1);
    expect(snapshot.unsupported.map(({ address }) => address)).toEqual([
      account,
    ]);
  });

  it.each<Partial<TestSafe>>([
    { singleton: signer },
    { threshold: 2n },
    { modules: [] },
    { modules: [safeDeployment.module, signer] },
    { handler: zeroHash },
    { guard: padHex(signer, { size: 32 }) },
    { owners: [main, signer, nextSigner] },
  ])("rejects an unexpected Safe configuration %#", async (override) => {
    const { client: rpc } = client(
      new Map([[account.toLowerCase(), { owners: [main], ...override }]]),
    );
    await expect(verifySafeWallet(rpc, account, base.id)).rejects.toThrow(
      /Unsupported Safe/,
    );
  });

  it("rejects a verified Safe if its original main wallet no longer owns it", async () => {
    const { client: rpc } = client(
      new Map([[account.toLowerCase(), { owners: [signer] }]]),
    );
    await expect(requireMainOwner(rpc, account, main, base.id)).rejects.toThrow(
      /authorized Safe owner/,
    );
  });

  it("rejects an additional owner with contract code as an agent signer", async () => {
    const { client: rpc } = client(
      new Map([
        [account.toLowerCase(), { owners: [signer, main] }],
        [signer.toLowerCase(), { owners: [], code: "0x1234" }],
      ]),
    );
    await expect(requireMainOwner(rpc, account, main, base.id)).rejects.toThrow(
      /agent owner.*contract code/,
    );
  });

  it("fails closed if the deployed infrastructure differs", async () => {
    const fixture = safeRpc(base.id, () => undefined);
    const rpc = createPublicClient({
      chain: base,
      transport: custom({
        request: async (request) =>
          request.method === "eth_getCode" &&
          isAddressEqual(
            request.params![0] as Address,
            safeDeployment.entryPoint,
          )
            ? "0x1234"
            : fixture(request),
      }),
    }) as PublicClient;
    await expect(discoverAgentWallets(rpc, main, base.id)).rejects.toThrow(
      /EntryPoint v0.7 bytecode/,
    );
  });
});

it("manages owners using the Safe linked-list ordering and atomic rotation", () => {
  const decode = (owners: readonly Address[], next: Address | null) =>
    safeOwnerChange(account, main, owners, next).map(({ data }) =>
      decodeFunctionData({ abi: safeAbi, data }),
    );
  expect(decode([main], signer)).toEqual([
    { functionName: "swapOwner", args: [sentinel, main, signer] },
    { functionName: "swapOwner", args: [sentinel, signer, main] },
    { functionName: "addOwnerWithThreshold", args: [signer, 1n] },
  ]);
  expect(decode([signer, main], null)).toEqual([
    { functionName: "removeOwner", args: [sentinel, signer, 1n] },
  ]);
  expect(decode([main, signer], null)).toEqual([
    { functionName: "removeOwner", args: [main, signer, 1n] },
  ]);
  expect(decode([signer, main], nextSigner)).toEqual([
    { functionName: "swapOwner", args: [sentinel, signer, nextSigner] },
  ]);
});

it("encodes prevalidated sender authorization and verifies inner Safe success", () => {
  const [call] = safeOwnerChange(account, main, [signer, main], nextSigner);
  const decoded = decodeFunctionData({
    abi: safeAbi,
    data: safeOwnerExecution(account, main, [call]).data,
  });
  expect(decoded).toEqual({
    functionName: "execTransaction",
    args: [
      account,
      0n,
      call.data,
      0,
      0n,
      0n,
      0n,
      zeroAddress,
      zeroAddress,
      `${padHex(main.toLowerCase() as Address, { size: 32 })}${zeroHash.slice(2)}01`,
    ],
  });
  expect(() =>
    assertSafeExecutionResult(encodeAbiParameters([{ type: "bool" }], [false])),
  ).toThrow(/execution failed/);
  const receipt = (
    eventName: "ExecutionSuccess" | "ExecutionFailure",
    address = account,
  ) =>
    ({
      status: "success",
      logs: [
        {
          address,
          topics: encodeEventTopics({
            abi: safeAbi,
            eventName,
            args: { txHash: zeroHash },
          }),
          data: zeroHash,
        },
      ],
    }) as unknown as TransactionReceipt;
  expect(() =>
    assertSafeExecution(receipt("ExecutionSuccess"), account),
  ).not.toThrow();
  expect(() =>
    assertSafeExecution(receipt("ExecutionFailure"), account),
  ).toThrow(/execution failed/);
  expect(() =>
    assertSafeExecution(receipt("ExecutionSuccess", main), account),
  ).toThrow(/execution failed/);
});

it("uses call-only operations inside the canonical UserOperation batch", () => {
  const calls = [
    { to: signer, value: 17n, data: "0xabcdef01" },
    { to: main, value: 0n, data: "0x" },
  ] as const;
  const decoded = decodeFunctionData({
    abi: safe4337ModuleAbi,
    data: safeUserOperationData(calls),
  });
  if (decoded.functionName !== "executeUserOpWithErrorString")
    throw new Error("Expected Safe module execution");
  const { args } = decoded;
  expect(args[0]).toBe(safeDeployment.multiSend);
  expect(args[3]).toBe(1);
  const batch = decodeFunctionData({
    abi: parseAbi(["function multiSend(bytes)"]),
    data: args[2],
  }).args[0];
  expect(batch).toBe(
    `0x00${signer.slice(2).toLowerCase()}${padHex("0x11", { size: 32 }).slice(2)}${padHex("0x04", { size: 32 }).slice(2)}abcdef0100${main.slice(2).toLowerCase()}${zeroHash.slice(2).repeat(2)}`,
  );
  expect(() => safeUserOperationData([{ ...calls[0], data: "0x1" }])).toThrow(
    /Invalid Safe/,
  );
  expect(size(safeUserOperationStubSignature)).toBe(77);
});

it.each(networks)("prefixes Agent Wallet MCP URLs for $name", ({ slug }) => {
  expect(agentMcpUrl(slug, account, "credential")).toBe(
    `https://mcp.yld.cx/${slug}/${account}/credential`,
  );
});
