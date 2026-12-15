import { wide, X } from "../reference.js";

export function tickAmounts(tick: any) {
  const activePrincipalX36 = tick.regularPrincipalX36 + tick.linkedPrincipalX36;
  const activeWorkingX36 = tick.workingSupply * X - tick.exitWorkingX36;
  return {
    ...tick,
    activePrincipalX36,
    activeWorkingX36,
    activePrincipal: activePrincipalX36 / X,
    activeWorking: activeWorkingX36 / X,
    exitWorking: tick.exitWorkingX36 / X,
  };
}

/** Project exact on-chain balances in raw units for the balance assertions. */
export async function directionalEarn(core: any, client: any, owner: string, tickId: bigint) {
  const [p, tick, block] = await Promise.all([
    core.read.getEarnPosition([owner, tickId, false]),
    core.read.getTick([tickId]),
    client.getBlock(),
  ]);
  const leg = p.legs[0];
  const duration = BigInt(tick.durationDays) * 86_400n;
  const elapsed =
    BigInt(block.timestamp) - BigInt(p.timestamp) < duration ? BigInt(block.timestamp) - BigInt(p.timestamp) : duration;
  const principal = BigInt(leg.principalX36);
  const active = tick.regularPrincipalX36 + tick.linkedPrincipalX36;
  const available = active ? (principal * BigInt(tick.availableX36)) / BigInt(active) : 0n;
  const owed = wide(leg.outstandingYield);
  const vested = leg.vestedCredit;
  const exitYield = wide(leg.exitClaimsX36.yield);
  return {
    activePrincipal: principal / X,
    activePrincipalX36: principal,
    activeAvailable: available / X,
    activeWorking: principal / X - available / X,
    exitPrincipalX36: leg.exitPrincipalX36,
    resolvingPrincipal: leg.exitPrincipalX36 / X,
    claimableActiveYieldAsset: ((owed * elapsed) / duration + vested) / X,
    claimableExitAsset: wide(leg.exitClaimsX36.asset) / X,
    claimableExitYieldAsset: (exitYield * elapsed) / duration / X,
    claimableActiveQuote: wide(leg.activeQuoteX36) / X,
    claimableExitQuote: wide(leg.exitClaimsX36.quote) / X,
    timestamp: p.timestamp,
    vestingElapsedSeconds: elapsed,
    vestingDurationSeconds: duration,
    outstandingActiveYieldAsset: owed / X,
    outstandingExitYieldAsset: exitYield / X,
    exact: leg,
  };
}
