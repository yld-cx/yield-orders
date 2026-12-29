# Yield Orders v0.7 - Ethereum / EVM L2s

> **Trade tokens, earn rental Yield and multiply without liquidations.**

Yield Orders is an immutable, permissionless liquidity primitive for creating Liquidity Rental Markets, where the same liquidity can be traded or rented to generate Yield. Rent locks full Quote for up to seven days. Repay Asset and elapsed Yield to recover Quote, or settle at the agreed price at maturity. No external oracles, LTV, price-triggered liquidations or upgrade authority.

Visit [yld.cx](https://yld.cx).

## Deployments

Deployment configuration and chain-specific records are maintained in [`deployments/config.json`](deployments/config.json).

The v0.7 contract will be deployed at **`0x00007...`** on:

| Network         | Chain ID | Explorer                                                        |
| --------------- | -------- | --------------------------------------------------------------- |
| Ethereum        | `1`      | [Etherscan](https://etherscan.io/address/0x00007...#code)       |
| Base            | `8453`   | [BaseScan](https://basescan.org/address/0x00007...#code)        |
| Robinhood Chain | `4663`   | [RobinScan](https://robin.etherscan.io/address/0x00007...#code) |

## How it works

Each Market is an unordered token pair with a shared two-sided price grid. The grid spacing is 100 ticks (about 1.005%); the Rent term is exactly seven days. The first successful Swap initializes the reference price, and subsequent Swaps update it.

| Action   | Description                                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Provide  | Supply one cell (Limit) or multiple cells (Range); active conversion proceeds reinvest in the opposite direction.                 |
| Swap     | Pay Quote and receive Asset immediately.                                                                                          |
| Rent     | Receive Asset and lock full Quote for seven days.                                                                                 |
| Repay    | Return part or all of Asset plus elapsed Yield; unlock Quote.                                                                     |
| Renew    | Repay and re-rent the remaining Asset atomically with a fresh term.                                                               |
| Exit     | Burn shares and reserve principal. Available principal is funded immediately; Working principal is funded FIFO within seven days. |
| Withdraw | Claim funded principal.                                                                                                           |
| Collect  | Claim eligible funded Yield and, optionally, funded principal.                                                                    |

At maturity, remaining locked Quote funds providers, Exit first, then Active. No manual renter Close is required. Rent capacity increases with distance from the reference price; Yield is priced by directional utilization and distance. Funded Yield vests over seven days under the protocol's vesting rules.

## Architecture

| Component     | Responsibility                                     |
| ------------- | -------------------------------------------------- |
| `YieldOrders` | Core state, custody and economic actions           |
| `YieldEngine` | Single linked library for execution and accounting |
| `YieldLens`   | Read-only discovery and previews                   |
| `YieldFlash`  | Generic Safe-authorized strategy execution         |

`PriceGrid`, `TimeGrid`, `ProductSum`, `YieldMath` and `Uint512` are internal libraries. `Constants.sol` defines immutable parameters. Range is native to Core; Multiply and Resolver are SDK strategies using Safe v1.5.0 and optional native Flash. Direct protocol actions require neither Safe nor an indexer.

## Integrate with viem

```sh
npm install @yld-cx/ethereum-protocol@0.7.0 viem
```

Use the version-matched package once published. The following example assumes configured viem clients, an authorized account, a verified Core and Lens on the selected chain, and an existing Market.

```ts
import { encodeAbiParameters, getAddress, keccak256, type Abi } from "viem";
import ordersAbi from "@yld-cx/ethereum-protocol/abi/YieldOrders.json" with { type: "json" };
import lensAbi from "@yld-cx/ethereum-protocol/abi/YieldLens.json" with { type: "json" };

// Sort by address value, not token symbol or display order.
const [token0, token1] = [getAddress(tokenA), getAddress(tokenB)].sort((a, b) =>
  BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
);
const market = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }], [token0, token1]));

const state = await publicClient.readContract({
  address: core,
  abi: ordersAbi as Abi,
  functionName: "marketState",
  args: [market],
});
```

If the Market does not exist, `marketState` reverts with `InvalidInput`; simulate and submit `createMarket(token0, token1)` to create it. Creation does not supply liquidity or initialize the reference price. Distinguish an absent Market from RPC and deployment errors.

### Preview and execute Rent

```ts
// All limits and raw token amounts come from the user's request.
const direction = 0; // receive token0, lock token1
const limits = {
  price: { minTick, maxTick },
  target,
  maxQuote,
  maxYield,
  minAsset,
  partialFill: false,
};

const preview = await publicClient.readContract({
  address: lens,
  abi: lensAbi as Abi,
  functionName: "previewMaterializedRent",
  args: [market, direction, requestedAsset, limits],
});

// After confirming the necessary Quote allowance to Core:
const { request } = await publicClient.simulateContract({
  address: core,
  abi: ordersAbi as Abi,
  functionName: "rent",
  account,
  args: [market, direction, requestedAsset, limits, deadline],
});
const hash = await walletClient.writeContract(request);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
if (receipt.status !== "success") throw new Error("Rent failed");
```

Use raw token integers (`bigint`), exact decimals and canonical ticks. Direction 0 delivers token0 at the cell's upper boundary; direction 1 delivers token1 at the reciprocal lower boundary. Rent searches inward from the selected target toward the reference price. `maxYield` protects full-term Asset Yield. Use explicit limits and an absolute Unix-second deadline.

Lens previews report materialized liquidity and flag due maturities; simulate the actual Core action before submission. A simulation is not an execution guarantee. Decode the `RentOpened` receipt event and read the resulting order onchain.

### Approvals and other actions

Approve `YieldOrders` for the required tokens, not Lens or YieldFlash. Provide may need both tokens; Swap/Rent need Quote; Repay needs Asset plus accrued Yield. Renew may also require additional Quote. `fund` transfers the caller's tokens using Core allowance; `multicall` batches Core calls atomically with the same caller.

Use `YieldLens` for Market, book, Range, provider, order and ticket reads. Use `sync` for cell-local maturity settlement. Withdraw and Collect support token masks (1 = token0, 2 = token1, 3 = both), so a healthy token can be claimed independently. An unselected token must have a zero minimum payout.

The exact ABI and limits are in [`abi/`](abi/) and the [Ethereum specification](../../spec/ethereum.md). Events can support discovery and history; known-ID and known-cell settlement does not depend on an indexer.

### Flash integration

Core `flash` supplies physical custody atomically and pulls principal plus the Flash fee from the initiating caller. Authenticate the Core and active context in callbacks. For Safe strategies, enable `YieldFlash` through authorized Safe administration and call `execute(Plan)` from the Safe. Plans bind chain, Core, Safe and deadline, and enforce final balance assertions after repayment. Safe allowances are independent of owner allowances.

## Fees and token compatibility

| Action                      |   Fee |
| --------------------------- | ----: |
| Swap taker                  |  0.1% |
| Active conversion           | 0.01% |
| Exit conversion at maturity |  0.1% |
| Funded Yield                |    1% |
| Native Flash                | 0.01% |

Fees round down in raw token units. Rent has no upfront fee; Renew has no additional fee. Gas and external execution costs are separate. See the [protocol specification](../../spec/protocol.md) for precise fee scopes, vesting and rounding.

Market creation is permissionless. ERC-20 transfers enforce observable exact balance changes, but incompatible or malicious tokens can still cause loss or block affected actions. Use wrapped native tokens. No admin rescue exists. No liquidation does not mean no market risk.

## Development

Node.js >=24; Solidity 0.8.38, Cancun, optimizer 200 runs, via IR.

From `protocol/ethereum`:

```sh
npm ci
npm run build
npm run typecheck
npm test
npm run test:gas
npm run size
npm run abi:export
```

## Deterministic deployment

Configure the immutable fee recipient and infrastructure in `deployments/config.json`. All deployment actions use the same TypeScript entrypoint. Mine is optional; Plan calculates and pins identities, mining a missing vanity salt if needed. Check validates infrastructure, bytecode, links and occupancy; Deploy repeats the checks and records verified creation evidence. Verify submits source verification.

```sh
npm run deploy:mine
npm run deploy:plan

npm run deploy:check:base
npm run deploy:check:ethereum
npm run deploy:check:robinhood

# After release approval and explicit acceptance of public CREATE3 salt risk:
YLD_ACCEPT_PUBLIC_CREATE3=true npm run deploy:base
YLD_ACCEPT_PUBLIC_CREATE3=true npm run deploy:ethereum
YLD_ACCEPT_PUBLIC_CREATE3=true npm run deploy:robinhood

npm run verify:base
npm run verify:ethereum
npm run verify:robinhood
```

Use `YLD_DEPLOYER` for the deployment signing key, `ETHERSCAN_API_KEY` for source verification, and `BASE_RPC_URL`, `ETHEREUM_RPC_URL` or `ROBINHOOD_RPC_URL` for RPC overrides. `YLD_DEPLOY_TARGET` optionally selects an individual component. Only deployments including YieldFlash require Safe infrastructure. Never commit signing keys.

Public CREATE3 salts can be consumed by another caller. Unexpected occupancy blocks deployment; never overwrite pinned identities silently. Rerun with the same pins to recover verified deployments. See the [Ethereum specification](../../spec/ethereum.md) for deployment checks and release requirements.

## References

- [Protocol specification](../../spec/protocol.md)
- [Ethereum specification](../../spec/ethereum.md)
- [Product specification](../../spec/product.md)
- [Solana specification](../../spec/solana.md)
