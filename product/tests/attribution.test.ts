import { describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  createWalletClient,
  custom,
  type Chain,
} from "viem";
import {
  createBundlerClient,
  entryPoint07Address,
} from "viem/account-abstraction";
import { base, mainnet, robinhood } from "viem/chains";
import {
  DATA_SUFFIX,
  configureWalletClient,
  rawTransactionData,
  viemNetworkConfig,
} from "@yld-cx/sdk/ethereum";
import {
  prepareSafeUserOperationData,
  safeUserOperationData,
} from "@yld-cx/sdk/safe";

const account = "0x0000000000000000000000000000000000000001" as const;
const to = "0x0000000000000000000000000000000000000002";
const data = "0xaabb";
const hash = `0x${"11".repeat(32)}`;
const suffix = DATA_SUFFIX[base.id]!;

describe.each([base, mainnet, robinhood])("Builder Code on $name", (chain) => {
  const configured = chain.id === base.id;
  const attributed = configured ? data + suffix.slice(2) : data;

  it("configures externally created wallet clients before signing", async () => {
    const request = vi.fn(async ({ method }) =>
      method === "eth_chainId" ? `0x${chain.id.toString(16)}` : hash,
    );
    const wallet = configureWalletClient(
      createWalletClient({ chain, account, transport: custom({ request }) }),
    );
    await wallet.sendTransaction({ account, chain, to, data });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "eth_sendTransaction",
        params: [expect.objectContaining({ data: attributed })],
      }),
      undefined,
    );
    expect(configureWalletClient(wallet)).toBe(wallet);
  });

  it("requests the wallet's optional native ERC-5792 suffix capability", async () => {
    const request = vi.fn(async (_request: unknown) => ({ id: hash }));
    const wallet = configureWalletClient(
      createWalletClient({ chain, account, transport: custom({ request }) }),
    );
    await wallet.sendCalls({
      chain,
      calls: [
        { to, data },
        { to, data },
      ],
      forceAtomic: true,
    });
    const envelope = request.mock.calls[0]?.[0] as unknown as {
      method: string;
      params: { calls: { data: string }[]; capabilities?: unknown }[];
    };
    expect(envelope.method).toBe("wallet_sendCalls");
    expect(envelope.params[0].calls.map((call) => call.data)).toEqual([
      data,
      data,
    ]);
    if (configured)
      expect(envelope.params[0].capabilities).toMatchObject({
        dataSuffix: { value: suffix, optional: true },
      });
    else expect(envelope.params[0].capabilities).toBeUndefined();
  });

  it("matches the calldata used by raw-signing Resolver execution", () => {
    const raw = rawTransactionData(chain.id, data);
    expect(raw).toBe(attributed);
    expect(rawTransactionData(chain.id, raw)).toBe(raw);
  });

  it("estimates and submits the same attributed Safe UserOperation calldata", async () => {
    const request = vi.fn(
      async ({ method }: { method: string; params: { callData: string }[] }) =>
        method === "eth_sendUserOperation"
          ? hash
          : {
              callGasLimit: "0x1",
              verificationGasLimit: "0x1",
              preVerificationGas: "0x1",
            },
    );
    const transport = custom({ request });
    const config = viemNetworkConfig(chain as Chain);
    const client = createPublicClient({ ...config, transport });
    const bundler = createBundlerClient({ ...config, transport });
    const callData = safeUserOperationData([{ to, data, value: 0n }]);
    const prepared = await prepareSafeUserOperationData(
      client,
      bundler,
      chain.id,
      account,
      callData,
    );
    expect(prepared).toBe(configured ? callData + suffix.slice(2) : callData);
    const operation = {
      sender: account,
      nonce: 0n,
      callData: prepared,
      signature: "0x1234" as const,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      entryPointAddress: entryPoint07Address,
    };
    await bundler.estimateUserOperationGas({
      ...operation,
      callGasLimit: 0n,
      verificationGasLimit: 0n,
      preVerificationGas: 0n,
    });
    await bundler.sendUserOperation({
      ...operation,
      callGasLimit: 1n,
      verificationGasLimit: 1n,
      preVerificationGas: 1n,
    });
    for (const [message] of request.mock.calls)
      expect(message.params[0].callData).toBe(prepared);
  });
});

it("uses native per-call attribution on the final Safe app call", async () => {
  const request = vi.fn(async (_request: unknown) => ({ id: hash }));
  const wallet = createWalletClient({
    chain: base,
    account,
    transport: custom({ request }),
  });
  await wallet.sendCalls({
    calls: [
      { to, data },
      { to, data, dataSuffix: suffix },
    ],
    forceAtomic: true,
  });
  const envelope = request.mock.calls[0][0] as {
    params: { calls: { data: string }[] }[];
  };
  expect(envelope.params[0].calls.map((call) => call.data)).toEqual([
    data,
    data + suffix.slice(2),
  ]);
});
