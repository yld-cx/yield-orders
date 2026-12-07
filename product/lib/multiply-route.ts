import {
  getNetwork,
  multiplyMarket,
  multiplyNetwork,
  resolverChainConfig,
  type MultiplyMarket,
  type NetworkSlug,
} from "@yld-cx/sdk/ethereum";
import { isAddressEqual, type Address } from "viem";
import { registry } from "./registry";

export const MULTIPLY_PATH = "/multiply";

export function isMultiplyPath(pathname: string) {
  return pathname === MULTIPLY_PATH || pathname.startsWith(`${MULTIPLY_PATH}/`);
}

export function multiplyPath(network: string, token: string) {
  return `${MULTIPLY_PATH}/${network}/${token.toLowerCase()}`;
}

export function defaultMultiplyPath(network: NetworkSlug) {
  const { chain, id } = getNetwork(network);
  const { usdToken: quote } = multiplyNetwork(chain.id);
  const [market] = registry.getMarketsByToken(id, quote);
  if (!market) return;

  const token =
    market.token0.address === quote.toLowerCase()
      ? market.token1
      : market.token0;
  return multiplyPath(network, token.address);
}

export function multiplyTokenFallback(market: MultiplyMarket) {
  if (
    isAddressEqual(
      market.token,
      resolverChainConfig[market.chainId].wrappedNative,
    )
  )
    return "WETH";
}

export function parseMultiplyRoute(chain: string, token: string) {
  const network = chain.toLowerCase();
  if (getNetwork(network).slug !== network)
    throw new Error("Unknown Multiply network");
  const market = multiplyMarket(network, token as Address);
  return { market, path: multiplyPath(network, market.token) };
}
