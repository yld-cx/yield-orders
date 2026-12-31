# yld.cx — Yield Orders Protocol

**Ethereum / EVM Implementation Specification**  
**Version:** 0.7  
**Depends on:** [protocol.md](protocol.md)

---

# 1. Target

Implement immutable, permissionless Liquidity Rental Markets on Ethereum and compatible EVM chains. The canonical economic rules, rounding and settlement guarantees are defined in [protocol.md](protocol.md). This specification defines the EVM architectural and security constraints that preserve those guarantees. It is not a copy of the Solidity ABI or build outputs; see the [Ethereum implementation README](../protocol/ethereum/README.md) for integration and deployment details.

Each deployment has independent custody, positions, state and immutable configuration. Preserve version-specific access to older deployments. No proxy, upgrade authority, mutable fee governance, token allowlist, trusted executor or mandatory event indexer.

---

# 2. Architecture and build

| Component | Responsibility |
| --- | --- |
| YieldOrders | Owns financial state, position references, custody, caller authentication and exact transfers. Canonical protocol-facing spender. |
| YieldEngine | Linked financial library for execution, synchronization and accounting over Core-owned state. No independent custody or token calls. |
| PriceGrid | Bounded discovery of materialized executable liquidity. |
| TimeGrid | Bounded exact-second maturity aggregation without per-order Close. |
| ProductSum | Range Yield indices, scalar Limit principal and gain sums, generation isolation, vesting and cumulative FIFO funding. |
| YieldMath and checked wide arithmetic | Contractual pricing, utilization, allocation, rounding and numeric invariants. |
| YieldLens | Read-only discovery, exact materialized balances and previews. No custody or execution dependency. |
| YieldFlash | Generic authorized Safe strategy execution, optional native Flash and final balance assertions. |

Core links YieldEngine and ProductSum. YieldEngine also links ProductSum. Arithmetic and discovery utilities are internal. Limit and Range are native to Core. Multiply and Resolver use SDK compositions. Lens and Flash bind their Core deployment immutably. Core must remain independently callable and settleable if the peripheries are absent.

Use a reproducible production compiler configuration. Validate all actual linked components, runtime and initcode limits including constructor arguments, and bytecode identities. The implementation README/package defines current compiler and build commands. Do not mask resource regressions by changing compiler settings without review.

---

# 3. Core interfaces and execution

A Market is derived from the hash of the ABI-encoded, address-sorted distinct ERC-20 pair. Reject invalid addresses, duplicate Markets and absent-state reads distinctly from RPC failure. Creation checks deployed code but does not query token metadata, establish compatibility or initialize REF. No Market registry is required.

## Price and time discovery

The supported grid is finite: 13,816 cells with lower boundaries offset from -690800 in increments of 100. Use an unsigned canonical cell coordinate or equivalent checked signed representation. Maintain two directional materialized Available discovery structures, with a bounded summary/leaf bitmap as the baseline. One bit represents at least one raw Asset unit; neither REF nor zero Rent capacity removes Swap availability. Validate full consecutive allocation bounds, absolute execution bounds and ordered path after synchronization. No bitmap dependent on a globally synchronized maturity state is required.

TimeGrid aggregates raw Asset/Quote by exact maturity in the affected cell/direction. The reference construction uses two reusable TERM-length parity epochs, absolute epoch tags, and a sparse binary tree of 2^20 leaves covering the second offsets [0,604799]. For maturity m, `epoch=floor(m/TERM)`, `offset=m mod TERM`. Point updates and prefix reads require at most approximately 21 tree nodes/levels independent of the number of Rents. Only two absolute maturity epochs can contain live entries. Before a slot is reused, materialize its due root and verify its processed prefix equals the old root; stale-tag nodes read as zero. Never loop to clear a full tree. Each node represents aggregate Asset and Quote. There is one leg per filled cell and one maturity tree per direction for all ownership modes. Live Repay edits only future points. No chronological Close cursor, global synchronization or owner iteration. Synchronize both directions before affected principal/ownership mutations.

## Ownership and discovery

A Provide account is scoped by Market, canonical lower cell boundary, owner, domain and generation. Range has one two-sided supply per cell at generation 0 and one vesting clock per owner. A Limit generation has directional X36 principal, independent Yield and Proceeds sums by scale, and a separate vesting clock for each owner. Register each reference on first successful Provide. Exact principal exhaustion completes the generation in constant time, freezes its product and scale sums, and preserves direct recovery. Rent and Renew allocate and register order IDs to the authenticated owner. Exit tickets retain the original ownership identity within a cell-wide ticket page and its directional FIFO.

Owner-scoped discovery must be directly readable in bounded pages without event indexing, global ID scanning or scanning all cells. Stable append-only owner references are the baseline; no active-list cleanup or global provider enumeration. A compact permanent membership marker prevents duplicate Provide references. The page cost must depend on returned entries, not total history. Empty, exhausted and zero-size pages return empty; clamp remaining count before adding to offset. Reads are public and do not call tokens. Atomic failure reverts registration along with financial changes, including failures inside Renew, Multicall or Flash. A Safe is an owner in its own right; the calling wallet's balances or authority cannot be substituted for it.

Keep resolved references discoverable and filter on current state. Positions with zero Range shares or zero Limit principal can remain claimable. Existing pooled principal, vested credit, fractional residuals and unprocessed or pending tickets remain attributable to the same account. Do not traverse ownership lists for Swap, Rent, Repay, Exit funding, maturity or individual claims. A claim processes only explicitly selected ownership references and local tickets. Use per-order repayment cursor, constant-size header and bounded leg pages; a head-leg repayment does not load historical or later legs.

---

# 4. Interface and execution requirements

The Core action surface implements the operations in [protocol.md](protocol.md): Market creation, Provide, Swap, Rent, Repay, Renew, Exit, Withdraw, Collect, Exit-recipient authorization, sync, Fund, Flash, Multicall and permissionless surplus collection. Exact names, argument types, returns, events and ABI tuple layout are authoritative in the versioned implementation ABI, not duplicated here.

- Provide accepts an immutable conversion intention and explicit consecutive cell allocations with directional `minOwnership`, in minted shares for Range and X36 principal for Limit. Exit accepts a single cell, an ownership reference and `amount` in the same unit, or maximum uint256 for full synchronized ownership. Immediate principal becomes funded credit and pending principal reserves up to two FIFO intervals.
- Swap and Rent enforce absolute aligned limits, actual output/input, max Quote, explicit partial execution and deadline. Swap exact output is net Asset and full-only. Full exact input validates `maxQuote >= amount` and uses the canonical integer rounding stop to determine completion. Pull actual Quote spent. Rent locks full Quote and fixes the full-term Yield. All admitted settlement is independently executable; no arbitrary fill, leg or ticket-count caps.
- Repay and Renew use explicit positive principal amounts (not an assumed full-settlement sentinel). Renew is owner-only, uses new ID, preserves old unrenewed term and rejects partial replacement. Expiry is derived from time independently of lazy sync; retained amounts are historical, not redeemable Quote.
- Withdraw and Collect support owner-authorized recipients and cell-scoped delegated withdrawal only to the designated recipient itself. Collect is owner-initiated. Token-selective payout must enforce zero minimum on unselected tokens. Validate local tickets and caller-sized ownership selections. Core and Lens both require strictly increasing ticket IDs and strict domain and generation order for ownership references. An unissued order or ticket ID returns `InvalidInput`, even for empty leg pages. Using a valid ID belonging to a different owner or cell returns `Unauthorized`. Issued and exhausted leg pages can return empty. When collecting selected completed Yield, move newly eligible X36 amounts into vested credits before payout, even if the whole-unit payout is zero. Empty selections can recover existing pooled credits.
- Fund and Multicall preserve authenticated caller identity; no arbitrary external delegatecall or allowance delegation. Exact-transfer checks and action-level reentrancy guards apply on every financial entrypoint and composed operation. Native Flash uses isolated callback entry, not unrestricted reentry.

Expose constant-size Market, aggregate cell, domain and generation, provider, owner-cell credits, order and ticket state, owner-scoped references, available traversal, cumulative funding records and token liability/Working counters. Read-only helpers do not change custody. A caller knowing an entitlement must be able to recover it directly from Core. Events expose Provide intention, domain, generation, generation completion and conversion allocations. `SharesChanged` describes Range. `LimitPrincipalChanged` reports explicit Limit Provide and Exit with X36 owner principal. Lazy conversions change balances without per-owner events. Read current positions and claims directly from onchain state.

---

# 5. Numeric and custody envelope

Per-token admission is `liabilityX36 + 2*grossWorkingX36 <= 10^30*UNIT`. A live raw Asset unit can return at most one principal and one incremental gross Yield unit because fixed full-term Yield is bounded by initial principal. Expiry removes Working and reallocates Quote already backed. Exit, sync and claims preserve or reduce the admission expression; existing rights never need a fresh admission reserve. Every new obligation must be representable, including all possible later settlement. Admission headroom is shared across markets. Release requires explicit acceptance of the resulting cross-market availability limitation.

The reference time-tree representation budgets 56 bits for epoch tag and 100 bits for each raw Asset/Quote sum. The epoch and admission bounds must prove reachable sums fit and slots can be safely reused. A stale entire epoch is settleable via its root. Absolute time fits the supported clock domain including TERM. Order cursor needs to represent at least all 13,816 cells and the exhausted sentinel; raw principal, Quote, exposure and cumulative charge must fit their allocated widths under admission and exact TERM. No overflow rejection for existing settlement.

Range Yield indices and FIFO coordinates use checked two-limb arithmetic under the canonical bounds. Limit scale sums use checked two-limb storage with one record per written scale, retained at completion. The uint256 scale counter advances by at most eight per depletion. A materialized checkpoint reads at most 19 records per stream and uses three transient limbs for the exact bounded integer Horner result. The actual live principal denominator comes from the Core buckets before the event. Narrow claim entitlements only when bounded by funded liabilities. Use the Range share cap for Range alone and retain its fixed-denominator remainder. Keep Limit's X36 proceeds and owner-cell credits backed across claims, full Exit and generation changes. Backing uses the ceiling of total liability in raw units.

## Price and Yield precision

- Exact contractual gross Quote is the ceiling at canonical boundary, including reciprocal direction. Use directed high-precision arithmetic with proof across the admitted domain. The reference normalized Q240 price representation must match exact rational ceilings under admitted amounts. Effective tick 690800 is supported; next aligned effective tick 690900 exceeds the one-raw-unit Quote cap. Wider internal arithmetic does not widen the supported Market domain.
- Mint valuation rounds up the X36 denominator before flooring shares. Range display and Exit use separate Available and Active Working floors. Limit floors Available then assigns the X36 residual to Working. Full aggregate removal allocates exact residuals. Do not alter Core economics to match an approximate read.
- Integrated Yield must equal exact final raw ceiling. The reference factored fourth-power integral with Q128 endpoint/product floors bounds the grouped cubic interval by 20 Q128 units (each term loses fewer than five units); under admitted raw Asset cap this interval spans less than one raw Yield unit. If ceilings differ, resolve the exact threshold with checked wider arithmetic. In the reference proof total X36 principal is below 2^220, cross-product coefficients below 2^137, compared products fit within 800 bits. The regression with 48,000 Asset on 144,000 principal at ten GRID yields exactly 49 raw units. Any alternative representation needs equivalent proof. Repay uses exact per-leg cumulative exposure and action-level fee scopes from the canonical spec.

## FIFO and backing

Store authoritative cumulative endpoints and a per-ticket processed funding coordinate. Lookup by bounded lower-bound search with checked midpoint and bit-width-derived iteration bound (at most 256 iterations per endpoint for uint256 ordinals). No caller-trusted hint or duplicate search path. Processing advances the coordinate and crystallizes token-specific principal and vested Yield into the provider account; it is not evidence that cash was withdrawn. Pooled credit remains backed and independently claimable with no ticket selection. Independent healthy-token payout and token-local checks must survive a failing counter-token; incompatible or malicious token behavior is not guaranteed safe. Exact receipt/delivery checks protect ordinary token semantics. No admin rescue.

---

# 6. Lens and Safe execution

## Read helpers and previews

Resolve known Markets from token pairs; enumerate known owner's Provide references and Rent IDs, and local ticket pages. Materialized provider views distinguish Available and Working principal using the canonical split, synchronized X36 Limit principal or Range shares, and domain-specific funded and eligible Yield. Limit proceeds are X36 with no additional sub-X36 carry. Read pooled owner-cell credits once. Expose incremental ticket funding deltas and unprocessed coordinate, including due flags. The read/SDK layer may aggregate a position over pages; no mandatory unbounded portfolio/ticket read. Expose mode-aware selected Exit principal, selected claim previews and per-fill Limit/Range allocation in materialized previews. A preview is not an entitlement to successful execution. Repayment estimates may be derived from paginated outstanding legs and exact canonical formulas; use actual action simulation for selected amounts, not a fictional ABI selector.

Book continuation is inclusive at the returned next boundary. Range, book, leg and owner/ticket reads are caller-sized within resources. Use coherent fixed-block reads and preserve explicit materialized/projected distinction. Due maturities can affect quotes and claims; the exact global projected book is not part of v0.7.

Requested-limit status and token-wide admission status are separate. At materialized positive Swap, compare the combined X36 net Limit and Range conversions to opposite Quote headroom. At Rent, compare each raw increase to remaining headroom divided by UNIT before scaling. This allows oversized hypothetical Rent Quote to report failed admission. Unknown is valid if no fill or due settlement prevents a reliable estimate. Always simulate the intended Core action from its actual owner with actual limits.

## Safe-authorized strategy execution

Use verified Safe/SafeL2 v1.5.0 infrastructure for new managed EVM accounts; verify actual runtime, singleton/factory and required dependencies on each enabled chain. Range may use ordinary authorized Safe calls. YieldFlash runs only a plan authorized by the actual enabled Safe. Bind chain ID, Core, Safe, deadline, ordered actions, optional Flash token/amount, relevant final assertions and optional account-scoped metadata. No arbitrary target zero, Safe itself or YieldFlash itself; no delegatecall. Respect configured Module Guards, propagate failed module execution and protect callback/plan authentication. Owner administration, nonce and permissions belong to Safe and cannot be bypassed via strategy execution. Do not grant indirect administrative capabilities as ordinary strategy permissions.

Each action has explicit return policy: generic call success (arbitrary return), strict ERC-20 canonical true, or true/empty only for explicitly compatible code-bearing tokens. False or malformed ERC-20 returns fail; generic call success is insufficient proof of a token transfer. Balance assertions include actual account/token, final floor and optional minimum increase (native currency is supported). Evaluate after exact Flash repayment, before metadata updates. Metadata is never ownership/authorization proof. No arbitrary plan count/size caps. No direct user approval to module; Safe initiates, receives and repays Flash through its own allowance. Strict backing before and after, isolated original principal credit during callback, no nested Flash or surplus withdrawal, exact authenticated repayment and full rollback under every failure. Direct authorized Safe settlement remains available with module disabled.

---

# 7. Deterministic deployment

Use the canonical CreateX CREATE3 topology for ProductSum, YieldEngine, Core, Lens and Flash, in dependency order. The v0.7 address namespace uses public zero-address/0x00 salts with component/version-specific suffixes; the intended Core vanity prefix is 0x00007. Predictable addresses do not authenticate code: public salts can be consumed by anyone. Verify actual factory identity, predicted addresses, creation calldata/events, linked libraries, immutables and runtime/initcode identities. Never treat a prefix, plan or occupied address as a verified deployment.

The manifest is versioned, pins immutable fee recipient, infrastructure and component bytecode identities, and records actual transaction/block evidence per deployed component and chain. Lens/Flash may deploy independently once Core and links are verified. Safe infrastructure is required only for YieldFlash. Version-aware consumers enable only verified components on the selected chain. See the [implementation README](../protocol/ethereum/README.md) and [deployment manifest](../protocol/ethereum/deployments/config.json) for actual commands and records.

---

# 8. Deployment workflow

Plan and pin identities before broadcast; check all target chains for unexpected occupancy and verify infrastructure and dependencies. A public-salt risk requires explicit release acceptance. Never silently replace pins or deploy to a conflicting address. Pre-broadcast re-pin only after approved verification of unchanged predicted addresses and all-chain occupancy. Recover interrupted deployments from actual verified receipt/runtime evidence using the same pins; archive RPC may be required. Do not manually mark deployment complete. Source verification can be retried independently. Keep deployment credentials outside the repository. Target networks are Ethereum (1), Base (8453) and Robinhood Chain (4663), independently enabled after verification.

---

# 9. Verification and release evidence

Verify canonical regression cases in protocol §16 and economic gate §14.1, with EVM-specific differential/fuzz and real Safe integration evidence. Include extreme ticks and amounts, exact ceiling fallback, independent mixed-domain rounding and custody model, partial Limit proceeds claims, completed vesting and generation isolation, same-timestamp guard, partial/full fragmented Repay and Renew, long FIFO and time-grid histories, token isolation, actual approval and Flash composition, discovery uniqueness/rollback and bounded page reads at early and late offsets, and fresh production artifact checks.

Benchmark admission and settlement separately, including first/repeated registration and a one-cell/ticket/partial-leg recovery with long unrelated histories. Verify EIP-170 and EIP-3860 for every linked component and actual target-chain transaction resources. Rebuild and rerun full tests, measure gas/size rather than assuming prior results. Confirm ABI consumers, release manifests and SDK/product integrations. With event indexing disabled, demonstrate direct-wallet discovery and recovery; verify managed Safe discovery and recovery for every enabled strategy route. Preserve legacy access. Independent security and economic approval is required before immutable production deployment; this spec does not assert release readiness or test completion.
