import { proxyCodeHash, safeDeployment } from "@yld-cx/sdk/safe";
import { getAddress } from "viem";
import core from "../deployments/config.json" with { type: "json" };

export function multiplyConstructorArgs(morpho: string, usdToken: string) {
  return [
    getAddress(core.address),
    getAddress(morpho.toLowerCase()),
    getAddress(usdToken),
    safeDeployment.multiSend,
    safeDeployment.singleton,
    proxyCodeHash,
  ] as const;
}
