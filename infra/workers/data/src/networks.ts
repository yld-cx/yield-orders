import { viemNetworkConfig } from "@yld-cx/sdk/ethereum";
import {
  coreDeploymentBlocks,
  deploymentFor,
  networks,
} from "@yld-cx/sdk/ethereum";
import { mainnet, base, robinhood } from "viem/chains";
import { createPublicClient, fallback, http, type Chain } from "viem";
import { createRpcFallbackTransport } from "@yld-cx/sdk/ethereum/rpc";
import { rpcUrls, type NetworkName } from "../../rpc.ts";
import { address, integer, type Env, HttpError } from "./shared.ts";

// Operational defaults only. Chain IDs and contract addresses come from the package.
const defaults: Record<
  NetworkName,
  {
    chain: Chain;
    confirmations: number;
    gecko?: string;
  }
> = {
  ethereum: {
    chain: mainnet,
    confirmations: 12,
    gecko: "eth",
  },
  base: {
    chain: base,
    confirmations: 64,
    gecko: "base",
  },
  robinhood: {
    chain: robinhood,
    confirmations: 64,
    gecko: "robinhood",
  },
};

export const supportedNetworks = networks.map(({ slug: name, id, chain }) => ({
  ...defaults[name],
  name,
  chainId: chain.id,
  address: address(deploymentFor(id).address),
  deploymentBlock: coreDeploymentBlocks[chain.id],
}));

export type SupportedNetwork = (typeof supportedNetworks)[number];
export type Network = SupportedNetwork & {
  startBlock?: bigint;
  confirmations: number;
  rpcUrls: readonly string[];
};

export function rpcClientFor(
  network: Pick<Network, "chain" | "rpcUrls">,
  options: Parameters<typeof createRpcFallbackTransport>[2],
) {
  return createPublicClient({
    ...viemNetworkConfig(network.chain),
    transport: createRpcFallbackTransport(
      { http, fallback },
      network.rpcUrls,
      options,
    ),
  });
}

export function networkFor(value: string | null): SupportedNetwork {
  if (value === null) throw new HttpError(400, "chainId is required");
  const n = supportedNetworks.find(
    (n) => n.chainId === integer(value, "chainId", 1),
  );
  if (!n) throw new HttpError(400, "Unsupported chainId");
  return n;
}

export function indexingNetwork(env: Env, n: SupportedNetwork): Network {
  const configs = JSON.parse(env.NETWORK_CONFIG ?? "{}") as Record<
    string,
    Record<string, unknown>
  >;
  const c = configs[String(n.chainId)] ?? {};
  const startBlock =
    c.startBlock === undefined
      ? n.deploymentBlock
      : BigInt(integer(String(c.startBlock), "startBlock"));
  return {
    ...n,
    rpcUrls: rpcUrls(env, n.name, n.chainId),
    startBlock,
    confirmations:
      c.confirmations === undefined
        ? n.confirmations
        : integer(String(c.confirmations), "confirmations", 1, 100_000),
  };
}
