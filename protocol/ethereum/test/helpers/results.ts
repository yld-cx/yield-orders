import { wide, X } from "../reference.js";

export function withdrawal(event: any) {
  const availableAssetOut = (BigInt(event.assetPrincipalX36) - BigInt(event.assetExitX36)) / X;
  return {
    ...event,
    principalAmount: event.assetPrincipalX36 / X,
    workingToExit: event.assetExitX36 / X,
    availableAssetOut,
    yieldAssetOut: BigInt(event.assetOut) - availableAssetOut,
    unvestedYieldX36: wide(event.assetForfeitedX36),
    unvestedYield: wide(event.assetForfeitedX36) / X,
  };
}

export function repayment(result: any, position: any, id: bigint) {
  return {
    ...result,
    positionId: id,
    tickId: position.tickId,
    tickSeq: position.tickSeq,
    assetPrincipal: position.assetAmount,
    totalAssetIn: position.assetAmount + result.grossYieldAsset,
    exitFill: result.exitFillX36 / X,
    activeReturn: (position.assetAmount * X - result.exitFillX36) / X,
    exitYieldAsset: result.fundedYieldX36.exit / X,
    activeYieldAsset: (result.fundedYieldX36.regular + result.fundedYieldX36.linked) / X,
    quotePrincipalUnlocked: position.quotePrincipal,
  };
}

export function swapped(result: any) {
  return {
    ...result,
    quotePrincipal: result.quoteIn,
    netAssetOut: result.assetOut,
    regularMakerFee: result.conversion.fees.regular,
    providerSwapProceeds: result.conversion.proceedsX36.regular / X,
  };
}
