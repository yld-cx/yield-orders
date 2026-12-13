import { proxyCodeHash, safeDeployment } from "@yld-cx/sdk/safe";
import { getAddress } from "viem";

export function multiplyConstructorArgs(coreAddress: string, morpho: string, usdToken: string) {
  return [
    getAddress(coreAddress),
    getAddress(morpho.toLowerCase()),
    getAddress(usdToken),
    safeDeployment.multiSend,
    safeDeployment.singleton,
    proxyCodeHash,
  ] as const;
}
