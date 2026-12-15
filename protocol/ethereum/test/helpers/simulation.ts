import { decodeFunctionResult, encodeFunctionData, maxUint256, zeroAddress } from "viem";
import { repayment, swapped } from "./results.js";
import { directionalEarn, tickAmounts } from "./positions.js";
import { wide, X } from "../reference.js";

// Simulate real Core entry points, keeping transaction-state assertions distinct from Lens previews.
export function withSimulatedActions(
  market: any,
  client: any,
  abi: any,
  supplier: `0x${string}`,
  taker: `0x${string}`,
): any {
  const simulate = async (functionName: string, args: readonly unknown[], account: `0x${string}`) =>
    (await client.simulateContract({ address: market.address, abi, functionName, args, account })).result;
  const batch = async (calls: { functionName: string; args: readonly unknown[] }[], account: `0x${string}`) => {
    const data = calls.map((c) => encodeFunctionData({ abi, functionName: c.functionName, args: c.args }));
    const result = (await simulate("multicall", [data], account)) as `0x${string}`[];
    return result.map((bytes, i) =>
      decodeFunctionResult({ abi, functionName: calls[i].functionName, data: bytes }),
    ) as any[];
  };
  const tickAfterSettlement = async (id: bigint, account: `0x${string}`) => {
    if (!(await market.read.pendingSettlement([id]))) return market.read.getTick([id]);
    const [, tick] = await batch(
      [
        { functionName: "settle", args: [id] },
        { functionName: "getTick", args: [id] },
      ],
      account,
    );
    return tick;
  };
  const splitLinked = (amount: bigint, tick: any) => {
    const linked = BigInt(tick.linkedPrincipalX36);
    return linked === 0n ? 0n : (amount * linked) / (BigInt(tick.regularPrincipalX36) + linked);
  };
  const previews: Record<string, (...args: any[]) => Promise<any>> = {
    previewSupply: async ([id, amount], options) => {
      const owner = options?.account?.address ?? supplier;
      const [, position, tick] = await batch(
        [
          { functionName: "supply", args: [id, amount, false, 0n, maxUint256, zeroAddress] },
          { functionName: "getEarnPosition", args: [owner, id, false] },
          { functionName: "getTick", args: [id] },
        ],
        owner,
      );
      return { resultingActivePrincipal: position.legs[0].principalX36 / X, marketAvailable: tick.availableSupply };
    },
    previewWithdraw: async ([id, owner, amount]) => {
      const pending = await market.read.pendingSettlement([id]);
      const state = await batch(
        [
          ...(pending ? [{ functionName: "settle", args: [id] }] : []),
          { functionName: "getEarnPosition", args: [owner, id, false] },
          { functionName: "getTick", args: [id] },
        ],
        owner,
      );
      const [p, t] = state.slice(pending ? 1 : 0);
      const result = await simulate("withdraw", [id, amount, false, 0n, 0n, maxUint256], owner);
      const provider = BigInt(p.legs[0].principalX36);
      const requested = amount > provider / X ? provider : amount * X;
      const active = BigInt(t.regularPrincipalX36) + BigInt(t.linkedPrincipalX36);
      const available = (requested * BigInt(t.availableX36)) / active;
      const yieldAssetOut = BigInt(result[0]) - available / X;
      const term = BigInt(t.durationDays) * 86400n;
      const elapsed = BigInt((await client.getBlock()).timestamp) - BigInt(p.timestamp);
      const attributed = (wide(p.legs[0].outstandingYield) * requested) / provider;
      const vested = (attributed * (elapsed < term ? elapsed : term)) / term;
      return {
        providerPrincipal: provider / X,
        principalAmount: requested / X,
        availableAssetOut: available / X,
        workingToExit: (requested - available) / X,
        workingToExitX36: requested - available,
        yieldAssetOut,
        unvestedYield: (attributed - vested) / X,
        resolvingPrincipal: (BigInt(p.legs[0].exitPrincipalX36) + requested - available) / X,
      };
    },
    previewUse: async ([id, amount]) => {
      const positionId = await market.read.nextPositionId();
      const [, position, tick] = await batch(
        [
          { functionName: "use", args: [id, amount, maxUint256, maxUint256, zeroAddress] },
          { functionName: "getPosition", args: [positionId] },
          { functionName: "getTick", args: [id] },
        ],
        taker,
      );
      const { activeWorkingX36, activePrincipalX36 } = tickAmounts(tick);
      return {
        ...position,
        activeUtilizationBeforeX128: ((activeWorkingX36 - BigInt(amount) * X) * (1n << 128n)) / activePrincipalX36,
        activeUtilizationAfterX128: (activeWorkingX36 * (1n << 128n)) / activePrincipalX36,
      };
    },
    previewRepay: async ([id]) => {
      const position = await market.read.getPosition([id]);
      const [assetPaid] = await simulate("repay", [id, maxUint256, maxUint256], position.user);
      const current = await market.read.getTick([position.tickId]);
      const tick =
        position.tickSeq === current.settleCursor ? current : await tickAfterSettlement(position.tickId, position.user);
      const grossYieldAsset = BigInt(assetPaid) - BigInt(position.assetAmount);
      const yieldFeeAsset = grossYieldAsset / 100n;
      const fill = BigInt(position.assetAmount) * X;
      const exitFillX36 = fill < tick.exitWorkingX36 ? fill : BigInt(tick.exitWorkingX36);
      const funded = (grossYieldAsset - yieldFeeAsset) * X;
      const exit = (funded * exitFillX36) / fill;
      const linked = splitLinked(funded - exit, tick);
      return repayment(
        {
          grossYieldAsset,
          yieldFeeAsset,
          exitFillX36,
          fundedYieldX36: { exit, regular: funded - exit - linked, linked },
        },
        position,
        id,
      );
    },
    previewSwap: async ([id, amount]: [bigint, bigint]) => {
      const [quoteIn, assetOut] = await simulate("swap", [id, amount, maxUint256, 0n, maxUint256, zeroAddress], taker);
      const tick = await tickAfterSettlement(id, taker);
      const fill = amount * X;
      const linkedFill = splitLinked(fill, tick);
      const gross = BigInt(quoteIn) * X;
      const linked = (gross * linkedFill + fill - 1n) / fill;
      const regular = gross - linked;
      const fees = { regular: regular / (1_000n * X), linked: linked / (10_000n * X), exit: 0n };
      return swapped({
        quoteIn,
        assetOut,
        takerFee: amount - BigInt(assetOut),
        conversion: {
          fillX36: { regular: fill - linkedFill, linked: linkedFill, exit: 0n },
          proceedsX36: { regular: regular - fees.regular * X, linked: linked - fees.linked * X, exit: 0n },
          fees,
        },
      });
    },
    previewCollect: async ([id, owner]) => {
      const position = await directionalEarn(market, client, owner, id);
      const [assetOut, quoteOut] = await simulate("collect", [id, false], owner);
      return {
        exitAsset: position.claimableExitAsset,
        exitYieldAsset: position.claimableExitYieldAsset,
        activeYieldAsset: position.claimableActiveYieldAsset,
        exitQuote: position.claimableExitQuote,
        activeQuote: position.claimableActiveQuote,
        totalAssetOut: assetOut,
        totalQuoteOut: quoteOut,
      };
    },
  };
  return new Proxy(market, {
    get(target, key) {
      return key === "simulate" ? previews : target[key];
    },
  });
}
