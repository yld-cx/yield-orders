# yld.cx

Provide liquidity, rent or swap tokens, and manage your yield orders.

Use Node.js 24+. Run commands from `product/`.

## Development

```sh
npm ci
cp .env.example .env.local
npm run dev
```

## Production

```sh
npm run build
npm start
```

## Checks

```sh
npm run check
npm exec playwright install chromium
npm run test:browser
PLAYWRIGHT_SERVER=development npm run test:browser
```

See [Market UI and reference caching](docs/market-ui.md) for product settings, discovery and execution behavior.

## Agent Wallets

Open [Agent Wallets](https://yld.cx/agents) with a connected wallet on Ethereum, Base, or Robinhood Chain. The main wallet starts as the sole owner of a deterministic Safe. Connecting an agent adds its signer as a second owner while the threshold stays at one. Either owner can spend all funds and remove the other owner. Use **Replace** to rotate the signer in one transaction and **Revoke** to disconnect it.

Fund the Safe with ETH for execution, then use its MCP URL in your agent. Authenticated MCP URLs, including existing URLs, are bearer credentials that grant autonomous execution while broadcasting is enabled and the signer stays authorized onchain. The signer can hold zero ETH. The main wallet can be an EOA or a smart account. It authorizes ownership changes and withdrawals using its usual transaction approval flow. [Network and MCP setup](../infra/workers/mcp/README.md#integration)
