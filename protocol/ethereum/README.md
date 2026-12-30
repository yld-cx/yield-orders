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

The exact ABI is exported in [`abi/`](abi/). See the [Ethereum specification](../../spec/ethereum.md) for architectural requirements and the [protocol specification](../../spec/protocol.md) for canonical accounting. Events may support receipt decoding and history, but current ownership discovery and settlement do not depend on event indexing.

### List positions without an indexer

Provide and Rent are the two ownership types. An Exit is part of the original Provide account, not another portfolio position. Core stores append-only owner references, using a packed permanent registration bitmap (256 cells per word per owner and Market) to deduplicate Provide accounts. Rent IDs are registered on Rent and replacement Renew. FIFO tickets are registered under their original provider cell, across both directions. The arrays retain resolved references; no financial operation scans an owner's history.

| Core getter                                           | Return                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------- |
| `getProvidePositions(owner, offset, limit)`           | `ProviderRef[]` (`bytes32 market`, `int24 lower`)                   |
| `getRentPositions(owner, offset, limit)`              | `uint256[]` existing Rent order IDs                                 |
| `getExitTickets(owner, market, lower, offset, limit)` | `uint256[]` internal FIFO ticket IDs for that provider-cell account |

Pages are insertion-order slices of `min(limit, length-offset)` entries if offset is below length. Empty, exhausted or zero-size requests return an empty array. A short page ends traversal; an exactly full last page is followed by an empty page. Use RPC-appropriate page sizes and a common block when combining pages and balances. No new position IDs, Market registry, count getter, global ID scan or event processing is needed. A known token pair resolves its Market as in the example above.

```ts
import type { Address, Hex } from "viem";

type ProviderRef = { market: Hex; lower: number };
const blockNumber = await publicClient.getBlockNumber();
const owner: Address = account.address; // or the actual Safe that owns the position
const limit = 64n; // SDK-selected page size, not a protocol cap
const coreRead = { address: core, abi: ordersAbi as Abi, blockNumber };
const lensRead = { address: lens, abi: lensAbi as Abi, blockNumber };

async function* pages<T>(read: (offset: bigint) => Promise<readonly T[]>) {
  for (let offset = 0n; ;) {
    const page = await read(offset);
    if (page.length === 0) return;
    yield page;
    if (BigInt(page.length) < limit) return;
    offset += BigInt(page.length);
  }
}

// Read and present each Provide page incrementally.
for await (const page of pages<ProviderRef>(
  async (offset) =>
    (await publicClient.readContract({
      ...coreRead,
      functionName: "getProvidePositions",
      args: [owner, offset, limit],
    })) as readonly ProviderRef[],
)) {
  for (const { market, lower } of page) {
    const provider = await publicClient.readContract({
      ...lensRead,
      functionName: "provider",
      args: [market, lower, owner],
    });
    for await (const tickets of pages<bigint>(
      async (offset) =>
        (await publicClient.readContract({
          ...coreRead,
          functionName: "getExitTickets",
          args: [owner, market, lower, offset, limit],
        })) as readonly bigint[],
    )) {
      for (const id of tickets) {
        const claim = await publicClient.readContract({
          ...lensRead,
          functionName: "materializedExit",
          args: [id],
        });
        // Accumulate incremental ticket funding into this provider view.
      }
    }
    // Present the provider and accumulated claims; do not filter on shares alone.
  }
}

for await (const page of pages<bigint>(
  async (offset) =>
    (await publicClient.readContract({
      ...coreRead,
      functionName: "getRentPositions",
      args: [owner, offset, limit],
    })) as readonly bigint[],
)) {
  for (const id of page) {
    const order = await publicClient.readContract({
      ...lensRead,
      functionName: "order",
      args: [id],
    });
    // Filter the active view by order.live, not existence of an ID.
  }
}
```

This is a read-flow example, not a complete SDK implementation. In production, use typed ABIs, bounded parallel reads, incremental rendering and explicit incomplete/error states. A wallet and a managed Safe are different owners; the caller must first discover or know the managed Safe address. Deterministic address lookup alone is not complete Safe enumeration; managed-account recovery remains an SDK/product integration requirement.

### Provider balances and FIFO claims

`YieldLens.provider(market, lower, owner)` exposes `account`, `principalX36`, `fundedYieldX36`, `eligibleYieldX36`, `age`, `availablePrincipalX36`, `workingPrincipalX36` and `cellHasDueMaturities`. Principal excludes pending/funded Exit. Available and Active Working use separate X36 proportional floors matching Core burn arithmetic; `principalX36` is their sum. `previewExitPrincipal(market, lower, owner, shares)` returns `(available, working)` X36 buckets for the selected burn at the materialized state. It is not a full Exit execution preview or validation of the timestamp, minimum-share or minimum-payout guards; simulate actual `exit` for post-sync effects.

`YieldLens.materializedExit(ticketId)` returns the original ticket, `fundedThrough`, incremental `assetPrincipalX36` and `quotePrincipalX36`, `newVestedYieldX36`, `newForfeitedYieldX36`, and a due-maturity flag. Decode a wide coordinate as `(hi << 256n) + lo`. For one provider account, combine all ticket pages and the provider view at the same block:

- Pending principal (original Asset direction): sum `ticket.end - fundedThrough` using wide decoded coordinates.
- Funded principal: start with `account.principal` once; add each unprocessed `assetPrincipalX36` to the ticket's Asset direction and `quotePrincipalX36` to the opposite token.
- Funded/eligible provider Yield: start with the corresponding provider view totals (which include pooled vested credit); add `newVestedYieldX36` to both totals in the ticket's Asset denomination. Do not treat `newForfeitedYieldX36` as payable Yield.
- `ticket.processed` is already crystallized FIFO funding, **not cash withdrawn**. Do not count it a second time or hide a fully processed ticket's remaining pooled credits.

Use bigint and sum applicable X36 credit types before the whole-token payout floor. Materialized balances may differ from actual post-sync execution; simulate the selected claims. An account with zero shares can still hold pending or funded rights. Only filter resolved records after examining authoritative account balances and ticket state. Fractional residuals remain backed even if current whole-unit payout is zero.

`exit(market, lower, shares, minImmediateX36, deadline)` burns selected shares, credits Available immediately and returns up to two pending ticket IDs. Zero denotes no ticket for that direction. `withdraw(market, lower, owner, tickets, recipient, tokenMask, minimum)` and `collect(market, lower, tickets, active, principal, recipient, tokenMask, minimum)` process only selected local tickets, then debit eligible pooled credits. Empty ticket lists can claim previously credited balances. Select bounded batches of IDs and token mask; never require all historical tickets or earlier owners to be processed. An ordinary Withdraw does not reset Active Yield vesting. A Collect selecting Active Yield can reset the shared timestamp; Exit first when combining with an early Active Collect.

Exit recipient authorization persists across full Exit, withdrawal and re-entry until explicitly revoked using the zero address.

### Repayment estimates and admission

For an exact Repay estimate, read `orderState(id)` and outstanding `orderLegs(id, offset, count)` from its cursor, at a common block. Use the actual selected positive Asset amount. For each touched leg and repaid amount `x`, `quoteReleased = leg.quote*x/leg.asset` (integer floor), `exposure = leg.exposure+x*max(1, blockTimestamp-order.start)`, and `grossYield = ceil(leg.fullYield*exposure/(leg.initialAsset*604800))-leg.charged`. Sum gross Yield and released Quote over the touched prefix, not every historical leg. Reject expiry; a full repayment uses remainingAsset. This is an SDK calculation, not a dedicated Lens Repay selector. Simulate the intended actual Repay or Renew, re-quote after changes and split actions by actual gas. Per-action Yield fee rounding differs from cumulative per-leg gross billing.

Lens admission previews separately check the numeric headroom. Compute `used=liabilityX36+2*workingX36`, `cap=10^30*10^36`; check `used<=cap` and `rawIncrease<=(cap-used)/10^36` before scaling. Rent checks gross Asset and gross Quote increases in their respective tokens; Swap checks net opposite Quote increase. This avoids overflow on extreme hypothetical Quote. A passing estimate is not execution approval; due maturity can make admission Unknown.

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

The targeted discovery/preview regression suite is `test/Discovery.ts`; `test/Gas.ts` measures execution and discovery costs. Run a fresh production build, full tests and size checks, including the linked YieldEngine, before release. Compiled artifacts or a prior run are not evidence of fresh test success.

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
