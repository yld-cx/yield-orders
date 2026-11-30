import "server-only";
import {
  getNetwork,
  deploymentFor,
  type NetworkSlug,
} from "@yld-cx/sdk/ethereum";
import {
  enrichReferenceTokens,
  marketReference,
  metadataReference,
  UniswapClient,
  uniswapReference,
} from "@yld-cx/sdk/uniswap";
import { canonicalPair } from "@yld-cx/sdk/registry";
import { registry } from "@/lib/registry";
import { getSdk } from "@/lib/rpc";
import { fetchTokenMetadata } from "@/lib/token-metadata";
import { type MarketReference } from "@/lib/market-reference";
import { nearestProductTick } from "@/lib/market-selection";
import { walletSwapAvailable } from "@/lib/swap-availability";
import type { Address } from "viem";

const pending = new Map<string, Promise<MarketReference>>();
export function getMarketPrice(network: NetworkSlug, a: Address, b: Address) {
  [a, b] = canonicalPair(getNetwork(network).id, a, b) as [Address, Address];
  const key = `${network}/${a}/${b}`;
  let result = pending.get(key);
  if (!result) {
    result = loadReference(network, a, b).finally(() => pending.delete(key));
    pending.set(key, result);
  }
  return result;
}
async function loadReference(
  network: NetworkSlug,
  a: Address,
  b: Address,
): Promise<MarketReference> {
  const n = getNetwork(network);
  const fallback = registry.getMarket(n.id, a, b)?.baseTick;
  const reference: MarketReference = {
    price: {},
    baseToken: a,
    quoteToken: b,
    timestamp: Date.now(),
    ...(fallback === undefined
      ? {}
      : { baseTick: nearestProductTick(fallback) }),
  };
  try {
    const sdk = getSdk(network);
    const [token0, token1, metadata] = await Promise.all([
      sdk.tokenMetadata(a),
      sdk.tokenMetadata(b),
      fetchTokenMetadata(n.id, [a, b]).catch(() => []),
    ]);
    const [base, quote] = enrichReferenceTokens(
      [
        { ...token0, address: a },
        { ...token1, address: b },
      ],
      metadata,
    );
    if (fallback !== undefined) {
      reference.price.configured = marketReference(n.chain.id, base, quote, {
        baseTick: fallback,
        source: "explicit_base_tick",
      }).referencePrice;
      reference.source = "configured";
    }
    const meta = metadataReference(
      n.chain.id,
      base,
      quote,
      reference.timestamp,
    );
    if (meta) {
      reference.price.meta = meta.referencePrice;
      reference.baseTick = meta.baseTick;
      reference.source = meta.source;
    }
    if (walletSwapAvailable(n.chain.id, a, b)) {
      try {
        const amm = await uniswapReference(
          new UniswapClient({ apiKey: process.env.UNISWAP_API_KEY ?? "" }),
          n.chain.id,
          base,
          quote,
          deploymentFor(n.id).address,
        );
        reference.price.amm = amm.referencePrice;
        reference.timestamp = amm.timestamp;
        reference.baseTick = amm.baseTick;
        reference.source = amm.source;
      } catch {
        /* Metadata and configured prices remain available if quoting fails. */
      }
    }
  } catch {
    /* A configured tick remains useful when token reads fail. */
  }
  return reference;
}
