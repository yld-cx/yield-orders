# YLD data Worker

Cloudflare Worker + D1 for token metadata, prices, protocol events, and active ticks on [supported networks](../../../protocol/ethereum/README.md#deployments). Requires Node.js 24+.

Indexing runs every minute and rotates through the chains in the deployment manifest, one chain per invocation. Each run uses a per-chain lease and a 50-subrequest budget that counts RPC fallback attempts and D1 calls.

Fresh cursors start at each chain's Core deployment block unless `startBlock` is set. Each run reads the head once and indexes consecutive ranges through the confirmed target, up to `SYNC_CHUNK_SIZE` blocks per range. Each D1 batch saves events, changed tick states at the range's ending block, and the checkpoint together. The Worker waits `SYNC_CHUNK_DELAY_MS` milliseconds before the next chunk when the request budget allows another chunk and the delay fits before the execution deadline. The next run resumes from the last committed checkpoint after a failure or execution limit. Each turn deletes one batch of expired events for the selected chain.

## Local

```sh
cd infra/workers/data
npm run setup
npm run migrate:local
npm run dev
```

Run the scheduled job locally.

```sh
curl 'http://localhost:8787/__scheduled'
```

Format: `npm run format`. Checks: `npm run check`. Bundle without deploying: `npm run build`.

## Migrations

Add numbered SQL files under `migrations/`, then apply them:

```sh
npm run migrate:local
npm run migrate:remote
```

Run remote migrations after the first deployment has created the database. Deployment resolves the database ID and applies remote migrations automatically.

## Deployment

```sh
npx wrangler login
npm run deploy
```

Deployment provisions or reuses the `yld-data` database, applies migrations, then activates the configured schedule. Keep the Worker/database names unchanged to reuse existing resources.

Set these optional variables in [`wrangler.jsonc`](wrangler.jsonc) under `vars`.

- `RPC_URLS`: a nonempty ordered array of HTTPS RPC URLs per network name (`ethereum`, `base`, `robinhood`) or chain ID. A chain-ID entry takes precedence if both keys are present. Public primary and fallback URLs are already provided.
- `NETWORK_CONFIG`: optional per-chain `startBlock` for historical indexing and `confirmations` for the confirmed target block. Set `startBlock` before the first run.
- `SYNC_CHUNK_SIZE` sets the maximum number of blocks per sync chunk. Use a positive integer.
- `SYNC_CHUNK_DELAY_MS` sets the delay in milliseconds between sync chunks. Set `0` to disable the delay.
- `EVENT_RETENTION_MONTHS`: defaults to `2`; set `0` to retain all history.
- `CORS_ORIGINS`: allowed frontend origins.

Set `PRIVATE_RPC_ETHEREUM`, `PRIVATE_RPC_BASE`, or `PRIVATE_RPC_ROBINHOOD` in Cloudflare, or in `.dev.vars` locally, to try a private endpoint before public fallbacks. Each endpoint uses Viem's default timeout.

IPFS metadata and images use `IPFS_GATEWAY_ORIGIN` by default, with no credentials required. To try a dedicated gateway first, set `PINATA_GATEWAY_URL` to its HTTPS origin as a Worker secret. Set `PINATA_GATEWAY_TOKEN` as a Worker secret if that gateway requires authentication.

## Integration

Connect `yld-cx/yield-orders` through Cloudflare Workers & Pages → GitHub. Choose a Worker, name it `yld-data`, and configure:

| Setting        | Value                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| Branch         | `main`                                                                                                            |
| Preview builds | Disabled                                                                                                          |
| Root directory | `infra/workers/data`                                                                                              |
| Watch paths    | `infra/workers/data/*`, `infra/workers/rpc.ts`, `product/packages/sdk/*`, `product/package-lock.json`, `skills/*` |
| Build command  | `npm run setup`                                                                                                   |
| Deploy command | `npm run deploy`                                                                                                  |
| Node version   | 24 (`.node-version`)                                                                                              |

The deployment token needs Worker deployment and **D1 Write** permissions for this account. Cloudflare's default generated build token omits D1; add that permission or select a custom token before the first build. See [Cloudflare build token permissions](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#api-token). Later builds automatically reuse the database; optionally pin its ID as `database_id` or the build variable `YLD_D1_DATABASE_ID`.

Event and tick URLs use the `version` from the [deployment config](../../../protocol/ethereum/deployments/config.json) as their path prefix.

```sh
curl 'http://localhost:8787/tokens?chainId=8453&addresses=0x4200000000000000000000000000000000000006'
protocol_version=$(node -p "require('@yld-cx/ethereum-protocol/deployments/config.json').version")
curl "http://localhost:8787/v${protocol_version}/events?chainId=8453&limit=50"
```

Token responses preserve the full `geckoTerminal` object, including prices, in one seven-day cache. Expired snapshots refresh on demand; failed refreshes preserve the previous data with `stale: true`. Prices are for discovery and baseTick estimates. Read transaction-critical decimals onchain.

For custom SQL, set these **server-only Vercel variables**: `CLOUDFLARE_ACCOUNT_ID`, `YLD_D1_DATABASE_ID`, and `YLD_D1_READ_TOKEN` (D1 Read permission only, scoped to your account). Never prefix them with `NEXT_PUBLIC_`.

```sh
curl --request POST \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/d1/database/$YLD_D1_DATABASE_ID/query" \
  --header "Authorization: Bearer $YLD_D1_READ_TOKEN" \
  --header 'Content-Type: application/json' \
  --data '{"sql":"SELECT * FROM events WHERE chain_id = ? ORDER BY timestamp DESC LIMIT ?","params":["8453","50"]}'
```

Keep SQL parameterized and cache query results on the server. There is no custom SQL endpoint in the Worker.

Successful event and tick pages are cached for five minutes.

### Active ticks

`GET /v<version>/ticks` lists indexed ticks with available supply. Check live liquidity with `book` before trading.

```sh
curl -L "http://localhost:8787/v${protocol_version}/ticks?chainIds=8453&sort=priceX128&order=asc&groupBy=market&limit=8&page=0"
```
