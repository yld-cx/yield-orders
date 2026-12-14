import type { HardhatViemHelpers } from "@nomicfoundation/hardhat-viem/types";
import type { Address } from "viem";

export async function deployLibraries(viem: HardhatViemHelpers) {
  const accounts = await viem.deployContract("YieldOrdersAccounts");
  return { YieldOrdersAccounts: accounts.address };
}

export async function deployCore(viem: HardhatViemHelpers, feeTo: Address) {
  return viem.deployContract("YieldOrders", [feeTo], { libraries: await deployLibraries(viem) });
}
