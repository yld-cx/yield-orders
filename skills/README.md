# @yld-cx/skills

Yield Orders agent instructions, CLI, and a read-only TypeScript API for Node.js and Cloudflare Workers. See [SKILL.md](SKILL.md) for protocol mechanics and workflows.

[Yield Orders app](https://yld.cx) · [Source code](https://github.com/yld-cx/yield-orders)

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

The book uses the shared 100-tick grid and a seven-day default. Pass `--base-tick` or `--reference-price` for an explicit override. Otherwise Skills reads the indicative Uniswap reference from MCP or from a locally configured `UNISWAP_API_KEY`. The local CLI needs its own `UNISWAP_API_KEY` to quote, prepare, or simulate `market_swap` and `resolve`. Hosted MCP uses the Worker's key. Reference prices and indexed data provide context for live onchain quotes and simulation.

`market_swap` prepares exact-input V2 and V3 swaps with Permit2. Use `--slippage` to set the tolerance as a percentage up to 1%. The default is 0.5%. `resolve` prepares bounded YieldResolver batches on supported deployments and checks profit net of estimated gas. Skills produces an unsigned plan for both. Run `yld networks` for supported networks and pass the relevant slug with `--chain`. `status --user-operation-hash` follows an ERC-4337 operation on the selected chain. A local `BUNDLER_RPC_URL` selects another bundler on that chain.

Remote RPC reads use JSON-RPC batching and Multicall3 for compatible calls. Skills retries transient failures once after trying the configured endpoints and gives each operation a 30-second RPC budget.

Build from the repository with `npm run setup` followed by `npm run build` in this directory. Run `node dist/cli.js --help` to use the built CLI directly. The npm build bundles the private SDK and deployment manifest. `npm pack` includes the executable, API, TypeScript declarations and agent instructions.
