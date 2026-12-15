---
name: skills
description: Discover Yield Orders markets, inspect positions, and quote or prepare Limit, Swap, Rent, Uniswap market swaps, YieldResolver arbitrage, and Multiply.
compatibility: Network access and an MCP client or Node.js 24 or later. Execution requires an external wallet or an authenticated Agent Wallet.
metadata:
  package: "@yld-cx/skills"
---

# Yield Orders v0.5

[Yield Orders app](https://yld.cx) · [Source code](https://github.com/yld-cx/yield-orders) · [Deployment config](https://github.com/yld-cx/yield-orders/blob/main/protocol/ethereum/deployments/config.json)

Yield Orders is a permissionless market for fixed-price swaps and fixed-term liquidity rentals. A Tick defines the **Asset** a provider supplies and a taker receives, the **Quote** token the taker pays or locks, the price in Quote per Asset, and the rental duration. For the displayed market pair an Ask supplies the market base token and a Bid supplies the market quote token. Inspect the actual Asset and Quote addresses before using either side.

- **Limit (Provide)** deposits Asset at the selected price and term. A taker can swap it for Quote or borrow it in a rental. Yield depends on utilization, vesting and settlement. The marginal term rate describes the current pool and does not predict provider returns.
- **Swap** pays Quote immediately and receives Asset net of the 0.1% taker fee. The quoted input and output reflect the fee and rounding.
- **Rent** receives Asset and locks Quote principal. The opening fixes the full-term rental yield in Asset. To recover Quote, the owner must repay the Asset principal and accrued Asset yield **before** maturity. If the rental expires, the renter keeps the Asset already received and forfeits the locked Quote. Core applies the conversion fee for each provider allocation at settlement.

## Integrations

- **MCP** offers hosted tools with Uniswap integration. An authenticated Agent Wallet connection adds `wallet` to check wallet status and `execute` to validate, simulate, sign and submit an operation. [Public MCP endpoint](https://mcp.yld.cx) · [MCP documentation](https://github.com/yld-cx/yield-orders/tree/main/infra/workers/mcp) · [Agent Wallet setup](https://yld.cx/agents)
- **CLI** runs locally and returns JSON. Use `npx @yld-cx/skills --help` to discover commands.
- **TypeScript API** exposes the same local operations through `createSkills()`. Use an external wallet to sign and submit plans from the CLI or API.

Public MCP and public `/price` share 60 requests per minute per IP. Authenticated MCP has 60 requests per minute per Agent Wallet and chain, shared by its signers. Internal price lookup is covered by the calling MCP request. Signer generation allows 8 requests per minute per IP. Invalid authentication and first-time onchain authorization checks each have a separate limit of 20 per minute per IP. On HTTP 429, wait for `Retry-After` before retrying.

## Discover and quote

Run `npx @yld-cx/skills --help` and `npx @yld-cx/skills <command> --help` for JSON command and option schemas. Amounts, raw amounts, and IDs use decimal strings. Onchain timestamps and transaction deadlines use Unix seconds. Reference-price timestamps, `quotedAt`, and `expiresAt` use Unix milliseconds.

```sh
npx @yld-cx/skills protocol
npx @yld-cx/skills networks
npx @yld-cx/skills markets --chain base --offset 0 --limit 10
npx @yld-cx/skills book --chain base --base-tick=-196000 \
  --token-a 0x4200000000000000000000000000000000000006 \
  --token-b 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913
npx @yld-cx/skills balances --chain base --account "$ACCOUNT" --tokens "$ASSET" --tokens "$QUOTE"
npx @yld-cx/skills portfolio --chain base --account "$ACCOUNT"
npx @yld-cx/skills quote --chain base --operation rent --tick-id "$TICK_ID" --amount 0.001
```

The book reads occupied levels from the deployed Lens and its liquidity bitmap. Each Pair is defined by sorted tokens, the fixed 100-tick spacing and the term. Within a Pair, a Tick is defined by direction and price tick. Inspect `window.complete`, bids, asks and each level's available quantity. A successful empty window means no discovered ticks in that window. Defaults are 100 ticks per step and seven days. The example uses an illustrative base tick. Omit it to use a live reference when available. Change `--base-tick`, `--radius` or `--duration-days` to explore more levels. Canonical ticks use ascending token-address order. Direction 1 uses the negative of the canonical tick. Pass negative values with `=`, as in `--base-tick=-196000`. A returned `referencePrice` is `quoteToken` per `baseToken` in ascending address order. Pass it through `--reference-price` or use the returned `--base-tick` in either token order. A new Limit quote takes `--token-a`, `--token-b`, `--asset`, `--price`, `--duration-days` and `--amount` in place of `--tick-id`. The price is in Quote per deposited Asset.

Use Swap and Rent quotes to evaluate the same liquidity with different outcomes. Choose explicit caps after reviewing a quote. For Repay, quote by `--position-id` and leave headroom for the increase in accrued yield until inclusion. The latest chain timestamp determines availability. Quotes can change with settlement or competing transactions.

### Optional indexed data

All three integrations offer `tokens` for metadata and indicative USD prices, `events` for indexed protocol history with `nextCursor`, and `ticks` to scan indexed active liquidity across markets. Event and tick pages are cached for five minutes. Tick pages start at zero and wrap. Use `groupBy: "market"` to interleave directional markets by rank. Confirm any candidate with `book` and simulation before trading. [Tick filters and pagination](https://github.com/yld-cx/yield-orders/tree/main/infra/workers/data#active-ticks)

```sh
npx @yld-cx/skills tokens --chain-id 8453 --addresses "$ASSET"
npx @yld-cx/skills events --chain-id 8453 --event-names Supplied --limit 10
npx @yld-cx/skills ticks --chain-ids 8453 --group-by market --limit 8 --page 0
```

## Prepare, simulate and submit

Use `--operation provide|grid|rent|swap|market_swap|resolve|repay|withdraw|collect|close|settle` with `prepare` and `simulate`.

```sh
npx @yld-cx/skills prepare --chain base --account "$ACCOUNT" \
  --operation swap --tick-id "$TICK_ID" --amount 0.001 --max-quote-in "$MAX_QUOTE"
npx @yld-cx/skills simulate --chain base --account "$ACCOUNT" \
  --operation swap --tick-id "$TICK_ID" --amount 0.001 --max-quote-in "$MAX_QUOTE" --atomic
npx @yld-cx/skills status --chain base --hash "$TRANSACTION_HASH"
```

If the RPC supports batch simulation, `--atomic` simulates the approvals and protocol call together. Without it, simulation requires existing onchain approvals. Set `YLD_RPC_URL` to prefer a compatible read-only RPC. Remote endpoints fall back to the selected chain's viem default on provider failures, and loopback endpoints stay pinned to the local fork. A simulation is a snapshot. The wallet pays gas even on a revert.

Review the plan's chain, sender, destinations, input, limits and deadline. Authorize and send it using your wallet. When the unsigned plan includes `dataSuffix`, set it on the Viem client before signing or pass it as the ERC-5792 batch capability. Wallets with native atomic batching can execute all listed calls in order as one batch. A sequential wallet can confirm approvals in order, then refresh and simulate before sending the final protocol call. The final call includes any required protocol initialization atomically. Confirmed approvals may survive rejection or failure of a later transaction. Never split the final multicall. Use `status` to check the receipt. If a wallet has uncertain submission status, check its hash and nonce before trying again.

## Manage positions

Use `portfolio` to identify Tick IDs, rental IDs, available and working Asset, claimable proceeds, maturity and repayment requirements. Preserve `blockNumber` while paging if you need one snapshot.

- Repay takes `--position-id` and `--max-yield-asset`. Pass `--amount` to repay part of the remaining Asset and unlock a proportional share of Quote. Omit it to repay in full. To renew a rental, repay before maturity and confirm the receipt. Then quote and open a new Rent at an available Tick with fresh terms and a new deadline.
- Withdraw takes `--tick-id`, `--amount` and optional `--min-asset-out` and `--min-quote-out`. For Linked liquidity use `--linked` with `--shares` in raw share units. Available principal can return immediately. Working principal enters Exit and resolves as rentals settle.
- Collect takes `--tick-id` and pays claimable Asset and Quote. Pass `--linked` for a Linked position. Supply and Collect reset the provider vesting timestamp.
- Close takes `--position-id` and is permissionless at or after maturity. Settle takes `--tick-id` and processes the next expired rental at that Tick in settlement order.

Use the transaction receipt and a refreshed portfolio to verify the result.

## Linked liquidity, Grid, Flash and Multiply

Regular liquidity supplies a directional Tick. Add `--linked` to Provide to supply shares in both directions. The paired price tick is `100 − priceTick` in the opposite direction. Linked positions reinvest net conversion proceeds into the opposite leg. The portfolio shows shares, both legs and position groups by Pair.

Use `prepare --operation grid` with one Pair, an Asset and matching repeated `--prices` and `--amounts` options. All levels must use the same rental duration and liquidity mode. Grid initialization and deposits execute in one Core multicall. Use `simulate --operation grid` to check the wallet batch.

Use `flash --token "$TOKEN" --amount 1 --callback "$BORROWER" --data "$CALLBACK_DATA"` to construct and simulate a call from a deployed borrower implementing `onYieldOrdersFlash`. The borrower calls Core and Core pulls principal plus the returned fee from it during the same transaction. The tool returns the call for composition inside the borrower.

Use `multiply --token "$TOKEN" --account "$OWNER"` to read a Position Account. Use `--action open --side pump --amount 10 --multiplier 2` to simulate an opening, or `--action close` to simulate settlement. Amount is additional capital in the market's USD token. Submit the returned atomic batch from the Position Account owner to authorize its Safe transaction. Opening and closing use the deployed Multiply contract, canonical Safe code and Morpho funding.

## Market swaps and arbitrage

`market_swap` is an exact-input Uniswap swap outside the Yield Orders book. It supports validated ERC-20 routes across V2, V3 and V4. The local CLI needs `UNISWAP_API_KEY` to quote or prepare it. Quote with `tokenIn`, `tokenOut`, the actual account and an input `amount`. Set `slippage` as a percentage up to 1%. The default is 0.5%. After reviewing the quote, use its `minimumOutput.amount` as the output floor. For example, if it is `"12.34"`, pass `--min-amount-out 12.34` in the CLI or `minAmountOut: "12.34"` in MCP. Prepare or simulate the swap and its Permit2 approvals as one atomic batch.

On networks with a configured YieldResolver deployment, `resolve` can take a `tickId`, up to eight `tickIds`, or `tokenA` and `tokenB` to scan the bounded book around its reference price. It uses available Morpho flash liquidity and sends surplus to the operation account. Review the expected net profit, deadline and per-order results. Set `minProfitUsd` to require a higher estimated net result. A partial batch can spend gas and resolve fewer ticks than expected.

## Autonomous Agent Wallet execution

Authenticated MCP URLs, including existing `v1` URLs, grant autonomous execution authority while broadcasting is enabled and the signer is authorized onchain. Treat the full URL as a bearer credential. The signer can spend all Safe funds and remove any other owner, including the main wallet.

Use `wallet` to check the server's `broadcastingEnabled` switch, gas funding and the EntryPoint nonce. Use `simulate` independently to inspect the plan and estimated gas cost. Calling `execute` confirms the operation. The Worker validates and simulates it, checks gas funding, then signs and submits it. For `rent`, `swap`, and `withdraw`, an omitted deadline defaults to five minutes from chain time when preparing the plan. The Safe pays EntryPoint v0.7 gas from its ETH or deposit, even when the signer holds zero ETH.

Use `status` on the same chain with the returned `userOperationHash` before retrying. For retryable requests, pass `expectedNonce` from `wallet` or `simulate` and keep that value on any retry.
