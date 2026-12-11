import { MCP_ORIGIN } from "@yld-cx/sdk/endpoints";
import {
  isDeterministicAgentWallet,
  readSafeAgentSigner,
  verifySafeWallet,
  UnsupportedSafeError,
} from "@yld-cx/sdk/safe";
import type { NetworkSlug } from "@yld-cx/sdk/ethereum";
import { isAddress, type Address, type PublicClient } from "viem";

export async function requireMainOwner(
  rpc: PublicClient,
  account: Address,
  main: Address,
  chainId: number,
) {
  const wallet = await verifySafeWallet(rpc, account, chainId);
  if (!isDeterministicAgentWallet(account, main))
    throw new UnsupportedSafeError(
      "This Safe is outside the connected wallet’s Agent Wallet slots",
    );
  const signer = await readSafeAgentSigner(
    rpc,
    wallet.owners,
    main,
    wallet.blockNumber,
  );
  return { ...wallet, signer };
}

function agentMcpEndpoint(network: NetworkSlug) {
  return `${MCP_ORIGIN}/${network}`;
}

export function agentMcpUrl(
  network: NetworkSlug,
  account: Address,
  secret: string,
) {
  return `${agentMcpEndpoint(network)}/${account}/${secret}`;
}

export async function requestAgentSigner(network: NetworkSlug) {
  const response = await fetch(`${agentMcpEndpoint(network)}/signer`, {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  if (!response.ok) throw new Error("Agent signer generation is unavailable");
  const { address, secret } = await response.json();
  if (
    typeof address !== "string" ||
    !isAddress(address) ||
    typeof secret !== "string" ||
    !/^v1\.[0-9A-Za-z_-]{80}$/.test(secret)
  )
    throw new Error("Invalid agent signer response");
  return { address, secret };
}
