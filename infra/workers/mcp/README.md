# Yield Orders MCP

Cloudflare Worker for Yield Orders tools and Agent Wallets over Streamable HTTP. Requires Node.js 24+.

[Yield Orders app](https://yld.cx) · [Source code](https://github.com/yld-cx/yield-orders)

Read the Skill for protocol mechanics and trading workflows. [SKILL.md](https://github.com/yld-cx/yield-orders/blob/main/skills/SKILL.md)

For local CLI or TypeScript usage, see the [Skills package documentation](https://github.com/yld-cx/yield-orders/tree/main/skills) and [npm package](https://www.npmjs.com/package/@yld-cx/skills).

## Local

```sh
cd infra/workers/mcp
npm run setup
npm run dev
```

Run `npm run check` for tests and a dry-run build. `npm run types` generates binding types in `.wrangler/`. To include ERC-4337 coverage, set the [fork test RPC variables](test/base-fork.test.ts) to disposable loopback-only Hardhat forks. The test bundler submits directly to EntryPoint v0.6 on the forks.

## Deployment

Set both required runtime secrets before deployment.

- `SIGNER_ENCRYPTION_KEY` encrypts signer credentials and execution confirmations. Changing it invalidates issued credentials.
- `UNISWAP_API_KEY` powers live reference prices, market swaps, and Resolver quotes. Product and the Resolver Worker use their own keys.

```sh
npx wrangler login
npx wrangler deploy
```

Deploy from `infra/workers/mcp`. Wrangler configures the Worker as `yld-mcp` on `mcp.yld.cx` with request, invocation, and tracing logs disabled. Exclude credential-bearing requests from custom-domain Logpush, analytics, proxies, redirects, tracing, and caching.

`wrangler.jsonc` supports these settings.

- `RPC_URLS` supplies an ordered list of HTTPS RPC URLs by [supported network slug or chain ID](../../../product/packages/sdk/src/ethereum/networks.ts). A chain-ID entry takes precedence. Public primary and fallback endpoints are already configured.
- `EXECUTION_ENABLED` defaults to `"true"` in `wrangler.jsonc`.
- MCP defaults to the public Pimlico endpoint where available. Set `BUNDLER_RPC_<NETWORK>` with the uppercase network slug to override it. `BUNDLER_RPC_URL` remains a fallback override for the default network. Before execution the bundler must report the selected chain and EntryPoint v0.6.
- The `DATA` service binding requires [`yld-data`](../data/README.md) in the same Cloudflare account. Bound requests use `DATA_ORIGIN` and normalized query parameters. Wrangler enables Workers Cache. The configured compatibility date provides loopback bindings.

Set private RPC and bundler overrides as Cloudflare secrets or in `.dev.vars` locally. `PRIVATE_RPC_<NETWORK>` uses the uppercase network slug and takes precedence over public RPCs. Execution uses the first RPC for the selected network for state and simulation. The bundler estimates and submits the UserOperation once.

## Integration

Connect `yld-cx/yield-orders` through Cloudflare Workers & Pages → GitHub and select the `yld-mcp` Worker.

| Setting        | Value                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Branch         | `main`                                                                                                                                                                                           |
| Preview builds | Disabled                                                                                                                                                                                         |
| Root directory | `infra/workers/mcp`                                                                                                                                                                              |
| Watch paths    | `infra/workers/mcp/*`, `infra/workers/rpc.ts`, `skills/*`, `product/packages/sdk/*`, `product/package-lock.json`, `product/public/yieldlist.json`, `protocol/ethereum/deployments/resolver.json` |
| Build command  | `npm run setup`                                                                                                                                                                                  |
| Deploy command | `npx wrangler deploy`                                                                                                                                                                            |
| Node version   | 24 (`.node-version`)                                                                                                                                                                             |

[Cloudflare build watch paths](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/)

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

Set up your Agent Wallet at [yld.cx/agents](https://yld.cx/agents) and use the MCP URL it provides. Tools default to the network in the URL. Treat the full URL as a bearer credential. The signer has full onchain owner authority, and removing it revokes future execution access on that network.

Authenticated clients get `wallet` and `execute` on supported networks. Broadcasting requires a Coinbase Smart Wallet v1.1, a funded Agent Wallet or EntryPoint deposit, an active signer, and a client that supports MCP form confirmation. The signer can have zero ETH. Approvals and a validated `market_swap` execute together through Universal Router 2.1.2 and Permit2. Direct swaps accept supported exact-input V2, V3 and V4 ERC-20 routes, including compatible hook pools and splits. Set `slippage` as a percentage up to 1%. The default is 0.5%. Use `minAmountOut` to set an explicit output floor when preparing or executing a swap. `resolve` uses the verified YieldResolver deployment and its own simulation and profitability checks. Check the Resolver's per-order events for partial fills. [YieldResolver deployments](../../../protocol/ethereum/deployments/resolver.json)

Use `wallet` to check wallet ETH, the EntryPoint deposit, and `broadcastingEnabled`. A revoked signer receives HTTP 401. In Product, choose **Withdraw → EntryPoint deposit** on the Agent Wallet to return unused gas funds to your main wallet. For `rent`, `swap`, and `withdraw`, `execute` defaults to a deadline five minutes from chain time at preview and keeps that deadline through approval.

Use `status` with `userOperationHash` after submitting or receiving an uncertain response. It returns the transaction hash and receipt when available. Transactions submitted by an external wallet can be checked with `hash`. Executable quotes, simulations, authenticated responses and credentials are uncached.
