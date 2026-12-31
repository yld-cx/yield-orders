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

| Action   | Description                                                                                                     |
| -------- | --------------------------------------------------------------------------------------------------------------- |
| Provide  | Supply Limit liquidity with withdrawable conversion proceeds or Range liquidity with automatic reinvestment.    |
| Swap     | Pay Quote and receive Asset immediately.                                                                        |
| Rent     | Receive Asset and lock full Quote for seven days.                                                               |
| Repay    | Return part or all of Asset plus elapsed Yield; unlock Quote.                                                   |
| Renew    | Repay and re-rent a specified portion or all remaining Asset atomically into a new order ID with a fresh term.  |
| Exit     | Remove Range shares or Limit principal. Available funds immediately and Working settles FIFO within seven days. |
| Withdraw | Claim funded principal.                                                                                         |
| Collect  | Claim eligible funded Yield and, optionally, funded principal.                                                  |

At maturity, remaining locked Quote funds pending FIFO Exit first, then Limit proceeds and opposite Range inventory according to current Working balances. Settlement materializes lazily when the affected cell is next synchronized; no individual Close or keeper is required. Swap may execute at REF, but Rent has zero capacity at REF and on the wrong side. The first aligned rentable price is one grid away, with a 10% Active Working target; capacity saturates at ten grids. Yield is priced by directional utilization and distance. Funded Yield vests over seven days under the protocol's vesting rules.

Provide, Swap, Rent and claims use caller-sized batches within execution resources. Repay processes only the affected outstanding legs using a cursor. Large orders can be repaid or renewed in smaller transactions; the original maturity is not extended for the unrenewed remainder. Exit and claims remain independently executable by cell.

## Architecture

| Component     | Responsibility                                                |
| ------------- | ------------------------------------------------------------- |
| `YieldOrders` | Core state, custody and economic actions                      |
| `YieldEngine` | Linked routing, execution and settlement library              |
| `ProductSum`  | Linked ownership, vesting, claims and FIFO accounting library |
| `YieldLens`   | Read-only discovery and previews                              |
| `YieldFlash`  | Generic Safe-authorized strategy execution                    |

`PriceGrid`, `TimeGrid`, `YieldMath`, `ProductSumMath`, `Uint512` and `FillBuffer` are internal libraries. Core links YieldEngine and ProductSum, and YieldEngine links ProductSum. `Constants.sol` defines immutable parameters. Limit and Range are native to Core; Multiply and Resolver are SDK strategies using Safe v1.5.0 and optional native Flash. Direct protocol actions require neither Safe nor an indexer.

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

### Provide a Limit or Range

Call `provide(market, lower, allocations, exitOnConversion, deadline)`. Pass `true` for Limit or `false` for Range. For example, after approving token0 to Core, simulate a directional Limit at one cell.

```ts
const { request } = await publicClient.simulateContract({
  address: core,
  abi: ordersAbi as Abi,
  functionName: "provide",
  account,
  args: [market, lower, [{ amount0, amount1: 0n, minOwnership: [minPrincipalX36, 0n] }], true, deadline],
});
await walletClient.writeContract(request);
```

A two-token Limit establishes independent directional ownerships. Directional `minOwnership` uses X36 principal for Limit and minted shares for Range. Providing Range can span consecutive cells and mint two-sided shares. Partial Swap or maturity conversions credit Limit proceeds in the opposite token. The remaining Limit can continue participating in Swap and Rent. Range conversion proceeds remain executable in the same cell's opposite direction.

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

Full exact-input Swap spends up to the requested gross Quote budget. At an authorized cell the integer price can leave a residual. Core pulls actual Quote spent.

The exact ABI is exported in [`abi/`](abi/). See the [Ethereum specification](../../spec/ethereum.md) for architectural requirements and the [protocol specification](../../spec/protocol.md) for canonical accounting. Events may support receipt decoding and history, but current ownership discovery and settlement do not depend on event indexing.

### List positions without an indexer

Core stores append-only ownership references and Rent IDs. Each Provide reference identifies a cell, ownership domain and generation. Domain 0 is Range with generation 0. Domains 1 and 2 identify token0 and token1 Limit respectively, with generation IDs starting at 1 per cell and direction. Completed generations and claims at zero shares or principal remain in discovery. Rent IDs are registered on Rent and replacement Renew. FIFO tickets share one owner-cell page and carry their original ownership identity.

| Core getter                                           | Return                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------- |
| `getProvidePositions(owner, offset, limit)`           | `ProviderRef[]` with `market`, `lower` and `ownership`          |
| `getRentPositions(owner, offset, limit)`              | `uint256[]` of Rent order IDs                                   |
| `getExitTickets(owner, market, lower, offset, limit)` | `uint256[]` of FIFO ticket IDs across ownerships and directions |

Pages are insertion-order slices of `min(limit, length-offset)` entries if offset is below length. Empty, exhausted or zero-size requests return an empty array. A short page ends traversal; an exactly full last page is followed by an empty page. Use RPC-appropriate page sizes and a common block when combining pages and balances. No new position IDs, Market registry, count getter, global ID scan or event processing is needed. A known token pair resolves its Market as in the example above.

```ts
import type { Address, Hex } from "viem";

type OwnershipRef = { domain: number; generation: bigint };
type ProviderRef = { market: Hex; lower: number; ownership: OwnershipRef };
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

const seenCells = new Set<string>();
// Read and present each Provide page incrementally.
for await (const page of pages<ProviderRef>(
  async (offset) =>
    (await publicClient.readContract({
      ...coreRead,
      functionName: "getProvidePositions",
      args: [owner, offset, limit],
    })) as readonly ProviderRef[],
)) {
  for (const { market, lower, ownership } of page) {
    const provider = await publicClient.readContract({
      ...lensRead,
      functionName: "provider",
      args: [market, lower, owner, ownership],
    });
    // Present this ownership even if its active principal is zero.
    const cellKey = `${market}/${lower}`;
    if (seenCells.has(cellKey)) continue;
    seenCells.add(cellKey);
    const credits = await publicClient.readContract({
      ...coreRead,
      functionName: "creditState",
      args: [market, lower, owner],
    });
    // Present pooled credits and ticket funding once per owner and cell.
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
        // Accumulate incremental ticket funding into the owner-cell claim view.
      }
    }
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

`cellState(market, lower)` reports aggregate Available, Working, pending and locked balances, plus Limit Available/Working and the latest generation IDs. Its `rangeShares` and `index` fields represent Range. `ownershipState(market, lower, ownership)` reports Range shares or the current Limit principal in X36, and completion status. Completed Limit references have zero Active principal.

`providerState(market, lower, owner, ownership)` and `YieldLens.provider(market, lower, owner, ownership)` report materialized Available/Working principal, funded and eligible ownership Yield, and unconditional Limit proceeds in X36. The Lens also reports age and due-maturity status. `creditState(market, lower, owner)` returns pooled principal, vested Yield and the Exit recipient across the cell. Count those pooled balances once. `previewExitPrincipal(market, lower, owner, ownership, amount)` applies the canonical Range or Limit split to materialized X36 amounts. Simulate the intended `exit` for post-sync effects.

`YieldLens.materializedExit(ticketId)` reports unprocessed ticket funding and frozen vested/forfeited Yield deltas. Decode a wide coordinate as `(hi << 256n) + lo`. Pending Asset equals `ticket.end - fundedThrough`. Add unprocessed Asset and Quote to principal in their payout denominations and new vested Yield to its Asset denomination. A processed funding coordinate measures amounts already credited to the pool. Actual payout can be smaller after whole-unit flooring or already completed claims.

`exit(market, lower, ownership, amount, minImmediateX36, deadline)` accepts Range shares or Limit X36 principal and returns up to two pending ticket IDs. Maximum uint256 requests full synchronized ownership. Zero denotes no ticket for that direction. Earlier Limit proceeds remain claimable.

- `withdraw(market, lower, owner, tickets, ownership, recipient, tokenMask, minimum)` pays principal, including selected Limit proceeds, while leaving any remaining Limit principal active.
- `collect(market, lower, tickets, ownership, active, principal, recipient, tokenMask, minimum)` pays pooled vested Yield, optional Yield from selected ownerships and optional principal. Early collection from ownership with positive Range shares or positive synchronized Limit principal resets its vesting clock. With `active=true`, Collect moves newly eligible completed Limit Yield in selected tokens into pooled vested credits, including at zero payout. The provider field `completedPaid` is the cumulative amount crystallized, including credit still in the pool. The original timestamp and frozen scale sums are preserved.

Size each claim to the execution budget. Sort unique ticket IDs ascending and ownership references by domain then generation before previewing and submitting. Unissued IDs revert with `InvalidInput`. Empty selections can pay previously pooled credits. Payout uses pooled vested Yield first, eligible Active ownership Yield second, then principal, with one raw-unit floor per token. Exit recipient authorization persists across re-entry and authorizes Withdraw to the recipient itself. The owner can revoke it with the zero address. For example, claim proceeds in token1 from selected token0 Limit generations.

```ts
const selected = [...claimRefs].sort(
  (a, b) => a.domain - b.domain || (a.generation < b.generation ? -1 : a.generation > b.generation ? 1 : 0),
);
const { request } = await publicClient.simulateContract({
  address: core,
  abi: ordersAbi as Abi,
  functionName: "withdraw",
  account,
  args: [market, lower, account.address, [], selected, account.address, 2, [0n, minQuoteOut]],
});
await walletClient.writeContract(request);
```

Use `previewMaterializedClaim(market, lower, owner, selection)` with tickets, the same ordered ownership references, token mask and vested, active and principal flags to estimate the combined payout. Materialized views report due maturities separately. Simulate the actual call for the post-sync amount. Off-chain views can use `TradeResult.fills` for Limit Asset and conversion credits in X36. A Swap emitting `Converted` identifies the participating Limit generation and both net conversion allocations. `ExitFunded` reports FIFO allocation separately at maturity.

### Repayment estimates and admission

For an exact Repay estimate, read `orderState(id)` and outstanding `orderLegs(id, offset, count)` from its cursor, at a common block. Use the actual selected positive Asset amount. For each touched leg and repaid amount `x`, `quoteReleased = leg.quote*x/leg.asset` (integer floor), `exposure = leg.exposure+x*max(1, blockTimestamp-order.start)`, and `grossYield = ceil(leg.fullYield*exposure/(leg.initialAsset*604800))-leg.charged`. Sum gross Yield and released Quote over the touched prefix, not every historical leg. Reject expiry; a full repayment uses remainingAsset. This is an SDK calculation, not a dedicated Lens Repay selector. Simulate the intended actual Repay or Renew, re-quote after changes and split actions by actual gas. Per-action Yield fee rounding differs from cumulative per-leg gross billing.

Lens admission previews separately check the numeric headroom. `admissionHeadroomX36(token)` reports headroom shared across all markets for that token. Compute `used=liabilityX36+2*workingX36`, `cap=10^30*10^36`; check `used<=cap` and `rawIncrease<=(cap-used)/10^36` before scaling a hypothetical Rent increase. Rent checks gross Asset and Quote separately. Swap checks the combined net Limit and Range Quote liability increases in X36. This avoids overflow on extreme hypothetical Quote. A passing estimate is not execution approval; due maturity can make admission Unknown.

### Flash integration

Core `flash` supplies physical custody atomically and pulls principal plus the Flash fee from the initiating caller. Authenticate the Core and active context in callbacks. For Safe strategies, enable `YieldFlash` through authorized Safe administration and call `execute(Plan)` from the Safe. Plans bind chain, Core, Safe and deadline, and enforce supplied final balance assertions after repayment. Each Action includes `returnPolicy`: `CallSuccess = 0` for generic calls, `ERC20Bool = 1` for a canonical true return, or `ERC20BoolOrEmpty = 2` for explicitly compatible code-bearing tokens returning true or no data. Use the appropriate policy and balance assertions for critical transfers and strategy outcomes; false or malformed token returns revert. No fixed action, assertion or metadata byte-count cap is enforced; plans must fit the actual execution environment. Safe allowances are independent of owner allowances.

## Fees and token compatibility

| Action                      |   Fee |
| --------------------------- | ----: |
| Swap taker                  |  0.1% |
| Limit conversion            |  0.1% |
| Range conversion            | 0.01% |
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

`npm run test:gas` runs every TypeScript suite in `test/gas/` with the production build profile and gas reporting enabled. The full test command also runs these suites. Run a fresh production build, full tests and size checks, including YieldEngine and ProductSum, before release.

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
