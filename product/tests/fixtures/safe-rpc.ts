import { predictAgentWallet, safeAbi, safeDeployment } from "@yld-cx/sdk/safe";
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  encodeAbiParameters,
  isAddressEqual,
  keccak256,
  multicall3Abi,
  padHex,
  toHex,
  toFunctionSelector,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
// Ethereum block 26,527,927 and the published Safe v1.4.1 proxy artifact.
import runtime from "./safe-runtime.json" with { type: "json" };

export const testMain = "0x00000000000000000000000000000000000000A1";
export const testAgentWallet = (index = 0) =>
  predictAgentWallet(testMain, index).toLowerCase() as Address;
const sentinel = "0x0000000000000000000000000000000000000001";
const getEthBalance = toFunctionSelector("getEthBalance(address)");
export const masterCopyCall = encodeFunctionData({
  abi: safeAbi,
  functionName: "masterCopy",
});
const fallbackSlot = BigInt(
  keccak256(toHex("fallback_manager.handler.address")),
);

export type TestSafe = {
  owners: readonly Address[];
  code?: Hex;
  singleton?: Address;
  threshold?: bigint;
  modules?: readonly Address[];
  handler?: Hex;
  guard?: Hex;
};

export function safeRpc(
  chainId: number,
  wallets: (address: Address) => TestSafe | undefined,
  onOwnerRead?: () => void,
) {
  const contracts: Record<string, string> = runtime.contracts;
  function safeCall(address: Address, data: Hex): Hex {
    const wallet = wallets(address.toLowerCase() as Address);
    if (!wallet) throw new Error(`No test Safe at ${address}`);
    const { functionName, args } = decodeFunctionData({ abi: safeAbi, data });
    switch (functionName) {
      case "getOwners":
        onOwnerRead?.();
        return encodeFunctionResult({
          abi: safeAbi,
          functionName,
          result: wallet.owners,
        });
      case "getThreshold":
        return encodeFunctionResult({
          abi: safeAbi,
          functionName,
          result: wallet.threshold ?? 1n,
        });
      case "getModulesPaginated": {
        const modules = wallet.modules ?? [safeDeployment.module];
        return encodeFunctionResult({
          abi: safeAbi,
          functionName,
          result: [
            modules.slice(0, 1),
            modules.length > 1 ? modules[0] : sentinel,
          ],
        });
      }
      case "getStorageAt":
        return encodeFunctionResult({
          abi: safeAbi,
          functionName,
          result:
            args[0] === 0n
              ? padHex(wallet.singleton ?? safeDeployment.singleton, {
                  size: 32,
                })
              : args[0] === fallbackSlot
                ? (wallet.handler ??
                  padHex(safeDeployment.module, { size: 32 }))
                : (wallet.guard ?? zeroHash),
        });
      default:
        throw new Error(`Unexpected Safe read ${functionName}`);
    }
  }
  return ({
    method,
    params,
  }: {
    method: string;
    params?: readonly unknown[];
  }) => {
    switch (method) {
      case "eth_chainId":
        return toHex(chainId);
      case "eth_blockNumber":
        return "0x1312d00";
      case "eth_getCode": {
        const address = (params?.[0] as Address).toLowerCase() as Address;
        const wallet = wallets(address);
        return (
          contracts[address] ?? (wallet ? (wallet.code ?? runtime.proxy) : "0x")
        );
      }
      case "eth_getStorageAt": {
        const address = (params?.[0] as Address).toLowerCase() as Address;
        return padHex(wallets(address)?.singleton ?? safeDeployment.singleton, {
          size: 32,
        });
      }
      case "eth_getBalance":
        return "0x0";
      case "eth_call": {
        const { to, data } = params?.[0] as { to: Address; data: Hex };
        if (isAddressEqual(to, safeDeployment.entryPoint))
          return encodeAbiParameters([{ type: "uint256" }], [0n]);
        const { functionName, args } = decodeFunctionData({
          abi: multicall3Abi,
          data,
        });
        if (functionName === "getEthBalance") return zeroHash;
        if (functionName !== "aggregate3")
          throw new Error("Expected Multicall3");
        return encodeFunctionResult({
          abi: multicall3Abi,
          functionName,
          result: args[0].map(
            ({ target, callData }): { success: boolean; returnData: Hex } => {
              if (callData === masterCopyCall) {
                const wallet = wallets(target.toLowerCase() as Address);
                if (!wallet || wallet.code === "0x00")
                  return { success: true, returnData: "0x" };
                if (wallet.code) return { success: false, returnData: "0x" };
                return {
                  success: true,
                  returnData: padHex(
                    wallet.singleton ?? safeDeployment.singleton,
                    { size: 32 },
                  ),
                };
              }
              if (isAddressEqual(target, safeDeployment.entryPoint))
                return { success: true, returnData: zeroHash };
              if (
                isAddressEqual(target, to) &&
                callData.startsWith(getEthBalance)
              )
                return { success: true, returnData: zeroHash };
              return { success: true, returnData: safeCall(target, callData) };
            },
          ),
        });
      }
      default:
        throw new Error(`Unexpected RPC method ${method}`);
    }
  };
}
