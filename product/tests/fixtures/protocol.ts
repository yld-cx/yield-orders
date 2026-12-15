import { UNIT, type ProviderPosition, type TickState } from "@yld-cx/sdk";

export const wideZero = { hi: 0n, lo: 0n };
export const emptyLeg: ProviderPosition["legs"][number] = {
  tickId: 1n,
  principalX36: 0n,
  exitPrincipalX36: 0n,
  exitClaimsX36: { asset: wideZero, yield: wideZero, quote: wideZero },
  activeQuoteX36: wideZero,
  outstandingYield: wideZero,
  vestedCredit: 0n,
};

export function providerFixture(
  principal = 0n,
  leg: Partial<typeof emptyLeg> = {},
): ProviderPosition {
  return {
    shares: 0n,
    timestamp: 0n,
    legs: [{ ...emptyLeg, principalX36: principal * UNIT, ...leg }],
  };
}

export function tickFixture(
  overrides: Pick<TickState, "asset" | "quote"> & Partial<TickState>,
): TickState {
  const availableSupply = overrides.availableSupply ?? 0n;
  const workingSupply = overrides.workingSupply ?? 0n;
  const exitWorkingX36 = overrides.exitWorkingX36 ?? 0n;
  const availableX36 = overrides.availableX36 ?? availableSupply * UNIT;
  const linkedPrincipalX36 = overrides.linkedPrincipalX36 ?? 0n;
  return {
    durationDays: 7n,
    priceX128: 1n << 128n,
    pairId: 1n,
    direction: 0,
    priceTick: 0,
    settleCursor: 0n,
    totalShares: 0n,
    regularPrincipalX36:
      availableX36 + workingSupply * UNIT - exitWorkingX36 - linkedPrincipalX36,
    availableSupply,
    workingSupply,
    exitWorkingX36,
    availableX36,
    linkedPrincipalX36,
    ...overrides,
  };
}
