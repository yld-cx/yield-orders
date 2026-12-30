# yld.cx — Yield Orders Protocol

**Ethereum / EVM Implementation Specification**  
**Version:** 0.7  
**Depends on:** [protocol.md](protocol.md)

---

# 1. Target

The immutable, permissionless Ethereum implementation of Liquidity Rental Markets consists of `YieldOrders`, `YieldLens`, and `YieldFlash`, with one linked financial library, `YieldEngine`. Canonical economics and rounding are defined in [protocol.md](protocol.md).

---

# 2. Architecture and build

```text
contracts/
  Constants.sol
  YieldOrders.sol
  interfaces/
    IYieldEvents.sol
    IYieldOrdersFlashCallback.sol
    YieldTypes.sol
  libraries/
    PriceGrid.sol
    TimeGrid.sol
    ProductSum.sol
    YieldMath.sol
    Uint512.sol
    FillBuffer.sol
    YieldEngine.sol
  periphery/
    YieldLens.sol
    YieldFlash.sol
```

Only YieldEngine is linked as an independent library; the other primitives are compiled internally. YieldOrders owns the state and ERC-20 custody; Lens and Flash both bind the Core address immutably. No proxy, upgrade authority, mutable fee governance or token allowlist. Core uses OpenZeppelin SafeERC20, Multicall and ReentrancyGuard. The public ABI is exported as `YieldOrders.json`, `YieldLens.json` and `YieldFlash.json`.

Compiler: Solidity 0.8.38, Cancun, optimizer enabled with 200 runs, via IR, for both default and production profiles. Node.js >=24; all scripts use TypeScript, with native Node execution for ABI export and size checking. `artifact-graph.ts` discovers actual link references; `deployment.ts` owns reusable deployment actions and `deploy.ts` is the CLI entrypoint. Size checks must include every actually linked component, EIP-170 runtime and EIP-3860 initcode including constructor arguments. Do not change compiler settings to mask size or gas problems.

---

# 3. Core interfaces and execution

YieldOrders owns all protocol state and custody. It authenticates entrypoints, enforces input and output limits, and executes exact token transfers under its action guard. YieldEngine uses ordinary Solidity library linking and receives typed references to core-owned storage. It coordinates liquidity selection, synchronization, accounting and settlement without calling tokens. PriceGrid, TimeGrid, ProductSum, YieldMath, Uint512 and FillBuffer compile as internal primitives. The core exposes typed, independently usable state getters.

A Market ID is the hash of the ABI-encoded, address-sorted token pair. The constructor takes only the immutable fee recipient. Any caller can create a Market for two distinct addresses with deployed code. Creation performs no token calls. `marketState` rejects missing Markets with `InvalidInput`; an absent pair does not return an empty struct. ERC-20 behavior is checked when the core accounts for a transfer.

Supported aligned boundaries are -690800 through +690800, with `PRICE_GRID=100`, `CELL_COUNT=13816`. The bitmap indexes unsigned cell IDs offset from the minimum tick; the lower boundary for cell `i` is `-690800 + 100*i`, with `0 <= i < CELL_COUNT`. Every admitted cell has both directions mathematically executable for one raw unit under the Quote cap. Bitmap entries require at least one raw Asset; no separate executability filter. Direction 0 delivers token0 at the cell's upper boundary. Direction 1 delivers token1 at the reciprocal of the lower boundary. Provide rejects allocations outside the entire supported consecutive cell domain. The wider internal price arithmetic envelope is not a supported Market domain.

Swap uses the available bitmap in global best-materialized-price order. It does not impose a REF cutoff and does not skip better materialized prices outside the caller interval. Synchronize and revalidate each selected cell. An exact-input Swap with partial execution disabled requires spending the requested Quote amount. Exact output requests net Asset: minimum gross applies to the completing fill; intermediate cells must be consumed in price order, including the fee-floor plateau described in protocol §7. The first nonzero actual fill initializes REF; direction 0 subsequent fills can only move REF up, direction 1 only down. Reverted actions do not initialize or move REF.

A provider account belongs to a wallet or contract, Market, and cell. `provide` takes consecutive allocations and a minimum share amount for each directional mint. `exit` accepts a single cell, so a holder can settle any part of a Range directly. `withdraw` and `collect` accept locally scoped FIFO tickets and minimum payouts. Withdraw accepts an explicit owner. An owner can pay an explicit recipient or revoke and designate one recipient per cell. A designated recipient can trigger a withdrawal only when the payout goes to itself. For both Withdraw and Collect, mask 1 selects token0, mask 2 selects token1, and mask 3 selects both. An unselected token must have a zero minimum. Active Collect still uses and can reset the shared vesting clock for both legs. Multicall combines cell operations in one transaction.

Rent searches inward from an absolute target, excludes REF and the wrong side, and applies the local Active Working capacity curve. Candidate synchronization precedes integrated pricing, and settlement updates the materialized Market totals used in the pricing calculation. No fixed caps for Provide cells, Swap fills, Rent legs/candidates, or claim ticket count. Use caller limits, finite supported grid, mathematical admission and actual transaction resources. `FillBuffer` grows memory with actual fills and trims the returned length. No allocation proportional to the entire grid merely to execute one fill. An out-of-gas transaction reverts; SDK estimates and batches. Individual accepted settlement must not depend on unrelated position size.

Each Rent starts and matures at an exact second; TERM is the global 604800-second constant. The stored order has owner, Market, direction, start/end, cursor, remaining Asset/Quote and ordered legs. Repay allocates explicit partial/full Asset in stored leg order and applies one action-level fee to funded gross Yield. The cursor advances past fully repaid legs; process only the touched prefix, without copying, scanning or deleting the complete history. Header balances and liveness are O(1); leg reads are paginated. Renew settles the specified amount before replacement selection and nets Asset principal and the two Quote transfers. It always opens a new order ID, preserving the original ID's unrenewed remainder, cursor and maturity. Replacement must fill the entire selected amount; `limits.partialFill=false`. No global Close index. TimeGrid synchronizes due settlement per cell in bounded work.

---

# 4. Implemented ABI

`contracts/interfaces/YieldTypes.sol`, the core, and exported ABI JSON files define the exact types. Amounts are raw token units unless explicitly named X36; `lower` is an aligned cell lower boundary, not the execution price for direction 0. `direction=0` delivers token0; `direction=1` delivers token1.

| Action | Arguments (in order) | Return / behavior |
|---|---|---|
| `createMarket` | a, b | bytes32 canonical Market ID |
| `provide` | market, lower, Allocation[], deadline | uint256[2] raw deposits; shared-cell shares |
| `swap` | market, direction, amount, SwapLimits, deadline | TradeResult; Asset is net of taker fee |
| `rent` | market, direction, amount, RentLimits, deadline | order ID, TradeResult; full Asset and fixed full-term Yield |
| `repay` | id, amount, maxYield, deadline | Payment; amount returned, Quote released, accrued gross Yield |
| `renew` | id, amount, RentLimits, maxAdditionalQuote, maxAccruedYield, deadline | new ID, TradeResult; old ID retains unrenewed remainder |
| `exit` | market, lower, shares, minImmediateX36[2], deadline | up to two ticket IDs; immediate principal becomes a funded claim |
| `withdraw` | market, lower, owner, tickets[], recipient, tokenMask, minimum[2] | raw token0/token1 principal payouts |
| `setExitRecipient` | market, lower, recipient | set/revoke cell-specific withdrawal recipient |
| `collect` | market, lower, tickets[], active, principal, recipient, tokenMask, minimum[2] | raw payouts; optional Active Yield and principal |
| `sync` | market, lower | materialize both directions of one cell |
| `fund` | token, to, amount | caller-funded SafeERC20 transfer; no ownership or accounting credit |
| `flash` | token, amount, recipient, callback, data | authenticated atomic callback and exact repayment from initiator |
| `multicall` | bytes[] | ordered ABI-encoded results, caller-preserving and atomic |
| `collectFees` | token | permissionless whole-unit surplus transfer to immutable FEE_TO |

Tuple layouts, in ABI order:

```text
Allocation = (uint256 amount0, uint256 amount1, uint256[2] minShares)
PriceLimits = (int24 minTick, int24 maxTick)
RentLimits = (PriceLimits price, int24 target, uint256 maxQuote,
              uint256 maxYield, uint256 minAsset, bool partialFill)
SwapLimits = (PriceLimits price, uint256 minAsset, uint256 maxQuote,
              bool exactOutput, bool partialFill)
Fill = (uint16 cell, uint256 asset, uint256 quote, uint256 yieldAmount)
TradeResult = (uint256 asset, uint256 quote, uint256 yieldAmount, Fill[] fills)
Payment = (uint256 asset, uint256 quote, uint256 yieldAmount)
Leg = (uint16 cell, uint128 initialAsset, uint128 asset, uint128 quote,
       uint128 fullYield, uint128 exposure, uint128 charged)
OrderState = (address owner, uint64 start, uint64 end, uint8 direction,
              bytes32 market, uint16 cursor, uint256 legCount,
              uint128 remainingAsset, uint128 remainingQuote,
              bool live, uint128 redeemableQuote)
```

For exact-input Swap, `amount` is the Quote input; for exact-output Swap it is net Asset output. Exact output must be filled in full (`partialFill=false`). An exact-input nonpartial Swap must spend the specified input; use explicit partial authorization if rounding or depth can leave a residual. Rent `amount` is requested gross Asset; `maxYield` protects the total full-term quote. Renew requires a later timestamp than the original start and a positive explicit amount at most `remainingAsset`; replacement partial execution is rejected. `maxAccruedYield` protects old repayment, `limits.maxYield` protects the new term and `maxAdditionalQuote` protects the net top-up. Deadlines are absolute Unix seconds. A full repayment or renewal uses the header's actual `remainingAsset`. Read `orderState` or Lens `order` to establish liveness; retained storage is not a live claim. At expiry `remainingAsset` and `remainingQuote` describe historical unpaid amounts and `redeemableQuote=0`. No `close`, `createTick`, separate Range ID or legacy linked/regular selector exists.

Core reads: `FEE_TO`, `flashContext`, `tokenLiabilityX36`, `tokenWorkingX36`, `marketState`, `cellState`, `nextAvailable`, `providerState`, `orderState`, `orderLegs`, `ticketState`, `fundingCount`, `fundingRecord`, `materializedTicket`. `orderState(id)` returns only the constant-size header; `orderLegs(id,offset,count)` returns a bounded-by-remaining-count slice (empty at or beyond length). Use the cursor and leg count for live settlement. `CellData`, provider and FIFO values include X36 amounts or wide integer limbs; decode without floating-point rounding. Use `contracts/interfaces/IYieldEvents.sol` for event definitions. `RangeProvided` and `SharesChanged` identify provider-cell ownership, `RentOpened`/`Repaid` track orders, and `Renewed(oldId,newId,amount,newEnd)` links the replacement; Renew also emits the respective Repaid and RentOpened events. `RentTraversal` reports inspected candidates and accepted fills. `Matured` reports aggregate cell settlement, not individual order closure.

---

# 5. Numeric and custody envelope

The numeric admission check for each token uses `liability + 2*working <= 1e30 * UNIT`. Working is the token's gross rented Asset principal across all Markets. A raw unit repaid moves at most one principal and one incremental gross Yield unit into liability, since a leg's full-term Yield is at most its initial principal. Expiry removes Working and reallocates Quote already included in liability. Exit, synchronization, withdrawal and collection preserve or reduce the admission expression. Existing settlement therefore needs no new capacity reservation or admission check.

Each time-tree node packs a 56-bit epoch tag and two 100-bit raw sums. Before the first maturity in an epoch its root represents only live exposure. After that point, new rents mature in a later epoch. Repay edits only a live point. The 21-level prefix lookup reads due Asset and Quote without enumerating orders. A parity slot is reusable once its old root equals the processed prefix.

The cumulative gain indexes and FIFO coordinates use two 256-bit limbs. At the maximum event size and minimum share supply, a gain increment fits below 2^280; under a conservative envelope of 2^64 blocks and 2^64 funding events per block, a cumulative index fits below 2^408 and cumulative FIFO funding below 2^348. A provider holds a constant share balance between checkpoints. Its unclaimed numerator contributes an entitlement backed by that token's funded reserve. This bounds reachable checkpoint deltas times shares by the backing cap times the index scale, plus the fractional remainder. Full Exit crystallizes owed Yield and clears the provider remainder. Unallocated index dust stays backed.

Price arithmetic uses a normalized Q240 mantissa with directed upper rounding, including reciprocal prices. The checked-in differential tests target the raw Quote ceiling across aligned ticks under admitted Asset and Quote caps; passing tests and the numeric proof must be reviewed before release. At effective tick 690800, the one-unit Quote fits the cap; the next aligned effective tick 690900 does not. This defines the symmetric supported cell domain; internal arithmetic may support a wider envelope. Mint valuation rounds up the X36 denominator before flooring shares. Rental Yield uses the factored fourth-power integral. The Q128 fast path floors both utilization endpoints and products. Each cubic term loses fewer than five Q128 units when formed from rounded endpoints and products. The grouped evaluation loses no more than the four separate products, so twenty Q128 units bound the cubic interval. Under the raw Asset cap this interval spans less than one raw Yield unit. When the two ceilings differ, a four-limb comparison evaluates the exact integer threshold. Total X36 principal is below 2^220, the cross-product coefficients are below 2^137, and each compared product fits within 800 bits. The regression with 48,000 Asset on 144,000 principal at ten grid steps yields exactly 49 raw units. Repay uses the fixed stored term quote and exact integer second/exposure accounting. The order cursor fits uint16 because traversal visits at most 13816 distinct cells; raw order/leg amounts and exposure fit uint128 under the admission and TERM bounds. Keep those mathematical checks if representation changes.

FIFO funding stores cumulative principal, Quote and Yield at each boundary. A claim synchronizes its cell first and then uses lower-bound search over the authoritative endpoints. Forfeiture is applied cumulatively at frozen Exit age. The token liability ledger counts Available, Locked Quote, funded Yield and funded Exit once each. Integer payouts preserve X36 residuals, and fees can be paid only from backed whole-unit surplus.

---

# 6. Lens and Safe execution

`YieldLens` exposes `market`, `cell`, `range`, `book`, `provider`, `materializedExit`, `order`, `orderLegs`, `admissionHeadroomX36`, `fundingRecord`, `previewMaterializedSwap`, and `previewMaterializedRent`. Range and book pages are caller-sized subject to grid and RPC resources. `book(id,dir,fromLower,ascending,count)` returns `(cells,hasMore,nextLower)`; resume inclusively at `nextLower` when `hasMore` is true. `orderLegs(id,offset,count)` pages the stored legs. Previews distinguish materialized values from projected cell availability and flag due maturities on inspected cells. `materializedExit` reports currently funded ticket deltas, not an unconditional future payout. Use fixed-block reads and simulate the real Core call with the intended sender; the simulation still cannot guarantee inclusion at unchanged state.

`meetsLimits` only answers the requested trade bounds. `admission` is `Unknown=0`, `Pass=1`, `Fail=2` and separately estimates token-wide numeric admission. Headroom is `max(0, MAX_ACCOUNTING_AMOUNT*UNIT - liabilityX36 - 2*workingX36)`. For a materialized Swap with positive output and no due maturities on the inspected cells, compare net opposite Quote liability increase to Quote headroom; for Rent compare gross Asset and gross Quote X36 increases against their respective headrooms. Due flags, no fill or incomplete projection may leave admission Unknown. Neither status is a transaction simulation or a guarantee of transfer compatibility. Do not combine meetsLimits and admission into an unconditional execution claim.

`YieldFlash.execute(Plan)` requires the actual calling Safe to have enabled the module, binds `chainId`, `safe`, `core`, `deadline` and the optional Flash token/amount. No fixed action-count, assertion-count or metadata-byte cap. Action targets cannot be zero, the Safe itself or YieldFlash itself. Each Action declares its return policy. The ABI tuple order is:

```text
Action = (address target, uint256 value, bytes data, uint8 returnPolicy)
Assertion = (address account, address token, uint256 minBalance,
             uint256 minIncrease, bool checkIncrease)
Plan = (uint256 chainId, address safe, address core, uint256 deadline,
        address flashToken, uint256 flashAmount, Action[] actions,
        Assertion[] assertions, bool writeMetadata, bytes32 metadataKey,
        bytes metadataValue)
```

| ReturnPolicy | Value | Required result |
| --- | ---: | --- |
| CallSuccess | 0 | Successful ordinary call; arbitrary return data permitted |
| ERC20Bool | 1 | Success and exactly canonical 32-byte true |
| ERC20BoolOrEmpty | 2 | Success and canonical true, or empty data from a code-bearing target |

Use Safe `execTransactionFromModuleReturnData` for actions; reject EVM failure or invalid returns under the declared policy. SDK builders choose the policy explicitly for ERC-20 calls, not generic success. Assertions contain account, token (zero address for native currency), minimum final balance, minimum increase, and whether to check the increase. Relevant strategy balance assertions are evaluated after Flash repayment and before metadata writes. `readMetadata(safe,key)` is not an entitlement or authorization proof. Native Flash is initiated and repaid by the Safe; only the authenticated Core callback may execute the stored plan. Signed Safe transactions and account permissions remain the responsibility of Safe and the integrator.

The Lens reports materialized book depth, local Rent capacity and projected cell Available from currently due maturities. Materialized Swap and Rent previews identify selected cells that have due maturities. For actual post-sync execution, simulate the core entrypoint with the intended caller and limits. Ticket previews use the core FIFO lookup and flag due cell maturities.

Flash can access physical custody, including Locked Quote. During the callback the original principal is the only temporary credit for the borrowed token. The initiating caller pays through its own allowance after the callback. The core checks strict backing of the borrowed token before and after the Flash. Each callback action checks its own transfers and new exposure. Debt-free reclassification and unselected payouts do not call ERC-20 contracts. Fee-on-transfer and false-return tokens, reverting queries and observable dishonest deltas can block that token's own operations. A selected healthy-token payout can still proceed. A malicious counter-token can affect the value of positions that deliberately accept it. External rebases, privileged burns and cross-token debits of a purportedly conforming token are outside the backing guarantee.

YieldFlash accepts a chain-, core- and Safe-bound plan directly from the Safe. Safe transaction authorization and its nonce protect signed owner transactions. The module uses ordinary calls, honors configured Module Guards, and propagates a failed module call. Native Flash callbacks authenticate both the core and the active Safe, and assertions are evaluated after repayment. Safe administration requires an independent Safe action. Integration tests use the published Safe and SafeL2 v1.5.0 artifacts. The manifest pins the official Safe v1.5.0 infrastructure and its runtime hashes. Verify the infrastructure before enabling strategy routing on each chain.

---

# 7. Deterministic deployment

Canonical CreateX CREATE3 deploys the engine, core and both peripheries. Each raw salt uses the zero-address/`0x00` mode and an 11-byte suffix derived from `yld.cx`, `0.7`, the component name and its search index. The resulting addresses are independent of signer and chain. The core's saved salt produces the `0x00007` vanity prefix. Public salts can be used by anyone. Address or prefix alone cannot establish deployment identity. [CreateX documentation](https://github.com/pcaversaccio/createx)

The tooling checks the factory identity and predicted addresses before broadcasting. It validates the original creation calldata, factory events and runtime code, including resolved links and immutables. The manifest stores initcode and runtime hashes per component, and the actual creation block and transaction hash per component and chain (not a separate runtime hash in every chain record). Lens and Flash can deploy independently once the core and its links are verified. Versioned consumers use a component only when its chain has a verified deployment record in the manifest. [Deployment manifest](../protocol/ethereum/deployments/config.json)

---

# 8. Deployment workflow

The single manifest is `protocol/ethereum/deployments/config.json`. It records the version, fee recipient, infrastructure identity and code hashes, component salt/address and expected bytecode identities, plus per-chain creation evidence. A plan is not a live deployment. Configure the approved fee recipient before planning; do not broadcast until all release gates are approved.

| Action | Command pattern | Effect |
|---|---|---|
| Mine | `npm run deploy:mine` | Optional read-only vanity helper |
| Plan | `npm run deploy:plan` | Auto-mine missing vanity salt, derive other salts, pin artifacts and identities atomically |
| Check | `npm run deploy:check:<network>` | Check infrastructure, pins, dependencies and occupancy/recovery evidence |
| Deploy | `YLD_ACCEPT_PUBLIC_CREATE3=true npm run deploy:<network>` | Repeat preflight, deploy missing components, validate and record evidence |
| Verify | `npm run verify:<network>` | Verify source on explorer |

Network suffixes in order: `base`, `ethereum`, `robinhood`. `YLD_DEPLOY_TARGET` selects `all` or an actual component. Only targets including YieldFlash require all pinned Safe infrastructure checks. The independent Core/Engine/Lens path does not depend on Safe availability. Plan preserves existing pins; explicit re-pin is restricted to unbroadcast identities at the same addresses with all-chain occupancy checks. See the [package README](../protocol/ethereum/README.md) for commands and required environment variables.

`YLD_SALT_START` and `YLD_SALT_COUNT` select the bounded mining interval. `YLD_REPIN=true` is reserved for explicitly approved pre-broadcast pin replacement at unchanged predicted addresses, after checking every supported chain. Public CREATE3 salt risk must be accepted explicitly before broadcast.

If interrupted, rerun with the same pins; receipt recovery may require archive RPC access. Never mark a deployment as complete manually. Remove a stale `deployments/.config.json.lock` only after verifying that its recorded process is gone and no other writer is active. Source verification can be retried independently of deployment.

---

# 9. Verification and release evidence

Required test coverage:

| Evidence | Source |
|---|---|
| Economic actions, term, vesting, Exit, rounding | `test/Protocol.ts`, `test/AccountingModel.ts` |
| Grid math and exact integer pricing/Yield | `test/GridMath.ts`, `contracts/test/GridProperties.t.sol` |
| Custody and permissionless token isolation | `test/Custody.ts`, `test/Isolation.ts` |
| Directional REF, unrestricted fills, incremental settlement, admission, extreme prices | `test/Incremental.ts` |
| Settlement/traversal gas, FIFO history, exact Yield fallback | `test/Gas.ts` |
| Official Safe/SafeL2 artifacts, return policies and authenticated Flash | `test/Safe.ts` |
| Artifact links, typed actions, CREATE3 and manifest recovery | `test/Deployment.ts` |

Run `npm ci`, `npm run typecheck`, `npm test`, `npm run test:gas`, and `npm run size` with the production compiler settings. Capture actual measurements and target-chain results in release evidence; a test file or a prior successful run is not proof of audit completion. Rerun the original audit PoCs against the new implementation, expand randomized accounting sequences, verify worst-case fragmented settlement and all linked sizes. Before immutable production deployment, complete the economic gate in [protocol.md §14.1](protocol.md#141-economic-validation--release-gate-open), validate worst-case gas and precision, verify target-chain runtime/infrastructure and Safe strategy integration, and obtain independent security review and explicit release approval.
