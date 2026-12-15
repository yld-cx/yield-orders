import { mainnet, base, robinhood } from "viem/chains";
import { isAddress, type Address, type Hex } from "viem";
import type { EvmNetwork } from "../types/index.ts";
import { coreDeployment as deployment } from "./core-deployment.generated.ts";
export const DATA_SUFFIX: Readonly<Partial<Record<number, Hex>>> = {
  [base.id]: "0x62635f78396a6f796164320b0080218021802180218021802180218021", // bc_x9joyad2
};

export function viemNetworkConfig<C extends { id: number }>(chain: C) {
  return { chain, dataSuffix: DATA_SUFFIX[chain.id] };
}

export const networks = [
  { slug: "ethereum", id: "eip155:1", name: "Ethereum", chain: mainnet },
  { slug: "base", id: "eip155:8453", name: "Base", chain: base },
  { slug: "robinhood", id: "eip155:4663", name: "Robinhood", chain: robinhood },
] as const;
export type NetworkSlug = (typeof networks)[number]["slug"];
export const DEFAULT_NETWORK = "base" satisfies NetworkSlug;
export type NetworkChainId = (typeof networks)[number]["chain"]["id"];
export const networkChainIds = networks.map(({ chain }) => chain.id);
export const coreDeploymentBlocks: Readonly<Partial<Record<number, bigint>>> =
  Object.fromEntries(
    Object.entries(deployment.chains).flatMap(
      ([chainId, { deploymentBlock }]) =>
        deploymentBlock === null ? [] : [[chainId, BigInt(deploymentBlock)]],
    ),
  );
export function getNetwork(slugOrId: string) {
  const network = networks.find(
    (n) => n.slug === slugOrId || n.id === slugOrId,
  );
  if (!network) throw new Error("Unsupported network");
  return network;
}
export function deploymentFor(network: EvmNetwork): {
  address: Address;
  runtimeCodeHash: Hex;
  feeTo: Address;
  lens: Address;
  lensRuntimeCodeHash: Hex;
} {
  const config = getNetwork(network);
  if (
    !Object.hasOwn(deployment.chains, config.chain.id) ||
    !isAddress(deployment.address) ||
    !isAddress(deployment.lens.address)
  )
    throw new Error("Invalid deployment manifest");
  return {
    address: deployment.address as Address,
    feeTo: deployment.feeTo as Address,
    lens: deployment.lens.address as Address,
    lensRuntimeCodeHash: deployment.lens.runtimeCodeHash as Hex,
    runtimeCodeHash: deployment.runtimeCodeHash as Hex,
  };
}
