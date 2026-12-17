"use client";

import { PRODUCT_MARKET } from "@yld-cx/sdk";
import { canonicalPair } from "@yld-cx/sdk/registry";
import {
  explainError,
  getNetwork,
  type NetworkSlug,
} from "@yld-cx/sdk/ethereum";
import { Badge } from "@yld-cx/ui/components/ui/badge";
import { Button } from "@yld-cx/ui/components/ui/button";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownUp } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { isAddress, type Address } from "viem";
import { Message } from "@/components/forms/financial-fields";
import LoadingScreen from "@/components/layout/loading-screen";
import { TransactionFlow } from "@/components/transactions/transaction-flow";
import { useToken } from "@/hooks/use-market";
import { queryKeys } from "@/lib/query-keys";
import { getSdk } from "@/lib/rpc";
import { TokenSelector } from "./token-selector";

export function MarketPairForm({
  network,
  initialTokenA = "",
  initialTokenB = "",
  actionLabel = "View Market →",
  viewMarketHref,
  onNavigate,
}: {
  network: NetworkSlug;
  initialTokenA?: string;
  initialTokenB?: string;
  actionLabel?: string;
  viewMarketHref?: (marketKey: string) => string;
  onNavigate?: () => void;
}) {
  const { id, name } = getNetwork(network);
  const router = useRouter();
  const [a, setA] = useState(initialTokenA);
  const [b, setB] = useState(initialTokenB);
  let key = "",
    validation = "";
  if (a && b) {
    try {
      key = canonicalPair(id, a, b).join(":");
    } catch (e) {
      validation = explainError(e);
    }
  }
  const query = useQuery({
    queryKey: queryKeys.pair(network, key),
    queryFn: () => getSdk(network).getPair(a as Address, b as Address),
    enabled: !!key,
  });
  const tokenA = useToken(network, a, isAddress(a, { strict: false })),
    tokenB = useToken(network, b, isAddress(b, { strict: false }));
  const path = `/market/${network}/${key}`;
  const href = viewMarketHref?.(key) ?? path;
  return (
    <div className="space-y-4">
      <div className="my-4 flex flex-wrap items-center justify-between gap-4">
        <h2>Choose your tokens</h2>
        <Badge>{name}</Badge>
      </div>
      <TokenSelector
        label="Token A"
        network={network}
        value={a}
        onChange={setA}
        token={tokenA.data}
      />
      {tokenA.error && <Message error>{explainError(tokenA.error)}</Message>}
      <Button
        variant="outline"
        size="icon"
        className="self-center m-0!"
        aria-label="Swap Token A and Token B"
        onClick={() => {
          setA(b);
          setB(a);
        }}
      >
        <ArrowDownUp aria-hidden="true" />
      </Button>
      <TokenSelector
        label="Token B"
        network={network}
        value={b}
        onChange={setB}
        token={tokenB.data}
      />
      {tokenB.error && <Message error>{explainError(tokenB.error)}</Message>}
      {validation && <Message>{validation}</Message>}
      {key && (
        <div className="min-h-40" aria-busy={query.isLoading}>
          {query.isLoading && (
            <LoadingScreen
              className="min-h-40 [&_svg]:size-16"
              label="Checking market…"
            />
          )}
          {query.isError && (
            <Message error>{explainError(query.error)}</Message>
          )}
          {query.data &&
            key &&
            (query.data[3] ? (
              <>
                <Message>
                  <strong>Market found</strong>
                  <br />
                  {tokenA.data?.symbol ?? "Token A"} /{" "}
                  {tokenB.data?.symbol ?? "Token B"} already exists on {name}.
                </Message>
                <Button
                  className="w-full"
                  render={<Link href={href} />}
                  onClick={onNavigate}
                  nativeButton={false}
                >
                  {actionLabel}
                </Button>
              </>
            ) : (
              <>
                <Message>New market · Ready to create</Message>
                <TransactionFlow
                  key={`${network}/${key}`}
                  network={network}
                  label="Preview Create Market"
                  disabled={
                    !tokenA.data ||
                    !tokenB.data ||
                    !!tokenA.error ||
                    !!tokenB.error
                  }
                  prepare={async () => ({
                    kind: "createPair",
                    stepTicks: PRODUCT_MARKET.stepTicks,
                    durationDays: PRODUCT_MARKET.duration,
                    tokenA: a as Address,
                    tokenB: b as Address,
                  })}
                  onSuccess={() => {
                    onNavigate?.();
                    router.push(href);
                  }}
                />
                <Button
                  className="mt-4 w-full"
                  variant="outline"
                  render={<Link href={path} />}
                  nativeButton={false}
                >
                  Preview Market →
                </Button>
              </>
            ))}
        </div>
      )}
    </div>
  );
}
