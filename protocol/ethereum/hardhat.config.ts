import "dotenv/config";
import hardhatToolboxViemPlugin from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";
import { DeployAction } from "./scripts/deployment.ts";

export { PROTOCOL_VERSION } from "./scripts/deployment.ts";
export const SOLC_VERSION = "0.8.38" as const;
export const SOLC_SETTINGS = { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 }, viaIR: true } as const;
export const COMPILER_DESCRIPTION =
  `solc ${SOLC_VERSION}; ${SOLC_SETTINGS.evmVersion}; optimizer ${SOLC_SETTINGS.optimizer.enabled ? SOLC_SETTINGS.optimizer.runs : "disabled"}; ${SOLC_SETTINGS.viaIR ? "viaIR" : "no viaIR"}` as const;
export const ETHEREUM_RPC_URL = process.env.ETHEREUM_RPC_URL || "https://ethereum-rpc.publicnode.com";
export const BASE_RPC_URL = process.env.BASE_RPC_URL || "https://mainnet.base.org";
export const ROBINHOOD_RPC_URL = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
export const YLD_DEPLOYER = configVariable("YLD_DEPLOYER");
export const ETHERSCAN_API_KEY = configVariable("ETHERSCAN_API_KEY");
const deploymentAccounts = process.env.YLD_DEPLOY_ACTION === DeployAction.Deploy ? [YLD_DEPLOYER] : [];

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  chainDescriptors: {
    8453: { name: "Base", chainType: "op", hardforkHistory: { isthmus: { blockNumber: 0 } } },
    4663: {
      name: "Robinhood Chain",
      chainType: "generic",
      hardforkHistory: { cancun: { blockNumber: 0 } },
      blockExplorers: {
        etherscan: {
          name: "RobinScan",
          url: "https://robin.etherscan.io",
        },
      },
    },
  },
  verify: { etherscan: { apiKey: ETHERSCAN_API_KEY } },
  solidity: {
    profiles: {
      default: {
        version: SOLC_VERSION,
        path: process.env.YLD_SOLC_PATH,
        settings: SOLC_SETTINGS,
      },
      production: {
        version: SOLC_VERSION,
        path: process.env.YLD_SOLC_PATH,
        settings: SOLC_SETTINGS,
      },
    },
  },
  networks: {
    hardhatMainnet: { type: "edr-simulated", chainType: "l1" },
    hardhatOp: { type: "edr-simulated", chainType: "op" },
    base: {
      type: "http",
      chainType: "op",
      chainId: 8453,
      url: BASE_RPC_URL,
      accounts: deploymentAccounts,
    },
    ethereum: {
      type: "http",
      chainType: "l1",
      chainId: 1,
      url: ETHEREUM_RPC_URL,
      accounts: deploymentAccounts,
    },
    robinhood: {
      type: "http",
      chainType: "generic",
      chainId: 4663,
      url: ROBINHOOD_RPC_URL,
      accounts: deploymentAccounts,
    },
    baseFork: {
      type: "edr-simulated",
      chainType: "op",
      chainId: 8453,
      forking: { url: BASE_RPC_URL },
    },
    ethereumFork: {
      type: "edr-simulated",
      chainType: "l1",
      chainId: 1,
      forking: { url: ETHEREUM_RPC_URL },
    },
    robinhoodFork: {
      type: "edr-simulated",
      chainType: "generic",
      chainId: 4663,
      forking: { url: ROBINHOOD_RPC_URL },
    },
  },
});
