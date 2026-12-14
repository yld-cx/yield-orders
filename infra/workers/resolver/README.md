# YLD resolver Worker

Stateless Cloudflare Worker that runs every five minutes. It requests one page of up to eight active ticks through the `DATA` Service Binding, ranking each directional market by ascending price. The scheduled time determines the rotation page, and Data handles wraparound. Resolver uses fresh Uniswap prices, live liquidity checks, and simulation before submitting a profitable batch. Requires Node.js 24+.

Each run shares a 50-second deadline and 50-subrequest budget across all chains. The budget includes `DATA` requests for ticks and token metadata, RPC requests, and Uniswap requests. On Workers Free, check CPU usage in Worker Logs during a dry run that reaches simulation. [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

## Local

```sh
cd infra/workers/resolver
npm run setup
npm ci --prefix ../data
npm run migrate:local --prefix ../data
```

Start `yld-data` in another terminal with `npm run dev --prefix ../data -- --port 8787`. Set `UNISWAP_API_KEY` in Resolver's `.dev.vars` and run Resolver in dry-run mode.

```sh
npm run dev -- --var DRY_RUN:true --port 8788
curl 'http://localhost:8788/__scheduled'
```

Run checks with `npm run check` and bundle locally with `npm run build`.

## Deployment

Deploy `yld-data` first. Then deploy Resolver in the same Cloudflare account with the `DATA` Service Binding from Wrangler. Set `UNISWAP_API_KEY` and `RESOLVER_SIGNING_KEY` as runtime secrets and fund the signing wallet before enabling live execution. [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

```sh
npx wrangler login
npx wrangler deploy --var DRY_RUN:true
```

Settings in `wrangler.jsonc` include `RESOLVER_ENABLED`, `DRY_RUN`, `NETWORKS` (defaults to Base), `RPC_URLS`, `DATA_ORIGIN` (ticks and token metadata), and `MIN_EXPECTED_NET_USD` (defaults to `0`). Optional `PRIVATE_RPC_<NETWORK>` secrets take priority over public RPC URLs. A chain is eligible only when its resolver address and runtime code hash are configured. [Resolver deployment manifest](../../../protocol/ethereum/deployments/resolver.json)

Resolver checks confirmed and pending nonces before evaluating a batch and again before signing. It broadcasts once through the same primary RPC and logs the locally computed transaction hash, nonce and expected profit. If the response is uncertain, that attempt ends. A later invocation checks the nonce again. Overlapping invocations, dropped transactions and missed opportunities remain possible.

## Integration

Create `yld-resolver` in Cloudflare Workers & Pages and connect `yld-cx/yield-orders` through GitHub. [Cloudflare Git integration](https://developers.cloudflare.com/workers/ci-cd/builds/)

| Setting        | Value                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| Branch         | `main`                                                                                                   |
| Preview builds | Disabled                                                                                                 |
| Root directory | `infra/workers/resolver`                                                                                 |
| Watch paths    | `infra/workers/resolver/*`, `infra/workers/rpc.ts`, `product/packages/sdk/*`, `skills/src/data-query.ts` |
| Build command  | `npm run setup`                                                                                          |
| Deploy command | `npx wrangler deploy`                                                                                    |
| Node version   | 24 (`NODE_VERSION` build variable)                                                                       |

Give the build token Workers deployment access. Append `--var DRY_RUN:true` to the deploy command while testing. The checked-in configuration enables live execution. [Cloudflare build tokens](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#api-token)
