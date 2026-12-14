import {
  concatHex,
  createWalletClient,
  custom,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import { DATA_SUFFIX, viemNetworkConfig } from "./networks.ts";
export interface WalletCall {
  to: Address;
  data: Hex;
}
export type BatchSender = (calls: readonly WalletCall[]) => Promise<string>;
export function supportsAtomic(
  capabilities:
    | { atomic?: { status?: string }; atomicBatch?: { supported?: boolean } }
    | undefined,
) {
  return capabilities?.atomic
    ? capabilities.atomic.status === "supported"
    : capabilities?.atomicBatch?.supported === true;
}

/** Wagmi obtains connector clients independently of its configured public clients. */
export function configureWalletClient(wallet: WalletClient): WalletClient {
  const chain = wallet.chain;
  if (
    !chain ||
    !DATA_SUFFIX[chain.id] ||
    wallet.dataSuffix === DATA_SUFFIX[chain.id]
  )
    return wallet;
  return createWalletClient({
    ...viemNetworkConfig(chain),
    account: wallet.account,
    transport: custom(wallet, { retryCount: 0 }),
  });
}

/** Apply attribution before raw signing, where Viem's signer takes final calldata. */
export function rawTransactionData(chainId: number, data: Hex): Hex {
  const suffix = DATA_SUFFIX[chainId];
  return suffix && !data.toLowerCase().endsWith(suffix.slice(2))
    ? concatHex([data, suffix])
    : data;
}
