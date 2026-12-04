import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import {
  multiplyCapacity,
  MultiplyLiquidityError,
  type MultiplyClient,
  type MultiplyOpen,
  type MultiplyPlay,
  type MultiplySide,
  type MultiplyState,
} from "@yld-cx/sdk/ethereum";
import type { useMarket } from "@/hooks/use-market";
import type { MarketReference } from "@/lib/market-reference";
import { calculatedBaseTick } from "@/lib/market-values";
import { queryKeys } from "@/lib/query-keys";
import {
  MULTIPLY_LIQUIDITY_REFRESH_MS,
  MULTIPLY_MIN_MULTIPLIER,
  MULTIPLY_SELECTION_DELAY_MS,
  MULTIPLY_TEXT,
} from "./multiply-config";

type PreparedOpening =
  | { mode: "simulation"; play: MultiplyPlay }
  | { mode: "onchain"; plan: MultiplyOpen };

export function useMultiplyOpening({
  client,
  marketRead,
  walletOwner,
  quoteOwner,
  positionRead,
  accountPending,
  accountError,
  funding,
  multiplier: requestedMultiplier,
  side,
  opening,
  onchainDeployed,
  lock,
}: {
  client: MultiplyClient;
  marketRead: ReturnType<typeof useMarket>;
  walletOwner?: Address;
  quoteOwner?: Address;
  positionRead?: MultiplyState;
  accountPending: boolean;
  accountError: boolean;
  funding?: bigint;
  multiplier: number;
  side: MultiplySide;
  opening: boolean;
  onchainDeployed: boolean;
  lock: boolean;
}) {
  const { market } = client;
  const metadata = marketRead.market;
  const virtual = !walletOwner;
  const amount = funding ?? 0n;
  const hasAccountCapital =
    !!positionRead &&
    (positionRead.usdcBalance > 0n || positionRead.tokenBalance > 0n);
  const pairExists = !!marketRead.pair.data?.[3];
  const pairMissing = marketRead.pair.isSuccess && !pairExists;
  const localTick =
    metadata &&
    calculatedBaseTick(metadata.token0, metadata.token1, metadata.stepTicks);
  const price = useQuery({
    queryKey: queryKeys.reference(market.network, market.key),
    queryFn: async ({ signal }): Promise<MarketReference> => {
      const [tokenA, tokenB] = market.key.split(":");
      const params = new URLSearchParams({
        chainId: String(market.chainId),
        tokenA,
        tokenB,
      });
      const response = await fetch(`/api/market-price?${params}`, { signal });
      if (!response.ok) throw new Error(MULTIPLY_TEXT.market.priceUnavailable);
      return response.json();
    },
    enabled:
      opening &&
      onchainDeployed &&
      pairExists &&
      !!metadata &&
      localTick === undefined,
    retry: false,
    staleTime: MULTIPLY_LIQUIDITY_REFRESH_MS,
  });
  const reference = price.data;
  const pricePending =
    pairExists && !!metadata && localTick === undefined && price.isPending;
  const discovery = metadata && {
    baseTick: localTick ?? reference?.baseTick ?? metadata.baseTick,
    stepTicks: metadata.stepTicks,
  };
  const liquidity = useQuery({
    queryKey: queryKeys.multiplyLiquidity(
      market,
      side,
      discovery?.baseTick,
      discovery?.stepTicks,
    ),
    queryFn: ({ signal }) => client.discoverRentals(discovery!, side, signal),
    enabled:
      opening &&
      onchainDeployed &&
      !!discovery &&
      pairExists &&
      !pricePending &&
      !lock,
    staleTime: MULTIPLY_LIQUIDITY_REFRESH_MS,
    refetchInterval: MULTIPLY_LIQUIDITY_REFRESH_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const availableMultiplier = liquidity.data
    ? multiplyCapacity(market, liquidity.data, side, amount, positionRead)
    : 0;
  const maxMultiplier = Math.max(MULTIPLY_MIN_MULTIPLIER, availableMultiplier);
  const capacityReady =
    pairMissing ||
    (!!liquidity.data &&
      !liquidity.isError &&
      (!walletOwner || !!positionRead));
  const multiplier = capacityReady
    ? Math.min(requestedMultiplier, maxMultiplier)
    : requestedMultiplier;
  const [settledSelection, setSettledSelection] = useState({
    side,
    funding,
    multiplier,
  });
  useEffect(() => {
    const timer = setTimeout(
      () => setSettledSelection({ side, funding, multiplier }),
      MULTIPLY_SELECTION_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [side, funding, multiplier]);
  const selectionSettled =
    settledSelection.side === side &&
    settledSelection.funding === funding &&
    settledSelection.multiplier === multiplier;
  const owner = walletOwner ?? quoteOwner;
  const selectionReady =
    !!owner &&
    onchainDeployed &&
    (pairMissing || (!!liquidity.data && !liquidity.isError)) &&
    funding !== undefined &&
    (amount > 0n || hasAccountCapital) &&
    !pricePending &&
    !!discovery &&
    (!walletOwner || (!!positionRead && !accountError));
  const loadingLiquidity =
    onchainDeployed &&
    (marketRead.isPending ||
      (!!walletOwner && accountPending) ||
      (!!discovery &&
        pairExists &&
        (pricePending || (!liquidity.data && liquidity.isPending))));
  const hasCapacity = !!liquidity.data && availableMultiplier >= multiplier;
  const preparation = useQuery({
    queryKey: queryKeys.multiplyOpening(
      market,
      owner,
      side,
      funding,
      multiplier,
      liquidity.data?.block.number,
      positionRead?.block.number,
    ),
    queryFn: async ({ signal }): Promise<PreparedOpening> => {
      const input = { owner: owner!, amount, multiplier, side };
      if (virtual)
        return {
          mode: "simulation",
          play: await client.openPlay(input, liquidity.data!, signal),
        };
      return {
        mode: "onchain",
        plan: await client.prepareOpen(input, discovery!, {
          snapshot: liquidity.data!,
          signal,
        }),
      };
    },
    enabled:
      opening && selectionReady && selectionSettled && !lock && hasCapacity,
    staleTime: MULTIPLY_LIQUIDITY_REFRESH_MS,
    gcTime: MULTIPLY_LIQUIDITY_REFRESH_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const preparing =
    selectionReady &&
    hasCapacity &&
    (!selectionSettled || preparation.isPending || preparation.isFetching);
  const missingRoute = preparation.error instanceof MultiplyLiquidityError;
  const noLiquidity =
    selectionReady && !preparing && (!hasCapacity || missingRoute);
  const liquidityStatus =
    loadingLiquidity || preparing
      ? "loading"
      : noLiquidity
        ? "missing"
        : liquidity.isError || marketRead.error
          ? "unknown"
          : availableMultiplier >= MULTIPLY_MIN_MULTIPLIER
            ? "available"
            : undefined;
  const targetSize =
    funding === undefined || positionRead?.tokenBalance
      ? undefined
      : (funding + (positionRead?.usdcBalance ?? 0n)) * BigInt(multiplier);
  return {
    multiplier,
    maxMultiplier,
    liquidityStatus,
    targetSize,
    prepared: preparation.data,
    ready:
      selectionReady &&
      selectionSettled &&
      !lock &&
      hasCapacity &&
      !preparation.isFetching &&
      !preparation.isError &&
      !!preparation.data,
    error: missingRoute ? null : preparation.error,
  } as const;
}
