import { RESOLVER_BATCH_SIZE } from "@yld-cx/sdk/ethereum";
export { resolverChainConfig as chainConfig } from "@yld-cx/sdk/ethereum";
export const LIMITS = {
  batch: RESOLVER_BATCH_SIZE,
  durationMs: 50000,
  externalRequests: 50,
  quoteRequests: 40,
  referencePriceImpact: 0.1,
  slippage: 0.5,
  quoteValueUsd: 10000,
} as const;
