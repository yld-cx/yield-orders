"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getAddress, isAddressEqual, type Address } from "viem";
import { useConnection } from "wagmi";
import { MILLISECONDS_PER_SECOND } from "@yld-cx/sdk";
import {
  canRecoverMultiply,
  MultiplyClient,
  multiplyNetwork,
  multiplyPayout,
  multiplyRecoveryProceeds,
  tokenAmount,
  type MultiplyMarket,
  type MultiplyPlan,
  type MultiplyPlay,
  type MultiplyPosition,
} from "@yld-cx/sdk/ethereum";
import { NetworkGuard } from "@/components/wallet/wallet-connect";
import { Message } from "@/components/forms/financial-fields";
import { TransactionFlow } from "@/components/transactions/transaction-flow";
import { useMarket } from "@/hooks/use-market";
import { getSdk } from "@/lib/rpc";
import { multiplyTokenFallback } from "@/lib/multiply-route";
import { shortAddress } from "@/lib/utils";
import {
  SwapRateLimitError,
  swapPriceRequest,
  swapRequest,
} from "@/lib/swap-flow";
import { queryKeys } from "@/lib/query-keys";
import {
  MULTIPLY_CUSTOM_FUNDING,
  MULTIPLY_DEFAULT_FUNDING,
  MULTIPLY_DEFAULT_SIDE,
  MULTIPLY_LIQUIDITY_REFRESH_MS,
  MULTIPLY_MIN_MULTIPLIER,
  MULTIPLY_QUOTE_DECIMALS,
  MULTIPLY_REFRESH_MS,
  MULTIPLY_TEXT,
} from "./multiply-config";
import { MultiplyHeader } from "./multiply-header";
import {
  MultiplyOpeningForm,
  type MultiplySelection,
} from "./multiply-opening-form";
import {
  MultiplyPositionView,
  MultiplyResultView,
  type MultiplyResult,
} from "./multiply-position";
import { prepareMultiplyWalletAction } from "./prepare-multiply-wallet-action";
import { useMultiplyOpening } from "./use-multiply-opening";

export function MultiplyScreen({ market }: { market: MultiplyMarket }) {
  const sdk = getSdk(market.network);
  const client = useMemo(
    () => new MultiplyClient(sdk, market, swapRequest, swapPriceRequest),
    [sdk, market],
  );
  const connection = useConnection();
  const deployment = multiplyNetwork(market.chainId);
  const onchainDeployed = !!(deployment.multiply && deployment.codeHash);
  const [now, setNow] = useState(0);
  // The client can restore a wallet before hydrating the server-rendered switch.
  const realOwner = now ? connection.address : undefined;
  const [simulationOwner, setSimulationOwner] = useState<Address>();
  const walletOwner = realOwner === simulationOwner ? undefined : realOwner;
  const virtual = !walletOwner;
  const [quoteOwner, setQuoteOwner] = useState<Address>();
  const [selection, setSelection] = useState<MultiplySelection>({
    side: MULTIPLY_DEFAULT_SIDE,
    preset: MULTIPLY_DEFAULT_FUNDING,
    custom: String(MULTIPLY_CUSTOM_FUNDING),
    multiplier: MULTIPLY_MIN_MULTIPLIER,
  });
  const { preset, custom, multiplier, side: selectedSide } = selection;
  const [lock, setLock] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [play, setPlay] = useState<MultiplyPlay>();
  const [playResult, setPlayResult] = useState<MultiplyResult>();
  const [completed, setCompleted] = useState<{
    owner: Address;
    result: MultiplyResult;
  }>();
  const [correction, setCorrection] = useState<{
    owner: Address;
    nonce: bigint;
    position: MultiplyPosition;
  }>();
  useEffect(() => {
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    const owner = getAddress(
      `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
    );
    const first = setTimeout(() => {
      setQuoteOwner(owner);
      setNow(Math.floor(Date.now() / MILLISECONDS_PER_SECOND));
    }, 0);
    const timer = setInterval(
      () => setNow(Math.floor(Date.now() / MILLISECONDS_PER_SECOND)),
      MILLISECONDS_PER_SECOND,
    );
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [market.chainId, market.key]);

  const marketRead = useMarket(market.network, market.key);
  const metadata = marketRead.market;
  const token =
    metadata &&
    (isAddressEqual(metadata.token0.address as Address, market.token)
      ? metadata.token0
      : metadata.token1);
  const quote =
    metadata &&
    (isAddressEqual(metadata.token0.address as Address, market.quoteToken)
      ? metadata.token0
      : metadata.token1);
  const symbol = token?.symbol || multiplyTokenFallback(market);
  const tokenLabel = symbol ?? shortAddress(market.token);
  const loadingSymbol = !symbol && marketRead.isPending;
  const tokens = {
    token: { symbol: tokenLabel, decimals: token?.decimals ?? 0 },
    quote: {
      symbol: deployment.usdSymbol,
      decimals: quote?.decimals ?? MULTIPLY_QUOTE_DECIMALS,
    },
  };
  const fundingInput =
    preset === MULTIPLY_CUSTOM_FUNDING ? custom : String(preset);
  let funding: bigint | undefined;
  try {
    funding = /^0(?:\.0+)?$/.test(fundingInput)
      ? 0n
      : tokenAmount(fundingInput, tokens.quote.decimals);
  } catch {}
  const state = useQuery({
    queryKey: queryKeys.multiplyPosition(market, walletOwner),
    queryFn: () => client.readMultiply(walletOwner!),
    enabled: !!walletOwner && !lock,
    retry: false,
    staleTime: MULTIPLY_REFRESH_MS,
    refetchInterval: (query) =>
      query.state.data?.valid
        ? MULTIPLY_REFRESH_MS
        : MULTIPLY_LIQUIDITY_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
  const positionRead = walletOwner ? state.data : undefined;
  const invalid = !!positionRead?.rentals.length && !positionRead.valid;
  const active = positionRead?.valid ? positionRead : undefined;
  const recovery =
    positionRead && canRecoverMultiply(positionRead) ? positionRead : undefined;
  const pendingCorrection =
    correction &&
    correction.owner === walletOwner &&
    (!positionRead || (positionRead.nonce <= correction.nonce && !recovery))
      ? correction
      : undefined;
  const practice = virtual ? play : undefined;
  const result = virtual
    ? playResult
    : completed?.owner === walletOwner
      ? completed?.result
      : undefined;
  const opening =
    !invalid &&
    !active &&
    !recovery &&
    !pendingCorrection &&
    !practice &&
    !result;
  const preparedOpening = useMultiplyOpening({
    client,
    marketRead,
    walletOwner,
    quoteOwner,
    positionRead,
    accountPending: state.isPending,
    accountError: state.isError,
    funding,
    multiplier,
    side: selectedSide,
    opening,
    onchainDeployed,
    lock,
  });
  if (multiplier !== preparedOpening.multiplier)
    setSelection({ ...selection, multiplier: preparedOpening.multiplier });
  const closeValue = useQuery({
    queryKey: queryKeys.multiplyClose(
      market,
      walletOwner,
      active?.position.index,
      active?.block.number,
    ),
    queryFn: () => client.simulateClose(walletOwner!, active),
    enabled: !!walletOwner && !!active && !lock && !state.isError,
    placeholderData: (previous) =>
      previous &&
      active &&
      previous.state.owner === walletOwner &&
      previous.state.position.index === active.position.index
        ? previous
        : undefined,
    staleTime: Infinity,
    gcTime: MULTIPLY_REFRESH_MS * 2,
    retry: false,
  });
  const stale =
    !closeValue.isPlaceholderData &&
    now * MILLISECONDS_PER_SECOND - closeValue.dataUpdatedAt >
      MULTIPLY_REFRESH_MS * 3;
  const live =
    !closeValue.isError &&
    !state.isError &&
    (!stale || state.isFetching || closeValue.isFetching)
      ? closeValue.data
      : undefined;
  const playValue = useQuery({
    queryKey: queryKeys.multiplyPlay(market, quoteOwner, practice?.startedAt),
    queryFn: ({ signal }) => client.markPlay(practice!, signal),
    enabled: !!practice,
    staleTime: MULTIPLY_REFRESH_MS,
    refetchInterval: (query) => {
      if (!practice || query.state.data?.settled) return false;
      const error = query.state.error;
      if (error instanceof SwapRateLimitError)
        return Math.max(MULTIPLY_REFRESH_MS, error.retryAfter);
      return MULTIPLY_REFRESH_MS;
    },
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const mark =
    !playValue.isError &&
    (playValue.data?.settled ||
      playValue.isFetching ||
      now * MILLISECONDS_PER_SECOND - playValue.dataUpdatedAt <=
        MULTIPLY_REFRESH_MS * 3)
      ? playValue.data
      : undefined;

  function walletAction(plan: MultiplyPlan) {
    const { state: snapshot } = plan;
    return prepareMultiplyWalletAction(client, plan, tokens, (receipt) => {
      void state.refetch();
      if (plan.kind === "open") {
        const confirmed = client.confirmOpen(plan, receipt);
        if (confirmed.needsCorrection)
          setCorrection({
            owner: snapshot.owner,
            nonce: snapshot.nonce + 1n,
            position: confirmed.position,
          });
      } else if (plan.kind === "recover") {
        const proceeds = multiplyRecoveryProceeds(receipt, plan);
        setCompleted({
          owner: snapshot.owner,
          result: { side: null, ...proceeds },
        });
      } else {
        const returned = multiplyPayout(
          receipt,
          plan.address,
          snapshot.account,
          snapshot.owner,
        );
        const confirmed = {
          side: snapshot.side,
          amount: snapshot.position.amount,
          returned,
        };
        setCompleted({ owner: snapshot.owner, result: confirmed });
        void client
          .readClosingBalances(snapshot.owner, receipt.blockNumber)
          .then(({ tokenBalance, usdcBalance }) => {
            setCompleted((current) =>
              current?.result === confirmed
                ? {
                    owner: snapshot.owner,
                    result: {
                      ...confirmed,
                      remainingToken: tokenBalance,
                      remainingUSD: usdcBalance,
                    },
                  }
                : current,
            );
          })
          .catch(() => undefined);
      }
    });
  }

  async function prepareCorrection() {
    if (!pendingCorrection) throw new Error(MULTIPLY_TEXT.position.invalid);
    const { owner, position, nonce } = pendingCorrection;
    const submission = await client.preparePositionCorrection(
      owner,
      position,
      nonce,
    );
    return {
      ...submission,
      kind: "prepared-wallet" as const,
      owner,
      details: [],
      explanation: "Save the rental ID confirmed by the opening transaction.",
      onReceipt: () => {
        setCorrection(undefined);
        void state.refetch();
      },
    };
  }

  async function prepareClose() {
    if (!walletOwner) throw new Error(MULTIPLY_TEXT.position.walletUnavailable);
    setLock(true);
    try {
      return await walletAction(await client.prepareClose(walletOwner));
    } finally {
      setLock(false);
    }
  }

  function closeSimulation() {
    if (!practice || !mark) return;
    setPlayResult({
      side: practice.side,
      amount: practice.position.amount,
      returned: mark.returned,
      remainingToken: mark.remainingToken,
      simulated: true,
    });
    setPlay(undefined);
  }

  function playAgain() {
    setCompleted(undefined);
    setPlayResult(undefined);
    setSelection((current) => ({
      ...current,
      preset: MULTIPLY_DEFAULT_FUNDING,
      multiplier: MULTIPLY_MIN_MULTIPLIER,
    }));
  }

  const position = active?.position ?? recovery?.position ?? practice?.position;
  const side = active?.side ?? practice?.side ?? result?.side;
  const valuation = practice
    ? {
        pnl: mark?.pnl,
        remainingToken: mark?.remainingToken,
        refreshing: playValue.isFetching,
        unavailable: playValue.isError,
        lastRefreshAt: playValue.dataUpdatedAt,
        settled: mark?.settled,
      }
    : {
        pnl: live?.kind === "close" ? live.pnl : undefined,
        remainingToken:
          recovery?.tokenBalance ?? live?.simulation.remainingToken,
        remainingUSD: recovery?.usdcBalance ?? live?.simulation.remainingUSD,
        refreshing: state.isFetching || closeValue.isFetching,
        unavailable: state.isError || closeValue.isError,
        lastRefreshAt: state.dataUpdatedAt,
      };

  return (
    <section
      className="mx-auto max-w-[470px] pt-8 pb-4 sm:pt-14"
      aria-label={MULTIPLY_TEXT.title}
    >
      <div className="space-y-7 rounded-3xl border border-white/10 bg-linear-to-b from-emerald-950/25 to-card px-5 py-7 text-center shadow-xl sm:px-8 sm:py-9">
        <MultiplyHeader
          market={market}
          tokenSymbol={tokens.token.symbol}
          quoteSymbol={tokens.quote.symbol}
          side={side}
          loadingSymbol={loadingSymbol}
          shareable={!invalid && (opening || !!result || !!position)}
          onFeedback={setFeedback}
        />
        {pendingCorrection && (
          <TransactionFlow
            network={market.network}
            label={MULTIPLY_TEXT.position.correctMetadata}
            showNetworkGuard={false}
            prepare={prepareCorrection}
          />
        )}
        {invalid ? (
          <p className="py-9 text-sm text-muted-foreground">
            {MULTIPLY_TEXT.position.invalid}
          </p>
        ) : result ? (
          <MultiplyResultView
            result={result}
            tokens={tokens}
            onPlayAgain={playAgain}
          />
        ) : position ? (
          <MultiplyPositionView
            network={market.network}
            position={position}
            tokens={tokens}
            maturity={active?.maturity ?? practice?.maturity}
            now={now}
            locked={lock}
            valuation={valuation}
            recovery={!!recovery}
            close={
              practice
                ? {
                    mode: "simulation",
                    disabled: !mark,
                    close: closeSimulation,
                  }
                : {
                    mode: "onchain",
                    prepare: prepareClose,
                    returnAmount: recovery
                      ? undefined
                      : live?.simulation.returnAmount,
                  }
            }
          />
        ) : pendingCorrection ? null : (
          <MultiplyOpeningForm
            market={market}
            quote={tokens.quote}
            selection={selection}
            opening={preparedOpening}
            onchain={!virtual}
            onchainDeployed={onchainDeployed}
            locked={lock}
            now={now}
            accountError={walletOwner && state.isError ? state.error : null}
            onSelectionChange={(next) => {
              setSelection(next);
              setFeedback("");
            }}
            onModeChange={(checked) => {
              setSimulationOwner(checked ? undefined : realOwner);
              setFeedback("");
            }}
            onOpenSimulation={(prepared) =>
              setPlay({ ...prepared, startedAt: Date.now() })
            }
            prepareOnchain={walletAction}
          />
        )}
        {!invalid && feedback && <Message>{feedback}</Message>}
        {(!invalid || pendingCorrection) && walletOwner && (
          <NetworkGuard chainId={market.chainId} />
        )}
      </div>
    </section>
  );
}
