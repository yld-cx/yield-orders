"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useConnection } from "wagmi";
import { QUERY_TIMING } from "@yld-cx/sdk";
import {
  explainError,
  lensAbi,
  RangeClient,
  rangeNetwork,
  RangeStatus,
  type RangeMarket,
} from "@yld-cx/sdk/ethereum";
import { Button } from "@yld-cx/ui/components/ui/button";
import { Message } from "@/components/forms/financial-fields";
import { PositionId } from "@/components/positions/position-id";
import { NetworkGuard } from "@/components/wallet/wallet-connect";
import { useMarket } from "@/hooks/use-market";
import { calculatedBaseTick } from "@/lib/market-values";
import { queryKeys } from "@/lib/query-keys";
import { getSdk } from "@/lib/rpc";
import { ManageRange } from "./manage-range";
import { OpenRange } from "./open-range";
import type { RangeTokens } from "./range-amounts";
import { RangeLoading, RangePanel } from "./range-layout";
import { RangeMarketHeader } from "./range-market-header";

function assetQuote(market: RangeMarket, tokens: RangeTokens): RangeTokens {
  return market.sellDirection === 0 ? tokens : [tokens[1], tokens[0]];
}

export function RangeScreen({ market }: { market: RangeMarket }) {
  return (
    <MarketRange key={`${market.network}/${market.key}`} market={market} />
  );
}

function MarketRange({ market }: { market: RangeMarket }) {
  const [index, setIndex] = useState(0n);
  const metadata = useMarket(market.network, market.key);
  const tokens =
    metadata.market &&
    assetQuote(market, [metadata.market.token0, metadata.market.token1]);
  const connection = useConnection();
  const sdk = getSdk(market.network);
  const deployed = !!rangeNetwork(market.chainId).address;
  const owner = connection.address;
  const client = useMemo(
    () =>
      owner
        ? new RangeClient(sdk, { owner, market, positionIndex: index })
        : undefined,
    [owner, sdk, market, index],
  );
  const exists = metadata.pair.data?.[3] === true;
  const state = useQuery({
    queryKey: queryKeys.rangePosition(market.network, market.key, owner, index),
    queryFn: () => client!.read(),
    enabled: !!client && deployed && exists,
    refetchInterval: QUERY_TIMING.liveRefresh,
  });
  const position = state.isError ? undefined : state.data;
  const reference = useQuery({
    queryKey: ["range-reference", market.network, market.key],
    queryFn: () =>
      sdk.publicClient.readContract({
        address: sdk.lens,
        abi: lensAbi,
        functionName: "getReference",
        args: [market.pairId],
      }),
    enabled: exists,
  });
  const spot =
    metadata.market &&
    calculatedBaseTick(metadata.market.token0, metadata.market.token1);
  const [bid, ask, hasBid, hasAsk] = reference.data ?? [0, 0, false, false];
  const existing = hasAsk ? ask : hasBid ? bid : undefined;
  const anchor = spot ?? existing;
  const isManagement = position && position.state !== RangeStatus.Empty;
  const status =
    metadata.error || !tokens ? (
      <Message className="my-0">Could not load the Yield Market.</Message>
    ) : !exists ? (
      <Message className="my-0">
        Choose an existing weekly Yield Market.
      </Message>
    ) : state.isError ? (
      <div className="space-y-3">
        <Message>
          Could not read this Position ID. {explainError(state.error)}
        </Message>
        <Button variant="outline" onClick={() => void state.refetch()}>
          Retry
        </Button>
      </div>
    ) : null;
  const loading = metadata.isPending
    ? "Loading Yield Market…"
    : !status && client && deployed && !position
      ? "Reading position…"
      : undefined;
  const canOpen = !loading && !status && !isManagement && !!tokens;
  const marketHeader = (
    <RangeMarketHeader market={market} tokens={tokens} deployed={deployed} />
  );
  const networkGuard = owner && deployed && (
    <NetworkGuard chainId={market.chainId} />
  );

  return (
    <section
      className="mx-auto max-w-[500px] px-3 pt-8 pb-6 sm:pt-14 lg:has-[>[data-slot=range-panels]]:max-w-5xl"
      aria-label="Range"
    >
      <PositionId label="Dual Investment" index={index} onChange={setIndex} />
      {loading ? (
        <RangeLoading label={loading} networkGuard={networkGuard} />
      ) : canOpen ? (
        <OpenRange
          key={`${owner}/${index}`}
          client={client}
          tokens={tokens}
          market={market}
          anchor={anchor}
          spot={spot}
          enabled={!!position && deployed}
          refresh={() => void state.refetch()}
          marketHeader={marketHeader}
          networkGuard={networkGuard}
        />
      ) : !status && isManagement && tokens ? (
        <ManageRange
          key={`${owner}/${index}`}
          state={position}
          client={client!}
          tokens={tokens}
          refresh={() => void state.refetch()}
          marketHeader={marketHeader}
          networkGuard={networkGuard}
        />
      ) : (
        <RangePanel>
          {marketHeader}
          {status}
          {networkGuard}
        </RangePanel>
      )}
    </section>
  );
}
