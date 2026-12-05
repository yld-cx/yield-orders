# Yield Orders MCP

Cloudflare Worker for Yield Orders tools and Agent Wallets over Streamable HTTP. Requires Node.js 24+.

[Yield Orders app](https://yld.cx) · [Source code](https://github.com/yld-cx/yield-orders)

Read the Skill for protocol mechanics and trading workflows. [SKILL.md](https://github.com/yld-cx/yield-orders/blob/main/skills/SKILL.md)

For local CLI or TypeScript usage, see the [Skills package documentation](https://github.com/yld-cx/yield-orders/tree/main/skills) and [npm package](https://www.npmjs.com/package/@yld-cx/skills).

## Local

```sh
cd infra/workers/mcp
npm run setup
npm run migrate:local
npm run dev
```

Run `npm run check` for tests and a dry-run build. `npm run types` generates binding types in `.wrangler/`. To include ERC-4337 coverage, set the [fork test RPC variables](test/base-fork.test.ts) to disposable loopback-only Hardhat forks. The test bundler submits directly to EntryPoint v0.7 on the forks. The Base integration test quotes and executes against real Uniswap pools on the fork. Set `UNISWAP_API_KEY` to exercise live V4 quotes when the provider returns a route compatible with the execution checks. Set `YLD_PACKED_CLI` to include the packed CLI scenario.

## Deployment

```sh
npx wrangler login
npm run deploy
```

Deployment provisions or reuses `yld-memos` and applies migrations before sending traffic to the new Worker version.

Set both required runtime secrets before deployment.

- `SIGNER_ENCRYPTION_KEY` encrypts signer credentials. Changing it invalidates issued credentials.
- `UNISWAP_API_KEY` powers live reference prices, market swaps, and Resolver quotes. Product and the Resolver Worker use their own keys.

Wrangler configures the Worker as `yld-mcp` on `mcp.yld.cx` with request, invocation, and tracing logs disabled. Exclude credential-bearing requests and memo bodies from custom-domain Logpush, analytics, proxies, redirects, tracing, and caching.

`wrangler.jsonc` supports these settings.

- `RPC_URLS` supplies an ordered list of HTTPS RPC URLs by [supported network slug or chain ID](../../../product/packages/sdk/src/ethereum/networks.ts). A chain-ID entry takes precedence. Public primary and fallback endpoints are already configured.
- `EXECUTION_ENABLED` defaults to `"true"` in `wrangler.jsonc`.
- MCP defaults to the public Pimlico endpoint where available. Set `BUNDLER_RPC_<NETWORK>` with the uppercase network slug to override it. `BUNDLER_RPC_URL` remains a fallback override for the default network. Before execution the bundler must report the selected chain and EntryPoint v0.7.
- The `DATA` service binding requires [`yld-data`](../data/README.md) in the same Cloudflare account. Bound requests use `DATA_ORIGIN` and normalized query parameters. Wrangler enables Workers Cache. The configured compatibility date provides loopback bindings.

Set private RPC and bundler overrides as Cloudflare secrets or in `.dev.vars` locally. `PRIVATE_RPC_<NETWORK>` uses the uppercase network slug and takes precedence over public RPCs. Execution uses the first RPC for the selected network for state and simulation. This endpoint must support JSON-RPC batches. The Worker combines parallel chain reads using JSON-RPC batches and Multicall3. Each authenticated request verifies its signer, and execution revalidates the wallet before signing. The bundler estimates and submits the UserOperation once.

## Integration

Connect `yld-cx/yield-orders` through Cloudflare Workers & Pages → GitHub and select the `yld-mcp` Worker.

| Setting        | Value                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Branch         | `main`                                                                                                                                                                                           |
| Preview builds | Disabled                                                                                                                                                                                         |
| Root directory | `infra/workers/mcp`                                                                                                                                                                              |
| Watch paths    | `infra/workers/mcp/*`, `infra/workers/rpc.ts`, `skills/*`, `product/packages/sdk/*`, `product/package-lock.json`, `product/public/yieldlist.json`, `protocol/ethereum/deployments/resolver.json` |
| Build command  | `npm run setup`                                                                                                                                                                                  |
| Deploy command | `npm run deploy`                                                                                                                                                                                 |
| Node version   | 24 (`.node-version`)                                                                                                                                                                             |

The Workers Builds token needs Worker deployment and **D1 Write** permissions. [Cloudflare build token permissions](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#api-token) · [Cloudflare build watch paths](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/)

Connect to `https://mcp.yld.cx` for market discovery, prices, balances, portfolio, quotes, unsigned plans, simulation, and status. Use `markets` to discover markets and `book` to read a live liquidity window.

Public and authenticated clients both get the optional Skills data tools. `tokens` reads metadata and indicative USD prices, `events` reads indexed history with cursor pagination, and `ticks` scans active indexed liquidity across chains and directional markets with page wraparound. Confirm indexed results with `book` and simulation before execution. Token metadata keeps its one-hour cache policy, and successful event and tick pages are cached for five minutes. [Data Worker API and tick parameters](../data/README.md#active-ticks)

The canonical Uniswap reference behind `GET /price?chainId=8453&tokenA=...&tokenB=...` is cached for 30 seconds. `price` and `book` use that reference through a Worker loopback. Returned `referencePrice` values are `quoteToken` per `baseToken` in ascending address order. Pass the returned price or `baseTick` back into a request in either token order.

| Request                        | Quota                              | Key                                                      |
| ------------------------------ | ---------------------------------- | -------------------------------------------------------- |
| Public MCP and public `/price` | 60 requests/minute, shared         | Client IP                                                |
| Authenticated MCP              | 60 requests/minute                 | Chain ID and Agent Wallet address, shared by its signers |
| Internal `/price` loopback     | Covered by the calling MCP request |                                                          |
| Signer generation              | 8 requests/minute                  | Client IP                                                |
| Invalid authentication         | 20 requests/minute                 | Client IP                                                |

MCP checks onchain ownership for every authenticated request. First-time or recently inactive wallet and signer pairs share a separate budget of 20 onchain checks per minute per IP. Recently verified pairs use a check budget scoped to the wallet and signer. Public `/price` checks the IP quota before accessing the same 30-second Worker cache used by MCP tools. On HTTP 429, wait for `Retry-After` before retrying. Cloudflare applies these quotas per location. [Cloudflare Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

Set up your Agent Wallet and use the MCP URL it provides. Tools default to the network in the URL. Every authenticated MCP URL, including existing `v1` URLs, grants autonomous execution authority while broadcasting is enabled and its signer remains authorized onchain. Treat the full URL as a bearer credential. The signer can spend all funds and remove any other owner, including the original main wallet. Revoking or rotating the signer removes its onchain authority once the ownership change confirms. [Agent Wallet setup](https://yld.cx/agents)

Authenticated clients get `wallet` and `execute` on supported networks. Calling `execute` confirms the request to validate, simulate, sign and submit an atomic UserOperation. Use `simulate` independently to inspect the plan and estimated gas cost. The Safe pays gas from wallet ETH or an EntryPoint v0.7 deposit, and the signer can have zero ETH.

Approvals and a validated `market_swap` execute together through Universal Router 2.1.2 and Permit2. Direct swaps accept supported exact-input V2, V3 and V4 ERC-20 routes, including compatible hook pools and splits. Set `slippage` as a percentage up to 1%. The default is 0.5%. Use `minAmountOut` to set an explicit output floor when preparing or executing a swap. `resolve` uses the verified YieldResolver deployment and its own simulation and profitability checks. Check the Resolver's per-order events for partial fills. [YieldResolver deployments](../../../protocol/ethereum/deployments/resolver.json)

Use `wallet` to check wallet ETH, the EntryPoint deposit, the nonce and `broadcastingEnabled`. For an authenticated wallet, `broadcastingEnabled` reflects `EXECUTION_ENABLED`. The `execute` tool checks gas funding before signing. With broadcasting disabled, it returns a prepared plan. A revoked signer receives HTTP 401. In Product, choose **Withdraw → EntryPoint deposit** to return unused gas funds to your main wallet. For `rent`, `swap`, and `withdraw`, `execute` defaults to a deadline five minutes from chain time when preparing the plan.

Use `status` with the returned `userOperationHash` to check the transaction hash and receipt, including after `submission_uncertain`. For retryable requests, pass `expectedNonce` from `wallet` or `simulate` and keep that value on any retry to prevent execution at a later nonce. If an unpinned request loses its response, check onchain state before submitting again. Transactions submitted by an external wallet can be checked with `hash`. Executable quotes, simulations, authenticated responses and credentials are uncached.

## Agent memo

Each authenticated Agent Wallet has one encrypted `MEMORY.md` per network. It persists across sessions and scheduled runs and is available with broadcasting disabled or an unfunded wallet.

- Call `memo()` at the start of each run. It returns `{ "md": "" }` if the memo is missing or the current credential cannot decrypt it.
- `update_memo(md)` replaces the document using the current credential. It accepts up to 32 KiB of UTF-8 text. Pass `""` to clear it.

After signer rotation, the new credential reads an empty memo and can replace it on the next update. Revoked signers receive HTTP 401 from both tools.

## Safe deployment verification

Agent Wallets use Safe v1.4.1, Safe4337Module v0.3.0 as the sole module and fallback handler, MultiSendCallOnly v1.4.1 for atomic batches, and the canonical EntryPoint v0.7. The [SDK deployment configuration](../../../product/packages/sdk/src/safe/index.ts) pins the addresses and runtime hashes. It checks them at the same block as account verification and rejects an unexpected proxy, singleton, module, fallback handler, guard, threshold, or owner count. The bundler must advertise EntryPoint v0.7 on the selected chain. [Safe v1.4.1 deployment manifests](https://github.com/safe-global/safe-deployments/tree/v1.37.58/src/assets/v1.4.1) · [Safe4337Module v0.3.0 deployment manifests](https://github.com/safe-global/safe-modules-deployments/tree/main/src/assets/safe-4337-module/v0.3.0) · [Safe ERC-4337 release notes](https://github.com/safe-fndn/safe-modules/blob/4337/v0.3.0/modules/4337/CHANGELOG.md)

| Network         | Chain ID |
| --------------- | -------- |
| Ethereum        | 1        |
| Base            | 8453     |
| Robinhood Chain | 4663     |

The 32 Agent Wallet slots use `yld.cx/agents/safe/v1`, a fixed initializer, and SafeProxyFactory `createProxyWithNonce`. The same main wallet address and index resolve to the same Safe address on these verified chains. Deployment, ownership, balances, and credentials are scoped to each chain.
