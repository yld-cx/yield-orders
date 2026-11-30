import type { Address, PublicClient } from "viem";

export async function availableNonce(client: PublicClient, bot: Address) {
  const [confirmed, pending] = await Promise.all([
    client.getTransactionCount({ address: bot, blockTag: "latest" }),
    client.getTransactionCount({ address: bot, blockTag: "pending" }),
  ]);
  return confirmed === pending ? pending : undefined;
}
