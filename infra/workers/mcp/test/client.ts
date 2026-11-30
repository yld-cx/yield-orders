import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  coinbaseWalletAbi,
  coinbaseWalletDeployment,
} from "@yld-cx/sdk/coinbase";
import {
  decodeFunctionData,
  encodeAbiParameters,
  isAddressEqual,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { entryPoint06Address } from "viem/account-abstraction";
import implementationCode from "./coinbase-implementation.json" with { type: "json" };
import type { createWorker } from "../src/index.ts";

export const testKey = btoa(
  String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
);
export const testEnv = {
  SIGNER_ENCRYPTION_KEY: testKey,
  MCP_RATE_LIMIT: { limit: async () => ({ success: true }) },
  SIGNER_RATE_LIMIT: { limit: async () => ({ success: true }) },
  ACCOUNT_RATE_LIMIT: { limit: async () => ({ success: true }) },
  AUTH_FAILURE_RATE_LIMIT: { limit: async () => ({ success: true }) },
};

// The proxy and implementation match the code hashes pinned by the SDK.
const proxyCode =
  "0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3";

export function walletRpc(
  chainId: number,
  wallets: Map<string, Set<string>>,
  onOwnerRead?: () => void,
) {
  const { implementation } = coinbaseWalletDeployment;
  return ({
    method,
    params,
  }: {
    method: string;
    params?: readonly unknown[];
  }) => {
    switch (method) {
      case "eth_chainId":
        return toHex(chainId);
      case "eth_blockNumber":
        return "0x1";
      case "eth_getCode": {
        const address = params?.[0] as Address;
        if (isAddressEqual(address, implementation)) return implementationCode;
        return wallets.has(address.toLowerCase()) ? proxyCode : "0x";
      }
      case "eth_getStorageAt":
        return encodeAbiParameters([{ type: "address" }], [implementation]);
      case "eth_getBalance":
        return "0x0";
      case "eth_call": {
        const { to, data } = params?.[0] as { to: Address; data: Hex };
        if (isAddressEqual(to, entryPoint06Address))
          return encodeAbiParameters([{ type: "uint256" }], [0n]);
        const { functionName, args } = decodeFunctionData({
          abi: coinbaseWalletAbi,
          data,
        });
        if (functionName !== "isOwnerAddress")
          throw new Error(`Unexpected contract call ${functionName}`);
        onOwnerRead?.();
        return encodeAbiParameters(
          [{ type: "bool" }],
          [wallets.get(to.toLowerCase())?.has(args[0].toLowerCase()) ?? false],
        );
      }
      default:
        throw new Error(`Unexpected RPC method ${method}`);
    }
  };
}

export type Worker = ReturnType<typeof createWorker>;

export const handlerFetch =
  (worker: Worker, env: Parameters<Worker["fetch"]>[1] = testEnv) =>
  async (url: string | URL | Request, init?: RequestInit) =>
    worker.fetch(new Request(url, init), env);

export async function modernClient(
  fetch: ReturnType<typeof handlerFetch>,
  path = "/",
  approve?: (message: string) => boolean | Promise<boolean>,
) {
  const client = new Client(
    { name: "yld-workflow-test", version: "1.0.0" },
    {
      versionNegotiation: { mode: "auto" },
      capabilities: approve ? { elicitation: { form: {} } } : {},
    },
  );
  if (approve)
    client.setRequestHandler("elicitation/create", async (request) => ({
      action: "accept",
      content: { confirm: await approve(request.params.message) },
    }));
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, "https://mcp.yld.cx"), {
      fetch,
    }),
  );
  return client;
}

export async function legacyClient(
  fetch: ReturnType<typeof handlerFetch>,
  path = "/",
) {
  const client = new LegacyClient({
    name: "yld-legacy-test",
    version: "1.0.0",
  });
  await client.connect(
    new LegacyTransport(new URL(path, "https://mcp.yld.cx"), { fetch }),
  );
  return client;
}

export async function newSigner(
  fetch: ReturnType<typeof handlerFetch>,
  network: "base" | "ethereum" | "robinhood" = "base",
) {
  const response = await fetch(`https://mcp.yld.cx/${network}/signer`, {
    method: "POST",
  });
  if (response.status !== 201)
    throw new Error(
      `Could not create local test signer (HTTP ${response.status})`,
    );
  return response.json() as Promise<{ address: `0x${string}`; secret: string }>;
}
