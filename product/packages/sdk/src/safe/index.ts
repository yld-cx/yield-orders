import type { PublicClient } from "viem";
import { verifyAgentSafeDeployment } from "./agent.ts";
import { verifyPositionSafeDeployment } from "./multiply.ts";

export {
  assertSafeExecution,
  assertSafeExecutionResult,
  multiSendAbi,
  packSafeCalls,
  proxyCodeHash,
  safeAbi,
  safeDeployment,
  safeFactoryAbi,
  safeOwnerExecution,
  UnsupportedSafeDeploymentError,
  UnsupportedSafeError,
  type SafeCall,
} from "./core.ts";
export * from "./agent.ts";
export * from "./multiply.ts";

export function verifySafeDeployment(
  client: PublicClient,
  expectedChainId: number,
  purpose: "agent" | "position" = "agent",
) {
  return purpose === "agent"
    ? verifyAgentSafeDeployment(client, expectedChainId)
    : verifyPositionSafeDeployment(client, expectedChainId);
}
