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

Each Market is an unordered token pair with a shared two-sided price grid. The grid spacing is 100 ticks (about 1.005%); the Rent term is exactly seven days. The supported canonical boundaries are −690,800 to +690,800 (13,816 cells), so both conversion directions of every cell remain mathematically executable. TERM is a global constant, not a Market parameter. The first successful Swap initializes REF; subsequent buys of token0 can only move REF up and sells of token0 can only move REF down. Swap retains global best-materialized-price priority, including price improvement on either side of REF.

| Action   | Description                                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Provide  | Supply one cell (Limit) or multiple cells (Range); active conversion proceeds reinvest in the opposite direction.                 |
| Swap     | Pay Quote and receive Asset immediately.                                                                                          |
| Rent     | Receive Asset and lock full Quote for seven days.                                                                                 |
| Repay    | Return part or all of Asset plus elapsed Yield; unlock Quote.                                                                     |
| Renew    | Repay and re-rent a specified portion or all remaining Asset atomically into a new order ID with a fresh term.                    |
| Exit     | Burn shares and reserve principal. Available principal is funded immediately; Working principal is funded FIFO within seven days. |
| Withdraw | Claim funded principal.                                                                                                           |
| Collect  | Claim eligible funded Yield and, optionally, funded principal.                                                                    |

At maturity, remaining locked Quote funds providers, Exit first, then Active. Settlement materializes lazily when the affected cell is next synchronized; no individual Close or keeper is required. Swap may execute at REF, but Rent has zero capacity at REF and on the wrong side. The first aligned rentable price is one grid away, with a 10% Active Working target; capacity saturates at ten grids. Yield is priced by directional utilization and distance. Funded Yield vests over seven days under the protocol's vesting rules.

No fixed cell, fill, Rent-leg, candidate or ticket-batch limit is imposed. Mathematical bounds and chain execution limits still apply. Repay processes only the affected outstanding legs using a cursor. Large orders can be repaid or renewed in smaller transactions; the original maturity is not extended for the unrenewed remainder. Exit and claims remain independently executable by cell.

## Architecture

| Component     | Responsibility                                     |
| ------------- | -------------------------------------------------- |
| `YieldOrders` | Core state, custody and economic actions           |
| `YieldEngine` | Single linked library for execution and accounting |
| `YieldLens`   | Read-only discovery and previews                   |
| `YieldFlash`  | Generic Safe-authorized strategy execution         |

`PriceGrid`, `TimeGrid`, `ProductSum`, `YieldMath`, `Uint512` and `FillBuffer` are internal libraries. `Constants.sol` defines immutable parameters. Range is native to Core; Multiply and Resolver are SDK strategies using Safe v1.5.0 and optional native Flash. Direct protocol actions require neither Safe nor an indexer.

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

Lens previews report materialized liquidity and flag due maturities. `meetsLimits` checks user limits, while the separate `admission` enum is `Unknown = 0`, `Pass = 1`, or `Fail = 2` for the token-wide accounting cap. Due maturities can make admission unknown. Simulate the actual Core action before submission. A simulation is not an execution guarantee. Decode the `RentOpened` receipt event and read the resulting order onchain.

### Approvals and other actions

Approve `YieldOrders` for the required tokens, not Lens or YieldFlash. Provide may need both tokens; Swap/Rent need Quote; Repay needs Asset plus accrued Yield. Renew may also require additional Quote. Call `repay(id, amount, maxYield, deadline)` for an explicit amount. Call `renew(id, amount, limits, maxAdditionalQuote, maxAccruedYield, deadline)` to repay that amount and open a replacement order, returning `(newId, TradeResult)`. Replacement fill must be complete for the selected amount; if it fails, the whole action reverts. `fund` transfers the caller's tokens using Core allowance; `multicall` batches Core calls atomically with the same caller.

Use `YieldLens` for Market, book, Range, provider, order and ticket reads. `orderState(id)` (Lens `order(id)`) returns an O(1) header with cursor, legCount, remainingAsset, remainingQuote, live and redeemableQuote; after maturity, unpaid amounts are historical and redeemableQuote is zero. Read legs through `orderLegs(id, offset, count)`, starting at the cursor when managing a live Rent. Lens `book` returns `(cells, hasMore, nextLower)`; resume inclusively at nextLower. Request chain/RPC-appropriate page and batch sizes. Core emits `Repaid(oldId, ...)`, `RentOpened(newId, ...)` and `Renewed(oldId, newId, amount, newEnd)` for Renew. A materialized Swap preview does not include undiscovered unsynchronized opposite inventory; the strict global priority rule can reject better materialized prices outside the caller interval. Use `sync` for cell-local maturity settlement. Withdraw and Collect support token masks (1 = token0, 2 = token1, 3 = both), so a healthy token can be claimed independently. An unselected token must have a zero minimum payout.

The exact ABI and limits are in [`abi/`](abi/) and the [Ethereum specification](../../spec/ethereum.md). Events can support discovery and history; known-ID and known-cell settlement does not depend on an indexer.

### Flash integration

Core `flash` supplies physical custody atomically and pulls principal plus the Flash fee from the initiating caller. Authenticate the Core and active context in callbacks. For Safe strategies, enable `YieldFlash` through authorized Safe administration and call `execute(Plan)` from the Safe. Plans bind chain, Core, Safe and deadline, and enforce supplied final balance assertions after repayment. Each Action includes `returnPolicy`: `CallSuccess = 0` for generic calls, `ERC20Bool = 1` for a canonical true return, or `ERC20BoolOrEmpty = 2` for explicitly compatible code-bearing tokens returning true or no data. Use the appropriate policy and balance assertions for critical transfers and strategy outcomes; false or malformed token returns revert. No fixed action, assertion or metadata byte-count cap is enforced; plans must fit the actual execution environment. Safe allowances are independent of owner allowances.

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
