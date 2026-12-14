"use client";

import {
  configureWalletClient,
  rawTransactionData,
} from "@yld-cx/sdk/ethereum";
import { useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useConnection, useWalletClient } from "wagmi";
import {
  decodeFunctionResult,
  InsufficientFundsError,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  isAddress,
  isAddressEqual,
  parseEventLogs,
  publicActions,
  toEventSelector,
  zeroAddress,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import {
  agentWalletLimit,
  assertSafeExecution,
  assertSafeExecutionResult,
  deployAgentWallet,
  discoverAgentWallets,
  readSafeAgentSigner,
  safeDeployment,
  safeEntryPointDeposit,
  safeNativeDeposit,
  safeFactoryAbi,
  safeOwnerChange,
  safeOwnerExecution,
  safeWalletFunds,
  safeWithdrawDeposit,
  verifySafeDeployment,
  type AgentWallet,
  type SafeCall,
} from "@yld-cx/sdk/safe";
import { entryPoint07Abi } from "viem/account-abstraction";
import { explainError, getNetwork, tokenAmount } from "@yld-cx/sdk/ethereum";
import { Bot, ExternalLink, Plus, ShieldCheck } from "lucide-react";
import { Button } from "@yld-cx/ui/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@yld-cx/ui/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@yld-cx/ui/components/ui/dialog";
import { Badge } from "@yld-cx/ui/components/ui/badge";
import { AmountInput, Message } from "@/components/forms/financial-fields";
import { TokenSelector } from "@/components/markets/token-selector";
import {
  NetworkGuard,
  WalletSignInCard,
} from "@/components/wallet/wallet-connect";
import { WalletCopyButton } from "@/components/wallet/wallet-copy-button";
import { useNetwork } from "@/components/layout/providers";
import { useToken } from "@/hooks/use-market";
import { getSdk } from "@/lib/rpc";
import { queryKeys } from "@/lib/query-keys";
import { shortAddress } from "@/lib/utils";
import {
  agentMcpUrl,
  requestAgentSigner,
  requireMainOwner,
} from "@/lib/agent-wallets";

const PAGE_SIZE = 10;
const safeExecutionFailure = toEventSelector(
  "ExecutionFailure(bytes32,uint256)",
);
type Network = ReturnType<typeof getNetwork>;
type Action =
  | "Create Agent Wallet"
  | "Deposit"
  | "Withdraw"
  | "Connect Agent"
  | "Replace"
  | "Revoke";
type ActionResult = { created?: boolean; address?: Address; secret?: string };

function AgentWalletsHeading() {
  return (
    <div className="space-y-1">
      <h1 className="flex items-center gap-2 text-2xl font-semibold">
        <Bot className="size-6 shrink-0" aria-hidden="true" />
        Agent Wallets
      </h1>
      <p className="text-sm font-semibold text-muted-foreground">
        Ask your agent to get started with yld.cx
      </p>
    </div>
  );
}

export function AgentsScreen() {
  const { address, chainId, connector } = useConnection();
  const { network: selectedNetwork } = useNetwork();
  const network = getNetwork(selectedNetwork);
  return (
    <section className="mx-auto max-w-3xl space-y-5 pt-8">
      {address && connector && chainId === network.chain.id ? (
        <AgentWallets
          key={`${network.id}/${connector.uid}/${address}`}
          main={address}
          network={network}
        />
      ) : (
        <>
          <AgentWalletsHeading />
          {address && connector ? (
            <NetworkGuard chainId={network.chain.id} />
          ) : (
            <WalletSignInCard
              message={`Sign in to manage Agent Wallets on ${network.name}`}
            />
          )}
        </>
      )}
    </section>
  );
}

function AgentWallets({ main, network }: { main: Address; network: Network }) {
  const rpc = getSdk(network.slug).publicClient;
  const [creation, setCreation] = useState<AgentWallet>();
  const [message, setMessage] = useState<string>();
  const [requestedPage, setPage] = useState(1);
  const accounts = useQuery({
    queryKey: queryKeys.agentWallets(network.slug, main),
    queryFn: () =>
      discoverAgentWallets(rpc, main, network.chain.id, {
        walletsPerBatch: PAGE_SIZE,
      }),
  });
  const snapshot = accounts.data;
  const next = snapshot?.next;
  const pageCount = Math.ceil((snapshot?.wallets.length ?? 0) / PAGE_SIZE);
  const page = Math.min(requestedPage, Math.max(1, pageCount));
  const start = (page - 1) * PAGE_SIZE;
  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <AgentWalletsHeading />
        <Button
          variant="outline"
          className="ml-auto"
          disabled={!next || accounts.isError || accounts.isFetching}
          onClick={() => {
            setMessage(undefined);
            setCreation(next);
          }}
        >
          <Plus size={16} aria-hidden="true" /> Agent Wallet
        </Button>
      </header>
      {message && <Message>{message}</Message>}
      {accounts.isPending && (
        <p role="status">Discovering Agent Wallets on {network.name}…</p>
      )}
      {accounts.isError && (
        <>
          <Message error>{explainError(accounts.error)}</Message>
          <Button variant="outline" onClick={() => void accounts.refetch()}>
            Retry discovery
          </Button>
        </>
      )}
      {!!snapshot?.unsupported.length && (
        <Message error>
          {snapshot.unsupported.length === 1
            ? "One Agent Wallet has an unsupported Safe configuration."
            : `${snapshot.unsupported.length} Agent Wallets have unsupported Safe configurations.`}
        </Message>
      )}
      {snapshot?.wallets.length === 0 && snapshot.unsupported.length === 0 && (
        <p>No Agent Wallets found on {network.name}.</p>
      )}
      {accounts.isSuccess && !next && (
        <Message>All {agentWalletLimit} wallet slots are deployed.</Message>
      )}
      {pageCount > 1 && (
        <nav
          aria-label="Agent Wallet pagination"
          className="flex flex-wrap items-center justify-end gap-3 text-sm"
        >
          <Button
            variant="outline"
            size="sm"
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </Button>
          <span aria-live="polite">
            Page {page} of {pageCount}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page === pageCount}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </nav>
      )}
      {snapshot?.wallets
        .slice(start, start + PAGE_SIZE)
        .map(({ address, owners }) => (
          <AgentWalletCard
            key={address}
            network={network}
            account={address}
            owners={owners}
            main={main}
            blockNumber={snapshot.blockNumber}
            onWalletChanged={() => void accounts.refetch()}
          />
        ))}
      {creation && (
        <WalletAction
          action="Create Agent Wallet"
          network={network}
          account={creation.address}
          main={main}
          creation={creation}
          close={() => setCreation(undefined)}
          onSuccess={(result) => {
            setCreation(undefined);
            setMessage(
              result?.created
                ? `Agent Wallet created on ${network.name}.`
                : "This slot is already deployed. Refreshing Agent Wallets.",
            );
            void accounts.refetch().then(({ data }) => {
              if (!result?.created || !data) return;
              const position = data.wallets.findIndex(
                ({ index }) => index === creation.index,
              );
              if (position !== -1)
                setPage(Math.floor(position / PAGE_SIZE) + 1);
            });
          }}
        />
      )}
    </>
  );
}

function AgentWalletCard({
  network,
  account,
  owners,
  main,
  blockNumber,
  onWalletChanged,
}: {
  network: Network;
  account: Address;
  owners: readonly Address[];
  main: Address;
  blockNumber: bigint;
  onWalletChanged: () => void;
}) {
  const rpc = getSdk(network.slug).publicClient;
  const { chain } = network;
  const [action, setAction] = useState<{ type: Action; signer?: Address }>();
  const [connectionUrl, setConnectionUrl] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const auth = useQuery({
    queryKey: queryKeys.agentWalletSigner(
      network.slug,
      account,
      main,
      blockNumber,
    ),
    staleTime: Infinity,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const [signer, funds] = await Promise.all([
        readSafeAgentSigner(rpc, owners, main, blockNumber),
        safeWalletFunds(rpc, account, blockNumber),
      ]);
      return { ...funds, signer };
    },
    retry: false,
  });
  const signer = auth.data?.signer ?? undefined;
  function start(next: Action) {
    setMessage(undefined);
    setError(undefined);
    setConnectionUrl(undefined);
    setAction({ type: next, signer });
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent Wallet</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <code className="break-all text-sm">{account}</code>
          <WalletCopyButton
            value={account}
            label="Copy Agent Wallet address"
            iconOnly
            onError={setError}
          />
          <a
            href={`${chain.blockExplorers.default.url}/address/${account}`}
            className="ml-auto inline-flex items-center gap-1 text-sm underline"
            target="_blank"
            rel="noopener noreferrer"
          >
            Explorer <ExternalLink size={14} aria-hidden="true" />
          </a>
        </div>
        {auth.data && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <p>
              Wallet balance · {formatEther(auth.data.balance)}{" "}
              {chain.nativeCurrency.symbol}
            </p>
            <p>
              EntryPoint deposit · {formatEther(auth.data.deposit)}{" "}
              {chain.nativeCurrency.symbol}
            </p>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => start("Deposit")}>
            Deposit
          </Button>
          <Button variant="outline" onClick={() => start("Withdraw")}>
            Withdraw
          </Button>
        </div>
        <div className="space-y-3 border-t pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="whitespace-nowrap font-medium text-muted-foreground">
              Agent signer
              {auth.isSuccess && signer && (
                <>
                  {" "}
                  <code className="text-sm font-normal">
                    {shortAddress(signer)}
                  </code>
                </>
              )}
            </h3>
            {auth.isSuccess && signer && (
              <Badge variant="outline">
                <ShieldCheck data-icon="inline-start" aria-hidden="true" />
                MCP
              </Badge>
            )}
          </div>
          {auth.isPending && <p role="status">Checking agent authorization…</p>}
          {auth.isError && <Message error>{explainError(auth.error)}</Message>}
          {auth.isSuccess && (
            <div className="flex flex-wrap gap-2">
              {signer ? (
                <>
                  <Button variant="outline" onClick={() => start("Replace")}>
                    Replace
                  </Button>
                  <Button variant="outline" onClick={() => start("Revoke")}>
                    Revoke
                  </Button>
                </>
              ) : (
                <Button
                  variant="outline"
                  onClick={() => start("Connect Agent")}
                >
                  Connect Agent
                </Button>
              )}
            </div>
          )}
        </div>
        {message && <Message>{message}</Message>}
        {error && <Message error>{error}</Message>}
        {action && (
          <WalletAction
            action={action.type}
            network={network}
            account={account}
            main={main}
            signer={action.signer}
            close={() => setAction(undefined)}
            onSuccess={(result) => {
              setAction(undefined);
              if (result?.address && result.secret)
                setConnectionUrl(
                  agentMcpUrl(network.slug, account, result.secret),
                );
              setMessage(
                action.type === "Revoke"
                  ? "Agent authorization revoked onchain."
                  : "Transaction confirmed.",
              );
              onWalletChanged();
            }}
          />
        )}
        {!!connectionUrl && (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) setConnectionUrl(undefined);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Agent MCP URL</DialogTitle>
                <DialogDescription>
                  Store this bearer credential securely. Anyone with it can
                  request allowed actions. Replacing the signer invalidates its
                  wallet access.
                </DialogDescription>
              </DialogHeader>
              <code className="break-all text-xs">{connectionUrl}</code>
              <WalletCopyButton
                value={connectionUrl}
                label="Copy MCP URL"
                onError={() => setError("Could not copy the MCP URL")}
              />
            </DialogContent>
          </Dialog>
        )}
      </CardContent>
    </Card>
  );
}

function WalletAction({
  action,
  network,
  account,
  main,
  signer,
  creation,
  close,
  onSuccess,
}: {
  action: Action;
  network: Network;
  account: Address;
  main: Address;
  signer?: Address;
  creation?: AgentWallet;
  close: () => void;
  onSuccess: (result?: ActionResult) => void;
}) {
  const sdk = getSdk(network.slug);
  const rpc = sdk.publicClient;
  const { chain } = network;
  const { connector } = useConnection();
  const wallet = useWalletClient({
    chainId: chain.id,
    query: { select: configureWalletClient },
  });
  const [amount, setAmount] = useState("");
  const [asset, setAsset] = useState("");
  const [fundingAsset, setFundingAsset] = useState<
    "native" | "erc20" | "entrypoint"
  >("native");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [hash, setHash] = useState<Hex>();
  const locked = useRef(false);
  const confirm = useRef<() => Promise<void>>(undefined);
  const funding = ["Deposit", "Withdraw"].includes(action);
  const fromEntryPoint = fundingAsset === "entrypoint";
  const native = fundingAsset !== "erc20";
  const isToken = !native && isAddress(asset) && asset !== zeroAddress;
  const token = useToken(network.slug, asset, funding && isToken);
  const source = action === "Withdraw" ? account : main;
  const destination = action === "Deposit" ? account : main;
  const balance = useQuery({
    queryKey: fromEntryPoint
      ? queryKeys.agentWalletDeposit(network.slug, account)
      : queryKeys.balance(network.slug, native ? zeroAddress : asset, source),
    enabled: funding && (native || isToken),
    queryFn: () =>
      fromEntryPoint
        ? safeEntryPointDeposit(rpc, account)
        : native
          ? rpc.getBalance({ address: source })
          : sdk.balance(asset as Address, source),
  });
  const decimals = native
    ? chain.nativeCurrency.decimals
    : token.data?.decimals;

  async function submit() {
    if (locked.current) return;
    locked.current = true;
    setPending(true);
    setError("");
    try {
      if (confirm.current) {
        await confirm.current();
        return;
      }
      const client = wallet.data;
      const walletAccount = client?.account;
      if (
        !client ||
        !walletAccount ||
        !isAddressEqual(walletAccount.address, main)
      )
        throw new Error("Reconnect the wallet that owns this Agent Wallet");
      if ((await client.getChainId()) !== chain.id)
        throw new Error(`Switch your connected wallet to ${network.name}`);
      const send = async (
        call: SafeCall,
        onConfirmed: (receipt: TransactionReceipt) => void | Promise<void>,
        ownerExecution = false,
      ) => {
        const simulation = await rpc.call({
          account: main,
          ...call,
          data: rawTransactionData(chain.id, call.data),
        });
        if (ownerExecution) assertSafeExecutionResult(simulation.data);
        const tx = await client.sendTransaction({
          account: walletAccount,
          chain,
          ...call,
        });
        setHash(tx);
        let confirmedReceipt: TransactionReceipt | undefined;
        confirm.current = async () => {
          if (!confirmedReceipt) {
            let replaced = false;
            // Safe Apps returns a Safe transaction hash. Its provider resolves the onchain receipt.
            const isSafe = connector?.id === "safe";
            const receipts = isSafe ? client.extend(publicActions) : rpc;
            const receipt = await receipts.waitForTransactionReceipt({
              hash: tx,
              confirmations: 2,
              timeout: 90000,
              checkReplacement: !isSafe,
              onReplaced: ({ reason }) => {
                replaced = reason !== "repriced";
              },
            });
            const safeFailed =
              isSafe &&
              receipt.logs.some(
                ({ address, topics }) =>
                  isAddressEqual(address, main) &&
                  topics[0] === safeExecutionFailure,
              );
            if (replaced || receipt.status !== "success" || safeFailed) {
              setHash(undefined);
              confirm.current = undefined;
              throw new Error(
                replaced
                  ? "The wallet replaced this transaction"
                  : "The transaction reverted",
              );
            }
            confirmedReceipt = receipt;
          }
          if (ownerExecution) {
            try {
              assertSafeExecution(confirmedReceipt, account);
            } catch (error) {
              setHash(undefined);
              confirm.current = undefined;
              throw error;
            }
          }
          await onConfirmed(confirmedReceipt);
        };
        await confirm.current();
      };
      if (creation) {
        const blockNumber = await verifySafeDeployment(rpc, chain.id);
        const code = await rpc.getCode({ address: account, blockNumber });
        if (code && code !== "0x") {
          await requireMainOwner(rpc, account, main, chain.id);
          onSuccess({ created: false });
          return;
        }
        await send(deployAgentWallet(main, creation.index), async (receipt) => {
          const created = parseEventLogs({
            abi: safeFactoryAbi,
            eventName: "ProxyCreation",
            logs: receipt.logs.filter(({ address }) =>
              isAddressEqual(address, safeDeployment.factory),
            ),
          }).some(
            ({ args }) =>
              isAddressEqual(args.proxy, account) &&
              isAddressEqual(args.singleton, safeDeployment.singleton),
          );
          if (!created)
            throw new Error(
              "The transaction did not deploy the expected Safe Agent Wallet",
            );
          const wallet = await requireMainOwner(rpc, account, main, chain.id);
          if (wallet.signer)
            throw new Error(
              "The new Safe Agent Wallet has an unexpected owner",
            );
          onSuccess({ created: true });
        });
        return;
      }
      const {
        blockNumber,
        owners,
        signer: current,
      } = await requireMainOwner(rpc, account, main, chain.id);
      if (funding) {
        if (decimals === undefined || !destination)
          throw new Error("Select the asset and destination");
        const raw = tokenAmount(amount, decimals);
        const available = fromEntryPoint
          ? await safeEntryPointDeposit(rpc, account, blockNumber)
          : native
            ? await rpc.getBalance({ address: source })
            : await sdk.balance(asset as Address, source);
        if (raw <= 0n || raw > available)
          throw new Error(
            "Enter a positive amount within the available balance",
          );
        const transfer = fromEntryPoint
          ? safeWithdrawDeposit(main, raw)
          : native
            ? action === "Deposit"
              ? safeNativeDeposit(chain.id, destination, raw)
              : { to: destination, value: raw, data: "0x" as const }
            : {
                to: asset as Address,
                value: 0n,
                data: encodeFunctionData({
                  abi: erc20Abi,
                  functionName: "transfer",
                  args: [destination, raw],
                }),
              };
        if (!native) {
          const { data } = await rpc.call({ account: source, ...transfer });
          if (
            data &&
            data !== "0x" &&
            !decodeFunctionResult({
              abi: erc20Abi,
              functionName: "transfer",
              data,
            })
          )
            throw new Error("The token rejected the transfer");
        }
        await send(
          action === "Withdraw"
            ? safeOwnerExecution(account, main, [transfer])
            : transfer,
          (receipt) => {
            if (fromEntryPoint) {
              const withdrawn = parseEventLogs({
                abi: entryPoint07Abi,
                eventName: "Withdrawn",
                logs: receipt.logs.filter(({ address }) =>
                  isAddressEqual(address, transfer.to),
                ),
              }).some(
                ({ args }) =>
                  isAddressEqual(args.account, account) &&
                  isAddressEqual(args.withdrawAddress, main) &&
                  args.amount === raw,
              );
              if (!withdrawn)
                throw new Error(
                  "The confirmed transaction did not report the EntryPoint withdrawal",
                );
            }
            if (!native) {
              const transferred = parseEventLogs({
                abi: erc20Abi,
                eventName: "Transfer",
                logs: receipt.logs.filter(({ address }) =>
                  isAddressEqual(address, transfer.to),
                ),
              }).some(
                ({ args }) =>
                  isAddressEqual(args.from, source) &&
                  isAddressEqual(args.to, destination) &&
                  args.value > 0n,
              );
              if (!transferred)
                throw new Error(
                  "The confirmed transaction did not report the token transfer",
                );
            }
            onSuccess();
          },
          action === "Withdraw",
        );
        return;
      }
      if (action === "Connect Agent" && current)
        throw new Error("An agent signer is already connected");
      if (
        action !== "Connect Agent" &&
        (!current || !signer || !isAddressEqual(current, signer))
      )
        throw new Error(
          "The agent signer changed. Reopen the action and try again.",
        );
      const generated =
        action === "Revoke"
          ? undefined
          : await requestAgentSigner(network.slug);
      const change = safeOwnerChange(
        account,
        main,
        owners,
        generated?.address ?? null,
      );
      await send(
        safeOwnerExecution(account, main, change),
        async () => {
          const confirmed = await requireMainOwner(
            rpc,
            account,
            main,
            chain.id,
          );
          if (
            generated
              ? !confirmed.signer ||
                !isAddressEqual(confirmed.signer, generated.address)
              : confirmed.signer
          )
            throw new Error(
              "The confirmed Safe owners do not match the requested change",
            );
          onSuccess(generated);
        },
        true,
      );
    } catch (cause) {
      let reason = cause;
      for (let depth = 0; depth < 10 && reason instanceof Error; depth++) {
        if (
          reason instanceof InsufficientFundsError ||
          reason.name === "InsufficientFundsError"
        ) {
          setError(
            `The connected wallet needs ${chain.nativeCurrency.symbol} to cover gas and the transfer value.`,
          );
          return;
        }
        reason = reason.cause;
      }
      setError(explainError(cause));
    } finally {
      locked.current = false;
      setPending(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogContent className={"min-w-[min(25rem,100%)]"}>
        <DialogHeader>
          <DialogTitle>{action}</DialogTitle>
          <DialogDescription>
            {creation
              ? `Deploy this Agent Wallet on ${network.name} with your connected wallet as its only owner.`
              : action === "Withdraw"
                ? "Send available Agent Wallet assets back to your main wallet. Existing positions stay open."
                : action === "Deposit"
                  ? `Send assets from your connected wallet to this Agent Wallet on ${network.name}.`
                  : "Your main wallet authorizes this ownership change. An agent signer can spend all wallet funds and remove other owners, including your main wallet."}
          </DialogDescription>
        </DialogHeader>
        {creation && <code className="break-all text-sm">{account}</code>}
        {funding && (
          <>
            <div className="flex flex-wrap gap-2">
              <Button
                variant={fundingAsset === "native" ? "default" : "outline"}
                onClick={() => setFundingAsset("native")}
              >
                {chain.nativeCurrency.symbol}
              </Button>
              <Button
                variant={fundingAsset === "erc20" ? "default" : "outline"}
                onClick={() => setFundingAsset("erc20")}
              >
                ERC-20
              </Button>
              {action === "Withdraw" && (
                <Button
                  variant={fromEntryPoint ? "default" : "outline"}
                  onClick={() => setFundingAsset("entrypoint")}
                >
                  EntryPoint deposit
                </Button>
              )}
            </div>
            {!native && (
              <TokenSelector
                label="Token"
                network={network.slug}
                value={asset}
                onChange={setAsset}
                token={token.data}
              />
            )}
            <AmountInput
              label="Amount"
              value={amount}
              onChange={setAmount}
              symbol={
                native
                  ? chain.nativeCurrency.symbol
                  : (token.data?.symbol ?? "")
              }
              balance={
                decimals === undefined
                  ? undefined
                  : {
                      value: balance.data,
                      decimals,
                      isPending: balance.isPending,
                      isError: balance.isError,
                    }
              }
            />
          </>
        )}
        {error && <Message error>{error}</Message>}
        {hash && (
          <p className="break-all text-xs">
            {connector?.id === "safe"
              ? "Safe transaction hash"
              : "Transaction hash"}{" "}
            · {hash}
          </p>
        )}
        <Button disabled={pending} onClick={() => void submit()}>
          {pending
            ? "Waiting for confirmation…"
            : hash
              ? "Check confirmation"
              : action}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
