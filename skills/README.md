# @yld-cx/skills

Yield Orders agent instructions, CLI, and TypeScript API. Read the Skill for protocol mechanics and trading workflows. [SKILL.md](https://github.com/yld-cx/yield-orders/blob/main/skills/SKILL.md)

[Yield Orders app](https://yld.cx) · [Source code](https://github.com/yld-cx/yield-orders)

- **Hosted MCP** connects agents to Yield Orders and Uniswap without a local API key. It shares the `tokens`, `events`, and `ticks` tools with the CLI and TypeScript API. Authenticated Agent Wallet URLs, including existing URLs, grant autonomous execution while broadcasting is enabled and the signer remains authorized onchain. [Public MCP endpoint](https://mcp.yld.cx) · [MCP documentation](https://github.com/yld-cx/yield-orders/tree/main/infra/workers/mcp) · [Agent Wallet setup](https://yld.cx/agents)
- **CLI** is a local JSON interface for scripts and agents.
- **TypeScript API** provides the same operations in Node.js and Cloudflare Workers via `createSkills()`. Both package interfaces produce unsigned plans for an external wallet.

```sh
npx @yld-cx/skills --help
npx @yld-cx/skills markets --chain base
npx @yld-cx/skills prepare --help
```

```ts
import { createSkills } from "@yld-cx/skills";

const yld = createSkills();
const { markets } = await yld.markets({ chain: "base" });
const liquidity = await yld.book({
  chain: "base",
  tokenA: markets[0].token0,
  tokenB: markets[0].token1,
});
```

The API and CLI provide `protocol`, `networks`, `markets`, `price`, `book`, `balances`, `portfolio`, `quote`, `prepare`, `simulate` and `status`. `createSkills` uses the selected chain's viem default RPC unless you supply a custom public client. The CLI tries `YLD_RPC_URL` first and falls back to viem's default on remote RPC failures. Loopback endpoints stay pinned for local fork work. Skills returns ordered unsigned calls with JSON-safe amounts. Use an external wallet to authorize and submit them.

`tokens` reads indexed metadata and indicative USD prices. `events` returns indexed history and `nextCursor`. Use `ticks` for an optional scan of active tick snapshots across markets. Its zero-based pages wrap, and successful event and tick pages are cached for five minutes. Verify liquidity with `book` and simulation before trading. The API defaults to the public Data Worker. Supply `dataFetch` and optionally `dataOrigin` to use a different transport. [Data API and tick parameters](https://github.com/yld-cx/yield-orders/tree/main/infra/workers/data#active-ticks)

Skills uses a locally configured Uniswap API key with USD metadata from the public Data Worker. When a local key is absent, it reads indicative prices from hosted MCP. Set `UNISWAP_API_KEY` for local Uniswap calls in the CLI or pass `uniswapApiKey` to `createSkills()` to quote, prepare, or simulate `market_swap` and `resolve`.

Run `yld networks` for supported networks and pass the relevant slug with `--chain`. `status --user-operation-hash` follows a Safe Agent Wallet ERC-4337 v0.7 operation on the selected chain. A local `BUNDLER_RPC_URL` selects another v0.7-compatible bundler on that chain.

Remote RPC reads use JSON-RPC batching and Multicall3 for compatible calls. Skills retries transient failures once after trying the configured endpoints and gives each operation a 30-second RPC budget.

Build from the repository with `npm run setup` followed by `npm run build` in this directory. Run `node dist/cli.js --help` to use the built CLI directly. The npm build bundles the private SDK and deployment manifest. `npm pack` includes the executable, API, TypeScript declarations and agent instructions.
