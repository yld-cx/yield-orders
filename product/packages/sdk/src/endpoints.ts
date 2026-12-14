import { PROTOCOL_VERSION } from "./constants.ts";

export const MCP_ORIGIN = "https://mcp.yld.cx";
export const METADATA_ORIGIN = "https://md.yld.cx";
export const TOKEN_CDN_ORIGIN = "https://cdn.yld.cx";
export const IPFS_GATEWAY_ORIGIN = "https://gateway.pinata.cloud";

export const GECKO_IMAGE_ORIGINS: readonly string[] = [
  "https://coin-images.coingecko.com",
  "https://assets.coingecko.com",
  "https://assets.geckoterminal.com",
];

export const PROTOCOL_DATA_PATH = `/v${PROTOCOL_VERSION}`;
