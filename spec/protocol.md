# yld.cx — Yield Orders Protocol

**Canonical Cross-Chain Economic & Accounting Specification**  
**Version:** 0.7  
**Targets:** Ethereum / EVM-compatible chains + Solana

> **Unified Liquidity: Asset moves. Quote locks.**

Yield Orders is an immutable, permissionless liquidity primitive that unifies trading and fixed-term token rentals within the same liquidity pool. A Liquidity Rental Market is a two-sided market for a token pair where providers can use the same liquidity for trading and renting to earn Yield.

**Price Grid — where. Time Grid — when. ProductSum — who. Distance — capacity. Utilization — Yield. Execution — how.**

**Design standard:** Simple Core. Powerful Lens. Smart SDK. YieldOrders owns financial state and invariant enforcement. YieldLens provides read-only discovery and previews. The SDK composes strategies and translates user intent into explicit execution limits. No mandatory event indexer, trusted quote service or provider enumeration. Benchmark common and worst-case paths.

**Unrestricted execution. Incremental settlement. Only executable liquidity.** No arbitrary fixed cell, fill, Rent-leg, candidate or batch caps. Execution remains subject to explicit user limits, the finite mathematical price domain, numeric admission and the transaction environment. Every accepted position must have an independently executable settlement path; large positions may require multiple transactions. This is not a guarantee of transaction inclusion or arbitrary-size atomic execution.

The Ethereum implementation organizes immutable parameters and accounting into Constants, PriceGrid, TimeGrid, ProductSum, YieldMath, Uint512 and FillBuffer. YieldEngine is the single linked financial library. See [Ethereum implementation](ethereum.md), [product specification](product.md) and [Solana specification](solana.md).

---

# 1. Unified Liquidity

**Unified Liquidity. Unified Execution. Unified Approvals.**

`YieldOrders` is the canonical spender for protocol-facing ERC-20 approvals on each deployment and implements native Ranges. `YieldLens` is the read-only periphery; `YieldFlash` is the generic, authorized Safe execution periphery, not a financial primitive or a new custody pool. These are the only two v0.7 protocol periphery contracts. Multiply and Resolver are SDK-defined strategies composed from core operations and explicitly authorized external calls through Safe and YieldFlash (§15). New strategy accounts use Safe v1.5.0 as their deployment baseline; Range may be owned directly by a wallet or by a Safe without changing core accounting.

One Market per unordered token pair. Provide creates liquidity; Swap converts immediately; Rent transfers Asset against physically locked Quote. A renter can return Asset plus elapsed Yield before maturity to recover its remaining Quote. At maturity the conversion becomes final, and the locked Quote funds the provider-side settlement. Renew is an atomic settlement of a selected portion and a new Rent for the same principal, with netting where safe. Exit reserves the provider's entitlement and Withdraw claims funded tokens.

Quote is held in the contract, segregated in accounting for each live Rent. It cannot be supplied, swapped, rented, pledged, withdrawn or included in Available liquidity while locked. The only persistent outcomes are release to the renter on Repay or allocation to providers on maturity. Native Flash is the sole atomic exception: it may access physical custody, including Locked Quote, provided exact repayment and strict final backing are enforced (§15). It cannot turn Locked Quote into persistent Available liquidity.

No external oracle, LTV, health factor, price-triggered liquidation, recursive Rent, collateral share exchange, inherited maturity, ownership forest, descendant mask, or market-wide Exit flag. Provide is not a prerequisite for Rent. The user supplies Quote directly in the Rent transaction.

```text
Provide: wallet tokens -> Active liquidity
Swap:    Available Asset minus taker fee -> taker; net Quote -> opposite Active liquidity
Rent:    Available Asset -> renter; Quote -> Locked
Repay:   Asset + Yield -> protocol; Locked Quote -> renter
Mature:  Locked Quote -> Exit first, then Active opposite liquidity (domain conversion fees)
Renew:   atomic Repay(amount) + Rent(amount, new ID), netting transfers where valid
Exit:    Active ownership -> funded claims + pending Exit
Withdraw: funded principal claims -> owner wallet
Collect:  vested funded Active/Exit Yield and eligible funded claims -> owner wallet
Fund:     caller tokens -> explicit recipient (no Market accounting)
Flash:    physical custody -> callback -> principal + fee returned atomically
Multicall: OpenZeppelin self-dispatch -> one atomic caller-preserving batch
```

A provider can request Exit at any time subject to the same-timestamp guard; Available principal is funded immediately and pending principal must be funded within TERM. Collect is governed by seven-day Active Yield vesting with the Active Collect reset rule and frozen Exit Yield fraction, independently of principal. The core is not a market-price guarantee. A provider agrees to conversion conditions, may receive either token, and may give up upside on a matured Rent. Yield is paid only on Repay/Renew, not guaranteed on every Rent. A renter who allows maturity forfeits Quote without further payment. This is a deliberate economic trade-off of no upfront Yield, not a proof that Rent and Swap have identical optionality.

---

# 2. Constants, Market and canonical price

```solidity
PRICE_GRID = 100;
MAX_EXECUTABLE_EFFECTIVE_TICK = 690800;
MIN_BOUNDARY = -MAX_EXECUTABLE_EFFECTIVE_TICK;
MAX_BOUNDARY = MAX_EXECUTABLE_EFFECTIVE_TICK;
CELL_COUNT = (MAX_BOUNDARY - MIN_BOUNDARY) / PRICE_GRID; // 13816
DISTANCE_SCALE = 10 * PRICE_GRID; // shared capacity saturation and Yield discount scale, raw ticks
TIME_GRID = 1 days;
TERM = 7 * TIME_GRID;  // exactly 604800 seconds, global constant
MIN_YIELD_BPS = 1;     // marginal rate per TIME_GRID
MAX_YIELD_BPS = 100;
UNIT = 1e36;          // X36 principal and liability scale
INDEX_SCALE = UNIT;   // funded Yield gain-index scale
SHARE_UNIT = 1e18;    // initial shares per raw token unit; minimum nonzero provider-cell share balance
MAX_TOTAL_SHARES = 1e48; // per cell, shared across both directions
MAX_ACCOUNTING_AMOUNT = 1e30; // per-token raw accounting envelope
```

`token0 = min(tokenA, tokenB)`, `token1 = max(tokenA, tokenB)`, `marketId = keccak256(abi.encode(token0, token1))`. Market creation is permissionless. Require distinct, nonzero token addresses with deployed code, and reject duplicate unordered pairs. Creation does not query token metadata or establish compatibility. The core retains no token registry. Direction 0 delivers token0 (Asset), receives token1 (Quote); direction 1 delivers token1, receives token0. Prices share canonical `p(t)=1.0001^t`, raw token1 per raw token0. Human prices adjust for both token decimals; never use display rounding in core math.

Aligned grid boundaries are -690800 to +690800 inclusive (13816 cells). A cell is `[lower, upper]` with `upper=lower+PRICE_GRID`. Canonical bid is `p(lower)`, ask is `p(upper)`. Direction 0 executes at ask, direction 1 at reciprocal bid. Boundaries are gross contractual prices for takers, not the maker's net conversion proceeds. A one-cell Range is a Limit. Both share the same reinvesting cell ownership; there is no one-shot Limit flag or separate regular/linked domain. A user who wants to stop reinvesting must request Exit. Consecutive boundaries differ by approximately 1.005%. PRICE_GRID is also the unit of reference-price distance for rental pricing (§8). TIME_GRID is the unit of Yield accrual and the base for TERM and maturity indexing (§6, §11). Neither grid introduces a user-selectable term. The factor 10 is the shared immutable distance scale for the linear Rent capacity and hyperbolic Yield discount. There is no separate minimum Rent distance parameter.

**Only executable liquidity.** The supported cell domain is the symmetric range of aligned boundaries for which one raw Asset unit in either direction has a representable gross Quote within `MAX_ACCOUNTING_AMOUNT`. The former wider arithmetic tick envelope is not a supported Market domain. Validate aligned boundaries, `lower < MAX_BOUNDARY`, and the entire consecutive allocation range before admitting Provide; do not silently clamp or skip invalid allocations. The same invariant covers internal Swap/maturity conversions, Repay and Renew. A conversion can produce opposite-direction principal only in the same valid cell. This prevents permanently unexecutable inventory from entering market utilization without an additional filter or utilization bucket. Distant executable supply and sub-raw accounting residuals remain valid. Executable means mathematically admissible for a positive raw fill, not a guarantee of immediate liquidity, a feasible fill of every size or sufficient accounting headroom. There is no protocol-wide economic minimum deposit.

**Directional REF.** Market stores a reference tick and explicit initialized bit. The first successful actual Swap initializes it at its first nonzero executed boundary and applies the same directional rule to subsequent fills. For direction 0, `refTick = max(refTick, executionTick)`; for direction 1, `refTick = min(refTick, executionTick)`. Only actual nonzero fills can update REF. A reverted Swap changes nothing. Better-priced execution on the opposite side of REF remains available but cannot move REF against the trade direction. A multi-cell Swap applies the rule in actual fill order. Provide, Rent, Repay, Renew, Exit, maturity and Flash itself do not move it (an actual Swap inside a Flash or Multicall may). Zero is a valid tick.

Reference price is used for discovery/UI, Rent side eligibility, capacity and rental discount, never for backing or liquidation. Explicit user absolute limits remain independently enforced. Rent (including replacement Renew legs) requires initialized REF; no bootstrap exception. Provide and Swap are available before initialization. Directional REF blocks the demonstrated wrong-direction dust self-trade; it is not an oracle or manipulation-resistant external mark. Moving REF in the permitted direction requires consuming earlier materialized executable liquidity, but sparse or one-sided books, initial REF, dust, stale materialized inventory and cross-block manipulation remain economic risks. No TWAP or external oracle is introduced. Existing Rent repayment, maturity, Exit and withdrawal rights do not depend on REF.

---

# 3. Price Grid — shared cells and native Ranges

Each initialized cell is a shared two-sided pool. A Range is native ownership across selected contiguous cells; no separate Range strategy contract, no per-Range inventory graph. A user supplies token0, token1 or both with explicit allocation over cells. The SDK may choose a uniform raw funding split, putting the integer residual in the last eligible cell. Share counts can differ across cells because existing pools have different book balances. Do not promise constant share density after execution.

Swaps and matured Rents convert the Active part of the consumed direction into opposite-direction principal in the same cell, at contractual price. The opposite inventory becomes executable only when the conversion is materialized. Each cell has two fixed boundaries, so repeated trading does not create dynamic segments or exhaust a segment budget. A Range's width is bounded only by the supported grid and the transaction environment, not by an arbitrary per-call cell quota.

There are no fixed `MAX_RANGE_CELLS`, `MAX_FILLS`, `MAX_RENT_LEGS`, `MAX_CANDIDATES` or `MAX_CLAIM_TICKETS`. Provide accepts a nonempty consecutive allocation array within the price domain. Swap/Rent traverse until the requested amount, price/depth bounds or valid termination conditions are reached. The finite grid bounds distinct visited cells per traversal. Claims accept caller-sized local ticket arrays. The SDK chooses practical pages and transaction batches. Atomic out-of-gas reverts; do not treat it as an automatically successful partial fill. Explicit partial execution is available according to ordinary action limits; existing Rent rights must be settleable with incremental Repay (§11) and partial Renew (§12), and Exit/claims one cell or ticket at a time. Benchmark actual worst-case individual settlement and common/large batches, not just admission.

Use a two-level bitmap for each direction, indexing materialized Available inventory of at least one raw unit. A best ask is the lowest executable ask; a best bid is the highest executable bid. Update bitmap after each balance change and sync. The summary represents all 54 leaf words per direction. Signed floor division is required for negative compressed coordinates. Explicit price bounds are validated and selected materialized ordering rechecked after synchronization. No separate executability or REF-dependent bitmap is needed.

**Cursorless lazy discovery:** the book contains materialized liquidity; a matured but unsynchronized conversion is a funded economic entitlement, not yet executable opposite liquidity. `sync(cell)` makes that liquidity discoverable without any individual Close. The Market's direct Swap searches the current executable bitmap, synchronizes a selected cell and revalidates best available materialized price before consuming it. Do not advertise exact global best price including unsynchronized cells. An indexer or permissionless caller can synchronize relevant cells; an optional exact projected discovery index can be added only if bounded and proven. Unrelated unsynchronized cells do not block transactions or Exits. This is a deliberate simplicity trade-off, not an exact effective-book projection claim. The per-order repayment cursor is not a global maturity/Close cursor.

---

# 4. Principal and ownership

Use the existing Active/Exit concepts, with Locked Quote rather than committed shares. For a cell and direction `k`:

```text
A[k] = available principal, X36
W[k] = live/materialized outstanding gross rented Asset principal, X36
E[k] = outstanding pending Exit principal, X36 (subset of W)
Wa[k] = W[k] - E[k]
L[k] = A[k] + Wa[k]          // Active principal backing cell shares
Q[k] = locked Quote of rents delivering token k, raw token[1-k]
S = total cell shares, shared across both directions
0 <= E[k] <= W[k]
S == 0 || SHARE_UNIT <= S <= MAX_TOTAL_SHARES
```

`W` is principal delivered outside custody, not an additional physical balance. `Q` is actual locked token custody. Active ownership includes both Available and Active Working principal. Pending Exit is no longer Active. Funded Exit is a token liability, not share principal and not executable liquidity. There is no Commit ownership pool, nor any new shares minted on Rent.

One cell share `h` has book principal `h*L[k]/S` in each direction. Store provider shares, two funded-Yield checkpoints, funded owed Yield and vested credits per token, and a shared provider-cell vesting timestamp (§5); do not loop through providers during execution. Provide and Exit mint/burn shares. Swap, Rent, Repay, Renew and maturity modify inventory/principal and gain sums, not the share supply. Use one canonical cell share denomination, not separate shares for each direction. When `S=0`, both Active principal legs must be zero; outstanding pending/funded Exit and historical gains may remain. New generation starts with fresh gain checkpoints; old liabilities remain claimable.

## 4.1 Mint and burn

Sync the cell before reading or changing ownership. Mint shares using the following rational equations with bid `b`, ask `a`, active principal legs `L0,L1` in consistent raw-token units:

```text
Deposit token0: h = floor(deposit0 * S / (L0 + L1/b))
Deposit token1: h = floor(deposit1 * S / (L1 + L0*a))
```

Use consistent X36 units, full precision and conservative directed rounding. These denominators take the larger book value in the depositing denomination over contractual price band `[b,a]`, so the new shares do not dilute existing book value at any fixed price inside that band in the rational model. This is not a mark-to-market valuation or a promise of no adverse future conversions. Mint into existing working principal shares its future settlement risk; historical funded gains stay with existing owners. For an empty Active pool (`S=0`, `L0=L1=0` after synchronization), the first positive directional deposit mints exactly `h = depositRaw * SHARE_UNIT`, where `depositRaw` is the actual raw integer token amount, not the X36-scaled amount. Require `0 < h <= MAX_TOTAL_SHARES`. For two-sided deposits, execute token0 then token1 as deterministic directional mints, skipping zero amounts; only the first positive deposit into an empty pool uses the initial formula, and the next uses the ordinary proportional formula against the updated principal and share supply. For every mint, require positive minted shares, enforce caller minShares and reject `S+h > MAX_TOTAL_SHARES` before committing. Zero-value nonempty pools cannot mint shares. New shares receive current checkpoints, no historic gains. Sync provider before mint or burn. Reset the applicable vesting timestamp on successful Provide (§5).

**Minimum share balance:** for each provider-cell ownership account, the integer share balance `H` must satisfy `H == 0 || H >= SHARE_UNIT`. The balance is shared across both token directions. Each positive mint of `h` must leave `H+h >= SHARE_UNIT`; reject a mint that would create a smaller nonzero balance. Adding fewer than `SHARE_UNIT` shares to an existing valid balance is allowed if the ordinary mint requirements hold. Each partial burn must leave `H-h >= SHARE_UNIT`; reject a partial burn that would leave a smaller nonzero balance. A full provider-cell burn (`h=H`) is permitted under the ordinary Exit rules, regardless of the resulting token amounts or pending Exit fraction. Apply this invariant to every ownership mutation, including each directional mint of a two-sided Provide and composed actions; no Range identity, transfer or alternative entrypoint may bypass it. The SDK may offer a full Exit instead of an invalid dust-producing partial Exit, but must not silently increase the burn. Because `S` is the sum of provider-cell balances, every nonempty Active cell has `SHARE_UNIT <= S <= MAX_TOTAL_SHARES`. No additional parameter or persistent accounting state is required.

**Valuation policy:** use the principal-based mint equations above, with no additional premium or discount for Active Working principal, locked Quote valuation, or reference-price adjustment. A new maker acquires shared future settlement gains and risks at book principal value, not past funded Yield. This protects immediate book value within the stated band in the rational model; it does not guarantee non-dilution under every subsequent conversion or market price. Do not treat vesting as protection against principal conversion gains or dilution of future repayment Yield by new ownership. Test strategic entry before conversion or repayment, repeated Provide/Exit, and cross-block value extraction. A material adverse finding is a release blocker, not permission to silently introduce a new valuation policy.

Burn `h` shares for Exit proportionally in both directions, subject to the minimum remaining provider-cell share balance above. Compute `a=floor(A*h/S)`, `w=floor(Wa*h/S)` in X36, with exact residual allocation on a full burn of cell supply. For partial burns, retained rounding remains backed in Active. Transfer `a` to funded Exit immediately and `w` to pending Exit, then burn shares. Do not pay Active Working as cash. Apply the vested/unvested Yield attribution in §5 to the burned shares before burning; reject Exit at the same timestamp as the applicable provider timestamp (§5), including a reset from early Active Collect. Fully vested Collect does not reset that timestamp. For Range Exit, every accepted cell burn receives its own timestamp/deadline; UI should expose any cells not yet requested if batching.

**Atomic entry/exit guard:** use the applicable provider-cell ownership account timestamp, shared by both token legs. A successful Provide sets/resets it; an Exit from that account in the same timestamp must revert. No Range splitting, alternative receipt identity, delegation, Multicall, Flash callback or internal execution path may bypass this check. Existing authorized ownership cannot be transferred into a younger or older account to evade vesting or the Exit guard. Sync before minting prevents admission at pre-settlement book value after a Rent is already due. These rules block the direct same-timestamp Provide → capture → Exit path, not every possible MEV or cross-block strategy. Verify account isolation, pre-existing shares and all composed entrypoints.

---

# 5. ProductSum — principal, funded Yield and vesting

Fixed shares track principal `L[k]`; principal conversion does not change `S`. For each token, maintain funded gain index `G[k]`, provider checkpoint and backed remainder. For funded Active Yield `yX36`:

```text
G[k] += floor(yX36 * INDEX_SCALE / S)
providerNumerator = h * (G[k] - checkpoint[k]) + priorRemainder
owedYieldX36 += floor(providerNumerator / INDEX_SCALE)
remainder = providerNumerator mod INDEX_SCALE
```

Use checked wide arithmetic, a nonzero denominator and a generation-safe snapshot policy. `INDEX_SCALE=UNIT=1e36`; `S` is an integer share count, not X36 principal. With `SHARE_UNIT=1e18 <= S <= MAX_TOTAL_SHARES=1e48`, the unallocated amount attributable to flooring a single gain-index increment is strictly less than `S/INDEX_SCALE` X36 units, i.e. strictly less than `1e-24` raw token units. This bound is per funding event, not a lifetime dust bound. Provider-level division retains the numerator remainder in `[0, INDEX_SCALE)`; account for gain-index dust in the funded reserve without treating it as claimable twice.

**Numeric envelope:** the implementation uses two 256-bit limbs for cumulative indexes, checkpoints and FIFO coordinates. At `S >= SHARE_UNIT=1e18` and the admitted raw-token accounting bound `MAX_ACCOUNTING_AMOUNT=1e30`, a funding event has `yX36 <= 1e66` and its index increment is at most `1e84` (below `2^280`). Under the conservative lifetime envelope of fewer than `2^64` blocks and `2^64` funding events per block, a cumulative index is below `2^408`; cumulative FIFO principal funding is below `2^348`. Verify these event and lifetime assumptions on supported runtimes as part of the numeric release gate. This is not a proof of infinite history.

The product of a provider's checkpoint delta and its unchanged share balance must be bounded by reachable backed entitlement, not by multiplying independent worst-case maxima for cumulative index and shares. Checkpoint before every share change. While a provider holds a constant balance, its unclaimed gain numerator contributes to a funded reserve bounded by the token liability cap; add the conserved fractional remainder below `INDEX_SCALE`. This bounds the reachable numerator by the reserve cap times `INDEX_SCALE` plus remainder, below 512 bits. Use checked wide operations, validate the conservation proof and test extreme reachable states. Full provider Exit crystallizes old funded gains and clears its remainder; reset the cell index only at zero total shares, preserving all old funded credits. Do not rely on settlement-time overflow to reject previously accepted rights. No per-Rent Yield headroom reservation is needed; the Time Grid stores only Asset and Quote (§6).

Allocate gains before a related burn/depletion. New supply cannot claim past funded gains. Full burn synchronizes historical credits. Any discarded sub-X36 residual remains backed and cannot be paid twice. A zero-share pool cannot receive new Active gain; prove that settlement routes entirely to Exit when `S=0`. Provider Yield is separate from auto-reinvested conversion principal. No synthetic Yield on maturity.

## 5.1 Seven-day linear vesting

Active Yield is funded only by actual Repay/Renew. The provider may collect the vested fraction of funded Active Yield. The vesting duration is exactly `TERM`; no extra duration parameter, per-Rent provider snapshots or daily ownership buckets.

Maintain one vesting timestamp per provider's applicable shared-cell ownership account (both token legs share it), with independent owed Yield, unconditional vested credit, checkpoint and remainder per token. Range identities must not allow transfer, splitting or merging to bypass the same underlying ownership age. A successful Provide always resets the applicable timestamp. A successful Collect explicitly targeting the Active account resets its timestamp if it has nonzero shares and the pre-Collect age is less than TERM, even if it pays zero. Once fully vested, Active Collect preserves the timestamp, even if it pays zero. A claim of only unconditional credits or funded Exit tickets, without selecting Active Yield, does not reset Active age. Exit preserves the Active timestamp and freezes the applicable age on new pending tickets. Zero-share accounts cannot preserve age into a new generation: any new successful Provide resets age. Previously crystallized vested credits are unconditional and never re-vest. Initialize the timestamp on first Provide. Mere Rent, Repay, Renew, Swap, maturity, sync and principal settlement do not reset it.

```text
elapsed = min(now - providerTimestamp, TERM)
vestingFraction = elapsed / TERM
eligibleActiveYieldX36 = floor(owedYieldX36 * elapsed / TERM)
                         + vestedCreditX36
```

Compute in exact seconds with directed rounding, not daily buckets. At `elapsed >= TERM`, 100% of then-funded owed Yield is eligible, subject to raw-unit payout rounding. Before TERM, only the vested portion is eligible. This is a participation/cooldown incentive, not an exact historical attribution of every Rent's Yield. The clock is measured from the last applicable reset, not each Rent's start or the funding timestamp. Uncollected owed Yield remains subject to Provide and early Active Collect resets; already crystallized vested credit does not. A fully vested account can Collect repeatedly without re-vesting existing or subsequent funded Yield until the next successful Provide. Retain the single timestamp for both vesting and same-timestamp Exit protection: early Active Collect still prevents Exit in that timestamp, so an early provider intending to do both should Exit first. Do not introduce a second Provide-only timestamp merely to remove this residual early-Collect ordering rule. No additional minimum lock on principal beyond same-timestamp Exit protection and settlement of Working principal.

## 5.2 Exit and forfeiture — Active vesting and FIFO ticket vesting

Synchronize the provider before a burn. Let `b` be shares burned and `h` the provider's pre-burn shares, with `0 < b <= h`. Apply to each token's Active owed Yield:

```text
attributable = floor(owedYieldX36 * b / h)
vested = floor(attributable * elapsed / TERM)
unvested = attributable - vested
owedYieldX36 -= attributable
vestedCreditX36 += vested
fundedActiveYieldReserve -= unvested
// unvested is protocol surplus; not redistributed
```

Full provider burn attributes the exact remaining owed Yield. The vested amount becomes an unconditional funded credit; it is claimed separately or in a composed Exit/Collect operation without resetting the remaining principal's clock unless Active Yield is explicitly selected. Keep the X36 residual backed. Do not double-count the credited vested portion in a separate reserve. Any pre-existing Exit ticket and its funded claims remain unaffected. Pending Exit principal is reserved by FIFO (§10); future Repay Yield allocated to the Exit domain is accounted separately from the Active vesting ledger. Do not apply vesting to principal or previously vested credits.

**Mandatory FIFO Exit vesting rule:** freeze the provider's `elapsed` at Exit request on every new pending ticket, using the Active vesting clock and TERM. Apply the same Exit-time vested fraction to future Yield allocated to that ticket. An Exit before TERM forfeits the unvested fraction; it cannot become fully vested merely by waiting after leaving Active ownership. An Exit at or after TERM has a 100% eligible fraction. The frozen age is derived from the last applicable Provide/Collect reset, not the age of an individual Rent. Later Provide, Collect, Repay, Renew, synchronization, or withdrawal cannot change an existing ticket's frozen age. Pending Exit continues earning its allocated Yield on Repay/Renew until funded; only the eligible fraction is payable to the provider. Fully funded Exit principal no longer earns new Yield. Principal remains unconditionally claimable once funded, regardless of the vesting factor.

For each ticket and its Yield token, let `Y` be the cumulative net funded Exit Yield from the FIFO prefix (§10), and let `age` be the frozen `elapsed`:

```text
vestedTotal = floor(Y * age / TERM)
forfeitedTotal = Y - vestedTotal
newVested = vestedTotal - vestedProcessed
newForfeited = forfeitedTotal - forfeitedProcessed
vestedProcessed = vestedTotal
forfeitedProcessed = forfeitedTotal
```

On ticket synchronization/claim, move `newVested` to unconditional funded credit and `newForfeited` to surplus; until that touch, retain the entire unprocessed funded Yield in the Exit liability. Keep both cumulative processed amounts so splitting claims cannot change the final allocation. Vested credit remains backed and payable in whole raw units with fractional residuals retained. No owner iteration at funding, no second timer, no change to the FIFO principal prefix or deadline. Claim principal without requiring prior Yield collection; use the same bounded ticket lookup if processing both together. Example: a ticket requested at age 1 day receives 700 raw units of net Exit Yield over its lifetime. Exactly 100 raw units are vested and 600 forfeited, independently of whether that Yield is funded before or after the original provider would have reached seven days. The principal is unchanged.

For a fully vested provider (`age = TERM`), `vestedTotal = Y` and `forfeitedTotal = 0` for every subsequent funding event. For an early Exit, the fraction remains fixed even when principal settles after the provider would otherwise have reached TERM. The same rule applies to early Repay, full Repay and Renew; maturity alone creates no Yield. The seven-day vesting period is not a mandatory principal lock: Available principal is funded immediately, and pending principal may be funded earlier than its seven-day deadline.

## 5.3 Collect

Synchronize the selected cell and provider checkpoints; evaluate eligible Active Yield using the pre-reset timestamp. Collect pays whole raw units from eligible Active Yield and unconditional credits and, if requested, funded Exit claims after applying the ticket-level Yield rule in §5.2. For each token use an explicit deterministic debit order (unconditional credits first, then eligible Active Yield, then separately selected eligible funded Exit claims); retain all fractional residuals without double payment. A standalone Withdraw of an already accepted FIFO ticket does not reset unrelated Active vesting. Active principal is not collected as Yield. Optional reinvestment is a new Provide, not hidden reinvestment of Yield. Snapshot the pre-Collect age once per selected provider-cell account before computing entitlements and any timestamp change; apply the reset rule in §5.1 after debits across both tokens. A fully vested Active Collect must preserve age, so Collect then Exit in the same timestamp is permitted if the ordinary guard is satisfied. A claim selecting only unconditional credits or funded Exit claims does not select Active Yield and cannot pay from the unvested owed ledger. Provide always resets age; no call ordering or same-timestamp Collect can clear a newly funded account's Exit restriction. Preserve separately crystallized vested credits across resets. No fee on Collect. The combined-claim debit and rounding paths must be differential-tested against the specified entitlement, debit, rounding and timestamp rules.

---

# 6. Time Grid — exact maturity without individual Close cursor

Each Rent records exact `start = block.timestamp`, `end = start + TERM`, with `TERM = 7 * TIME_GRID`. TIME_GRID is a one-day mathematical and indexing unit, not a rounding rule for contractual maturity. A daily index, if needed for reads, is `floor(end / TIME_GRID)`; this never replaces the exact second. All legs of one Rent share that maturity. No daily rounding, common Sunday checkpoint, inherited maturity or shortened Commit terms.

For each cell/direction, maintain a sparse time sum tree of raw `(asset, quote)` at exact absolute maturity seconds. Asset and Quote are the only two aggregate sums; no Yield reservation or third sum is maintained. Entries combine all compatible Rents at that timestamp. Rent adds, Repay subtracts, Renew removes the selected old principal/Quote pair and adds replacement legs with a fresh maturity under a new ID. Maturity at `now >= end` is final; Repay/Renew require `now < end`. Never resurrect expired orders.

**Bounded reference construction:** epoch length `TERM = 7 * TIME_GRID`, two reusable parity slots with absolute epoch tags. For maturity `m`, `epoch=m/TERM`, `offset=m%TERM`. A sparse binary segment tree over `2^20` leaves covers offsets `[0, TERM-1]`; unused leaves are zero. Every node has two sums and an epoch tag. Only two absolute maturity epochs can contain live maturities at once because all newly admitted terms are at most TERM. Old epochs may persist until lazy sync, but before any write, settle all due balances for that cell. On slot reuse verify prior root equals the processed prefix, then set the new epoch tag; nodes tagged with a different epoch read as zero. Never clear all leaves by looping. Use absolute IDs/counters, not bare parity, to prevent stale-state reuse.

```text
sync(now):
  for each direction and each of its two tagged slots:
      due = prefixSum(maturity <= now)
      delta = due - processedPrefix
      processedPrefix = due
  aggregate deltaAsset, deltaQuote for each direction
  materialize the aggregate conversion (§9)
```

Each prefix or point change requires at most about 21 tree nodes/levels (two token sums), independent of the number of Rents and distinct timestamps. A stale entire epoch can use its root directly. Processed prefix is a pair of totals, not a per-Rent chronological cursor. Because only live future entries are edited, the due prefix never decreases. A partial Repay updates exact live principal/Quote residuals; do not touch already processed entries. A slot can be reused after long inactivity by settling the old root first. `sync` handles both directions before any principal/ownership mutation and updates Market totals and bitmap. No keeper is required for an individual claimant to trigger settlement. Collect and Withdraw must synchronize their own relevant cells in bounded work, irrespective of how many Rents have matured; no unrelated order, owner or cell may create a chronological backlog. The processed-prefix totals are checkpoints, not a cursor over orders.

At sync, all due amounts in one direction are a single settlement event. Since they share contractual cell execution conditions, aggregation is economically defined as splitting their combined exact Quote total by principal; differing raw rounding is retained in the aggregate. This is the normative allocation, not an assertion that every possible partition of sync calls yields identical provider payout composition. Earlier actual funding events can affect which FIFO Exit receives each outcome. Renter Quote recovery remains exact to its own stored residual.

Order records can remain in storage after expiry without any economic effect. Views determine expiration from timestamp even before sync. Emit aggregate maturity events. The order header exposes `live` and `redeemableQuote`; after expiry, remaining amounts are historical unpaid amounts and redeemableQuote is zero. No individual cleanup or Close entrypoint. Cleanup is not required for availability or withdrawal. Indexers must not infer a live Rent solely from existence of storage. Maturity is automatic economically and lazy in storage; it never requires individual order iteration or a mandatory keeper transaction.

---

# 7. Rent and Swap price calculation

For a gross Asset fill `x` in raw units, direction 0 requires `q=ceil(x*ask)` raw token1; direction 1 requires `q=ceil(x/bid)` raw token0. Swap and Rent use identical contractual price math at a given boundary, bounded full precision, caller maxQuote/minNetAsset (or equivalent exact input/output bounds) and deadline. Require positive gross and net Asset output and positive Quote. Swap deducts its 0.1% taker fee from gross Asset; Rent delivers the full gross Asset with no upfront fee. Maker proceeds are net of applicable conversion fees (§14). The entire gross contractual Quote is paid or locked; no extra buffer or price premium is added.

Rent consumes only `A[k]`, never `W`, `E`, funded Yield/Exit or `Q`, and each gross raw Asset fill must not exceed the post-sync additional Rent capacity (§7.1). Quote is transferred from the renter, locked physically, and not routed into opposite liquidity. For each leg:

```text
A[k] -= x * UNIT
W[k] += x * UNIT
Q[k] += q
TimeGrid.add(end, x, q)
```

Active book principal remains unchanged (`A+Wa`). Renter receives the full gross Asset `x`; principal owed on Repay is `x`. Rent has no execution fee. Validate all aggregate token deltas and backing before finalizing. Store order ID, owner, market, start/end, per-leg cell/direction, initial and remaining Asset/Quote, term Yield basis and cumulative accounting. No provider-to-renter mapping. All fills are atomic; the same new Quote cannot fund the same Rent. No upfront Yield or collateral supply shares. A Rent may consume any number of distinct compatible cells within the supported grid, caller bounds and transaction resources; each leg stores its original contractual price.

Swap consumes only Available and settles immediately. Reduce source Available by gross Asset; transfer gross Asset less the per-fill taker fee to the taker; credit gross Quote less the Active conversion fee to opposite Available in the same cell; preserve shares. Both fees enter surplus in their own denominations. Price bounds, exact-input refund/unused input and exact-net-output semantics are explicit. A multi-cell exact-input Swap consumes no more than caller input, stops at amount/price/depth bounds and never pulls unused Quote; partial execution requires caller opt-in and minimum net output. Exact-net-output must deliver exactly the requested net output or revert. At a final fill use the minimum gross amount delivering the requested remaining net output, taking the fee floor into account. At an intermediate fully consumed cell, preserve strict price priority even when a fee-floor plateau makes the last gross unit deliver zero incremental net Asset. Do not leave an executable better-priced residual merely to minimize that intermediate gross amount. Caller maxQuote remains enforced.

Swap follows best materialized executable asks ascending (direction 0) or bids descending (direction 1), not an artificial REF cutoff. It may trade at REF or either side of stale REF; the Rent capacity curve never blocks Swap. The traversal starts at the global best materialized price. If a better price falls outside the caller interval, reject instead of skipping it; if the next price is beyond the caller's worst permitted boundary, stop and apply the requested fill mode. Each selected cell is synchronized and the ordered path is revalidated before consumption. No fixed fill count. REF changes only according to the directional rule in §2. Explicit partial mode does not turn an out-of-gas revert into a successful transaction. Dust can still increase traversal cost or trigger a strict price-bound rejection; it does not create an arbitrary fixed-fill barrier.

## 7.1 Direct Rent execution — distance-based capacity and inward traversal

**Swap: best price first. Rent: far → near.** Both Limit and Range use the same shared cell ownership and liquidity accounting. All whole-raw Available capital in the supported domain is Swap-eligible. Rent capacity is graduated by distance from REF. There is no independent minimum-distance condition, separate Limit/Range pool, price history or per-provider election. Capacity is a restriction on new rental principal, not a reservation or guarantee of future Swap depth.

Let `r` be the initialized canonical REF snapshot at the start of the Rent action, `g=PRICE_GRID`, `s=10*g=DISTANCE_SCALE`, `t` the actual canonical execution boundary and `target` the caller-selected aligned absolute far boundary. Define the signed maker-favorable distance `delta=t-r` for direction 0, `delta=r-t` for direction 1. Use widened signed arithmetic and valid aligned tick bounds. No unsigned subtraction until positive distance is established. The curve is symmetric in economic direction, not an absolute-value permission to Rent on the wrong side of REF.

| Direction | Search interval | Traversal from target | Example (GRID offsets from REF) |
| --- | --- | --- | --- |
| 0 — deliver token0, canonical ask `t=upper` | `r < t <= target` | descending ticks | +5 → +4 → +3 → +2 → +1 |
| 1 — deliver token1, canonical bid `t=lower` | `target <= t < r` | ascending ticks | −5 → −4 → −3 → −2 → −1 |

REF itself has zero capacity; the wrong side is ineligible. The first positive aligned boundary is one GRID away as a consequence of the Price Grid and capacity formula. Do not introduce a separate minimum-distance check. Absolute caller price limits intersect these intervals. A target-only interval is valid. Invalid targets and empty eligible intervals revert; insufficient depth may succeed only if explicitly authorized partial execution satisfies the minimum output. The SDK translates selected maximum distance, direction and decimals into absolute aligned limits. Execution never shifts absolute bounds as REF moves. Enforce max gross Quote, max full-term Yield and deadline. At one GRID, contractual Quote is approximately 1.005% above the reference conversion rate in the maker-favorable direction, ignoring rounding and taker fees. This is not a guarantee of external price or actual executable depth at REF.

**Capacity — local per cell/direction, derived on demand:**

```text
Wa = W - E                        // Active Working, X36
L = A + Wa                        // Active principal in this direction, X36
n = min(max(delta, 0), s)          // widened signed distance, then unsigned
C = n / s                         // exact rational, not a stored percentage
workingLimit = floor(L * n / s)   // X36, checked wide mulDiv
capacityX36 = min(A, max(0, workingLimit - Wa))
capacityRaw = floor(capacityX36 / UNIT)
0 < grossRentAssetRaw <= capacityRaw
```

When `delta<=0` or `L=0`, capacity is zero. Compare before subtraction to avoid underflow. At `delta>=s`, `workingLimit=L` and capacity is all whole-raw Available principal. Floor once to raw units after deducting Active Working; never round upward to admit a Rent. Do not mix opposite-direction inventory, locked Quote, funded gains or pending Exit into the denominator. This deliberately uses Active Working (`W-E`), consistent with the existing Active book; pending Exit is excluded from both numerator and denominator, remains owed and retains FIFO priority. No new state or transfer is created by the capacity calculation.

| Distance (GRID) | Maximum Active Working fraction | Yield multiplier on variable component |
| ---: | ---: | ---: |
| 0 | 0% | 100% (not executable) |
| 1 | 10% | 90.91% |
| 2 | 20% | 83.33% |
| 5 | 50% | 66.67% |
| 8 | 80% | 55.56% |
| 10 | 100% | 50% |
| 20 | 100% | 33.33% |

Example: at distance 2 GRID, `A=900`, `Wa=100`, `L=1000` raw-equivalent units. The limit is 200, so additional capacity is 100, not 180 or 200. After that Rent, `A=800`, `Wa=200`, `L=1000`; another Rent has zero capacity at unchanged REF. At distance 10 GRID the entire remaining Available balance is rentable. Rent shifts A into Wa, preserving L; repeated or split Rents cannot bypass the cap at unchanged state. Provide, Swap, Exit, Repay, sync and REF movement change capacity naturally through existing state. A subsequent Swap can consume the remaining Available and REF can move toward old Working, leaving Wa above the newly computed limit; this is valid and simply blocks additional Rent until headroom returns. Never recall, reprice, liquidate or shorten an existing Rent. Exit may remove Working from Active into pending E; its principal rights and exact deadline are unaffected. Capacity is not a global invariant `Wa<=C*L` after arbitrary actions, nor is it a cap on total W including Exit.

**Discovery:** use the Available bitmap in reverse order. A set bit represents materialized Available, not necessarily positive Rent capacity; do not clear a Swap bit for a zero-capacity Rent candidate. Select candidates from target inward, synchronize and revalidate capacity and ordered materialized depth before pricing. Skip empty or zero-whole-unit-capacity cells. Track inspected candidates and fills for diagnostics, without arbitrary count limits. The finite supported grid, explicit price bounds, REF and requested amount terminate traversal; no outward fallback, SDK-selected tick path, separate capacity bitmap or unrelated maturity scan. Fix post-sync Market totals before pricing and apply integrated utilization intervals sequentially in actual far-first order. Recompute/check capacity at consumption against authoritative state. Core fills full requested Asset or reverts unless explicit partial mode is authorized. Lens exposes both Available and additional Rent capacity, the current REF and scope of synchronization; preview cannot guarantee execution. The caller sizes requests for actual gas/transaction resources. Existing settlement rights must remain independently executable.

Renew settles the selected old principal under its original rights first, then uses ordinary new Rent rules: initialized current REF, same inward traversal, post-settlement local capacity and global pricing. The entire selected amount must fit replacement capacity or the entire Renew reverts. No grandfathering of old legs, in-place maturity extension or priority over Exit. Existing Repay, maturity, Exit, Withdraw and Collect remain independent of current capacity. Only actual Swap moves REF; a preceding Swap in the same Multicall or Flash callback can change subsequent Rent capacity. Snapshot once per Rent action; no intermediate callback or hidden REF change. Test dust/reference manipulation, temporary Provide/Exit capacity expansion, and stale materialized book. No TWAP, history or new anti-manipulation state is approved.

---

# 8. Utilization and rental Yield

Per Market direction, aggregate across cells in the same token denomination:

```text
A_market = sum(A_cell)
Wa_market = sum(W_cell - E_cell)
T = A_market + Wa_market
U = Wa_market / T
```

If `T=0`, define displayed U=0 and no rentable depth. Locked Quote and funded gains do not participate. Exit does not have a separate utilization factor: pending Exit is removed from Active Working, and funded Exit is excluded from Available. Never add unlike tokens or use oracle-valued TVL as a denominator.

The counters are **materialized book totals**, updated whenever a cell changes or syncs. Before quoting/executing a Rent or Renew, synchronize all selected cells; pricing uses the resulting Market totals. Other unsynchronized maturities may remain in book Working until their cells sync. This deliberately avoids a global processing prerequisite and makes the chosen pricing rule deterministic for a given book state. UI exposes this distinction, and can sync selected/other cells in a separate call. An exact instantaneous Market projection would require an additional proven index; do not claim it exists in this baseline. Stale pricing is an economic risk, not a backing or deadline dependency; test it and improve only if warranted.

**Utilization scope:** use unweighted global utilization per Market direction, not local or distance-weighted utilization. The core maintains aggregate Available and Active Working counters; calculate utilization on demand from them in O(1). Do not store a separate utilization percentage or introduce a weighted price index. Capital at any distance in the same direction contributes equally to these aggregates, including Available liquidity with zero Rent capacity; only new Rent execution is constrained by the local capacity in §7.1. All supported cells are mathematically executable in both directions (§2); sub-raw residuals remain accounted. Global utilization controls price, not the local capacity ceiling. No utilization reclassification when REF changes. The distance discount applies to each executed Rent leg, not the weight of supplied capital. Extra distant Available principal can reduce the variable rate near the reference; this is an accepted pricing trade-off, not a backing failure. The minimum marginal rate remains 1 bps per TIME_GRID. Real capital is required to increase Available; same-timestamp Exit protection blocks the direct atomic Provide–Rent–Exit pattern, but does not prevent temporary cross-block capital or all composed manipulations. Test strategic provision/withdrawal, stale book state, cheap fixed-term Rent and profitability including capital costs, gas, and maker losses. Do not add a weighting mechanism without evidence and a separate design decision.

Marginal Yield per TIME_GRID (one day) in bps, using actual execution boundary `t`:

```text
 distance = abs(t - refTick)  // raw ticks, not UI percentage
 D = (10 * PRICE_GRID) / (10 * PRICE_GRID + distance)
 r(U,distance) = MIN_YIELD_BPS + (MAX_YIELD_BPS - MIN_YIELD_BPS) * U^3 * D
```

Equivalently, if `d = distance / PRICE_GRID` is the exact fractional distance in grid steps, `D = 10 / (10 + d)`. Use raw ticks in integer implementation; do not truncate distance to whole grid steps before calculating the discount. Rent/Renew require initialized REF; `D=1` at distance zero is a mathematical counterfactual, not an executable Rent. Higher utilization raises rate, greater price distance reduces its variable component, minimum remains 1 bps per TIME_GRID. At ten Price Grid steps, D=1/2 (approximately +10.52% or -9.52% from the reference). The mathematical ceiling is 100 bps per TIME_GRID at U=1 and distance=0; positive capacity first occurs one GRID from REF, giving an executable-interval marginal upper bound of 91 bps/day (6.37% over TERM before rounding). This is a curve bound at U=1, not a claim that the full utilization interval can be executed in a single cell or action. A Price Grid step is approximately 1% price movement, not guaranteed profit. This is a relative pricing incentive: at low utilization, near-reference Rent can still be cheap. No reference-price protection claim for discounts; users accept max Yield. The curve is mathematically bounded and monotone, not a guarantee of economic calibration.

For fill `x` in raw units, use a constant post-sync `T` in raw-equivalent principal units and calculate `u0=Wa/T`, `u1=(Wa+x)/T`; new Rent changes `A` and `Wa` equally in opposite directions, so T is constant. The exact rational full-term Asset Yield:

```text
F = ceil((TERM / TIME_GRID) * T / BPS * (
      MIN_YIELD_BPS * (u1-u0)
      + (MAX_YIELD_BPS-MIN_YIELD_BPS) * D * (u1^4-u0^4)/4))
```

Here `BPS = 10000` is a unit conversion, not a new economic parameter. TERM/TIME_GRID is exactly seven. In X36 implementation, convert T and x to consistent units and apply the final raw-unit ceiling once per leg. For multi-leg fill, apply intervals sequentially using current cumulative utilization and each leg's distance; no double counting newly consumed liquidity. Fix `F` per leg for the term. Apply the exact rational ceiling. A directed fixed-point interval may be used when its endpoints have the same ceiling. Resolve an ambiguous endpoint with bounded exact arithmetic. A zero raw full-term Yield from rounding is not permissible for positive admitted principal; final ceil provides a positive full-term quote. Marginal bounds apply to the mathematical curve before raw-unit rounding, not to the effective percentage of dust-sized rents. A later partial payment may have zero incremental Yield under §11. Do not quote marginal rate as actual integrated cost. At zero-to-full utilization at REF the counterfactual average full-term rate is 1.8025%; at distance 1 GRID the hypothetical integral over the full 0-to-100% utilization interval is 1.645%, before raw rounding. The local capacity and actual ordered fills constrain achievable intervals; this integral is a curve reference, not a fill quote.

---

# 9. Settlement — direct locked Quote, Exit first

For each settlement event (Repay or aggregate maturity) in a cell/direction, let `x` be extinguished Asset principal X36, `a` returned Asset principal (Repay) or zero (maturity), `q` gross Quote released to providers (maturity only) in X36 before domain conversion fees (§14), and `g` net funded Asset Yield (Repay/Renew). Let `e=min(E,x)` and `v=x-e`. All amounts are nonnegative; principal `x>0`.

```text
exitAsset = floor(a * e / x)
exitQuote = floor(q * e / x)
exitYield = floor(g * e / x)
activeAsset = a - exitAsset
activeQuote = q - exitQuote
activeYield = g - exitYield
W -= x
E -= e
```

The Quote split above is gross; charge each domain's conversion fee from its actual gross allocation, using the whole-raw-unit floor in §14. Subtract the fee from that domain before funding its principal; never split net Quote at a blended rate. The split residual stays in Active; if `e=x`, all gross Quote is Exit. No fee on returned principal or released renter Quote. Fund Exit principal and associated Yield using §10; Active returned Asset becomes Available in source direction, net Active Quote becomes Available in opposite direction, and Active Yield updates ProductSum. On maturity decrement raw Q by the exact gross tree delta, not the net allocation; credit the fee to protocol surplus. On Repay decrement Q by the exact released Quote and return it to the renter. Expired Rent cannot reclaim Quote. At every transition `E <= W` and share/custody equations must hold. Settlement at one cell never depends on any other cell's Rent.

---

# 10. Exit — FIFO principal funding, no global flag

Exit receives settlement first, with FIFO funding **by pending principal units**, not an iteration over exiting owners. This prevents a later Exit from diluting earlier deadlines. Without FIFO or equivalent reserved maturity assignment, pooled pro-rata Exit distributions can leave old requests partially unfunded when newer Exit claims are added.

Each cell/direction has monotonic X36 counters `exitIssued`, `exitFunded`, satisfying `E=exitIssued-exitFunded`. A new pending Exit of `w` reserves the interval `[exitIssued, exitIssued+w)` and advances issued. Store owner, cell/direction, immutable deadline `requestTime+TERM`, interval bounds, frozen vesting age (§5.2), per-token claimed amounts, and cumulative processed Exit Yield amounts. Immediate Available withdrawal is funded separately. Zero pending principal never creates an interval. No flag, no delay for fully funded Exit. A Range burn makes at most two pending intervals per cell.

When a settlement funds `e>0`, append one funding event indexed by monotonically increasing funded principal, with interval `[l,r)` where `l=exitFunded` and `r=l+e`, and net Asset principal, Quote and Yield funded for that interval. Advance `exitFunded=r`. Store cumulative token funding at the end of each event. This is an amount-indexed cumulative funding ledger; it never loops over Exit owners or individual Rent orders. Funding records are append-only for the baseline, and their count grows with actual settlement events that fund Exit, not with dormant order count. Counters must be checked for overflow, and admission reserve enough headroom to settle all existing exposure; no counter reset while old claims exist. Optional archival/compaction is out of scope.

For a prefix principal coordinate `z` in funded history, locate the first funding record ending at or after `z`, then evaluate cumulative funding at `z` for each token/gain stream. The record index is an index into onchain storage, not an emitted event log or a withdrawal history. The core performs bounded binary search at claim time (§10.2); YieldLens exposes read-only claim previews via `eth_call`.

```text
prefix(z) = priorCumulative + floor(eventAmount * (z-l)/(r-l))
claim([a,b)) = prefix(min(b,exitFunded)) - prefix(a)  // if exitFunded > a
```

Clamp unfunded coordinates; define prefix(0)=0. Use the same prefix function for all tickets, so adjacent claims telescope exactly, including integer residuals. Store per-ticket amount already withdrawn and pay only the incremental claim; apply §5.2 to the cumulative net Yield stream separately, not to principal or Quote. Unprocessed funded Yield remains backed until claim processing; forfeiture is accounted lazily per ticket without touching other owners. Core funding remains O(1) per settlement event (apart from other ordinary cell accounting). The claim lookup is O(log N), where N is the number of funding records. Funding itself remains independent of ledger length. No provider enumeration, no individual Close cursor. Funded Exit remains a separate physical liability until actually withdrawn; unclaimed funded balances do not limit Rent. Provider can withdraw portions as funded, in either/both tokens, without a market-price Swap.

## 10.1 Seven-day deadline argument

After sync at an accepted Exit request, the old outstanding principal `W_old` includes all existing Exit principal and the new interval's pending portion. The amount still required to fund the prefix ending at this request is at most `W_old`, because `E<=W`. All old Rents expire by `requestTime+TERM`, or extinguish earlier through Repay or atomic Renew. Every extinguishment funds the oldest pending Exit principal first. A new Rent does not reduce funded principal, and a later Exit appends after the old prefix. Therefore by the deadline, old principal alone suffices to fund that prefix, regardless of new Rents, later Exits, price movements or voluntary repayment. If a Rent renews, it must actually extinguish the selected old principal through the same settlement and fund Exit first (§12). It cannot simply move its maturity when Exit is pending.

With locked Quote, all maturity outcomes are already physically backed. A claimant can trigger bounded sync on its cell at or after the deadline and then withdraw funded tokens; no automatic transfer or guaranteed transaction inclusion is implied. This proof assumes correct integer backing, admission capacity, and permissionless gas-bounded execution. Vesting is independent: it must never delay principal or already funded unconditional Exit claims. Native Flash cannot leave any deficit after its transaction. The guarantee does not claim that a wide Range's entire withdrawal must fit in one transaction. Each accepted cell request has its own immutable deadline, and all are independently claimable.

New Rent continues against Available. No global or local blanket Exit flag, no dependency graph, no protection mask. Dust Exit creates only its own pending amount; it cannot switch off other users' rental capacity. It can affect a particular renewal if that principal must fund it and insufficient Active liquidity remains, but cannot globally disable Renew. Spam/storage grief and minimum raw amount rules still need testing.

## 10.2 Indexer-free FIFO lookup — one canonical binary search

Keep the append-only cumulative funding ledger (§10) as the sole authoritative history. Expose read access to record count and records by cell/direction and ordinal index through core getters and YieldLens. No extra search index, duplicate ledger or offchain event reconstruction is required.

Core synchronizes the relevant cell first, derives the actual ticket coordinates `a` and `min(b, exitFunded)` from storage, and computes each nonzero funded prefix by lower-bound binary search for the first endpoint `r >= z`. For the selected record, the predecessor endpoint `l` (zero for first record) and current endpoint `r` satisfy `l < z <= r`. Read cumulative endpoints from authoritative storage; require `r>l`. Compute the prefix using the canonical interpolation formula (§10). For zero or unfunded coordinates skip unnecessary lookup. A fully funded prefix at the ledger end can read the last cumulative record directly. Debit already claimed amounts, update processed Exit Yield, and transfer whole raw units under ordinary custody and authorization rules.

Use an overflow-safe midpoint and a fixed bit-width-derived iteration bound (at most 256 iterations per endpoint for uint256 record ordinals; approximately 20 for one million records). Benchmark worst-case reachable history and combined sync/Withdraw. Record ordinals remain stable once appended. Neither SDK nor Lens supplies record indexes to mutating core operations. Lens may call or reproduce the same read-only search for previews via `eth_call`, without transaction gas; previews must distinguish materialized and projected state. No mandatory external callback or Lens invocation from core.

Keep one lookup path in the v0.7 baseline. No optional lookup hints, second validation path or trusted service. A later optimization requires measured gas/bytecode evidence, explicit review, equivalent entitlement and independent direct claims; it is not part of this implementation target.

---

# 11. Repay and Yield rounding

Before maturity, owner-authorized Repay returns Asset principal plus accrued Yield. Support partial or full Repay by explicit positive gross Asset amount no greater than the order's remaining principal. For each leg remaining gross principal `A`, locked Quote `Q` and repaid amount `x<=A`:

```text
releasedQuote = floor(Q*x/A)   // full Repay releases exact residual Q
A -= x
Q -= releasedQuote
TimeGrid.subtract(end, x, releasedQuote)
```

Partitioning can change intermediate raw-unit refunds but full recovery is exact. Allocate repayment in stored leg order; full repayment clears all residuals.

**Incremental settlement:** the order stores a cursor to the first nonzero remaining leg (or legCount after full Repay), remaining Asset and remaining Quote aggregates, and immutable original start/end. Every preceding leg has zero remaining principal and Quote. Process only the prefix touched by the requested amount; partially repaid head remains the head, fully repaid legs advance the cursor. Update aggregate balances and cursor atomically. Do not copy, scan or delete the entire leg array to repay a small amount. One positive raw unit can be repaid independently before maturity; an amount covering the current leg cannot depend on the number of later or previously repaid legs. Two passes over the touched prefix are sufficient for action-level fee attribution, followed by exact token transfers. Read order liveness and aggregate balances in O(1); expose legs by caller-sized page. Gas for Repay is proportional to touched legs and ordinary bounded cell accounting, not total order length. Large orders can be repaid in multiple transactions, with real elapsed Yield and independent deadlines applying to each. Neither the cursor nor stored historical balances grant a post-maturity repayment right.

For a term with initial principal `A0`, fixed full-term Yield `F0` calculated over `(end-start)/TIME_GRID`, and start/end, accumulate billable exposure `B += x * max(1,now-start)` for each repaid principal amount. Billable elapsed is capped by term duration; before maturity only. TIME_GRID is the rate unit, not a minimum billing interval: elapsed Yield is prorated in exact seconds by `elapsed/(end-start)` (equivalently `(elapsed/TIME_GRID)/(TERM/TIME_GRID)`). Do not round elapsed time to days or separately round daily Yield. Cumulative gross Yield `Gnew=ceil(F0*B/(A0*(end-start)))`; charge `Gnew-Gcharged`, then set Gcharged=Gnew. Use one exact numerator/ceiling at the defined scope (per leg). Partial repayments at equal elapsed time have the same total accrued Yield regardless of splitting; subsequent payments may legitimately have zero incremental raw Yield due to earlier ceiling. Full Repay settles all remaining elapsed exposure. No refund of previously funded Yield, no upfront premium.

Charge a 1% Repay fee, floored to whole raw units on each Repay action: `yieldFee=floor(grossYield/100)`. Sum the funded gross Yield of the action in the same Asset denomination, allocate fee deterministically across touched legs using cumulative proportional prefixes, and never charge more than each leg's funded Yield. Net Asset Yield allocated under §9. Actual transfer checks and caller maxYield protect execution. Only collected funds create gain credits. Maturity extinguishes remaining principal with no unpaid Yield liability. Renew settles the selected old principal under this same fee rule and creates a new order with fresh exposure and charged Yield. No additional renewal fee or lifetime fee counter. Verify cumulative gross Yield split-payment behavior and the per-action fee-floor partition sensitivity. Do not confuse cumulative gross billing with cumulative fee charging.

---

# 12. Renew — atomic Repay + Rent helper

Renew is a composition of existing operations, not a new economic primitive or a right to continued rental. It is optional and owner-authorized, before expiry; new start `now`, new end `now+TERM` must strictly extend old end (`now>oldStart`). No automatic Renew, grace period, special reservation, maturity-only extension or priority over Exit.

The helper renews an explicit selected positive amount up to the remaining gross principal in the same Market and direction. It executes ordinary Rent selection subject to caller price limits, available depth and new Yield/Quote bounds; the old cell or price can be selected explicitly but is not reserved or guaranteed. The old ID retains its owner, remaining principal, original end and cursor; the replacement receives a new monotonic order ID, same owner/Market/direction, new start/end and independently recorded legs. A full Renew makes the old ID non-live by exhausting principal. A partial Renew leaves the old remainder independently repayable until its original end. A separate Repay and Rent remain available.

```text
Synchronize only old legs touched by the specified Repay amount
Calculate and settle selected principal + elapsed Yield
    -> extinguish selected old Working and remove corresponding Time Grid amounts
    -> fund FIFO Exit first, return Active residual to Available
    -> release corresponding old Locked Quote
Synchronize/revalidate replacement cells and quote a fresh Rent
    -> consume only eligible post-Repay Available
    -> lock full new Quote; insert fresh exact maturities under new ID
Net Asset and Quote transfers; validate all bounds and backing
Commit atomically, or revert every change
```

Require sufficient post-settlement additional Rent capacity for the entire selected renewed principal, not merely Available depth. Replacement partial fill is prohibited; partial Renew refers to the amount of old principal selected. Price and integrated Yield are calculated using normal post-settlement Rent rules, including current reference tick, local capacity and materialized Market utilization. Pay accrued Asset Yield, including the ordinary 1% Yield fee; Rent itself is free. No new gross Asset transfer is necessary when old and new principal match. If new required Quote exceeds the released Quote, collect the difference; if lower, refund the difference. Netting must not create temporary spendable liquidity from still-locked Quote or conceal a deficit. Use separate bounds for old accrued Yield, new full-term Yield and new Quote/top-up; enforce caller deadline and ordinary price limits.

If a pending Exit consumes returned principal or the replacement cells lack sufficient additional Rent capacity, Renew fails. Every state change rolls back, so the existing Rent keeps its original rights, cursor, principal and maturity; no replacement ID or transfer persists. Renew can succeed if replacement liquidity exists without displacing Exit. It cannot move the old maturity in place. No extra fee, accounting pool, or special liquidity flag. Emit Repaid for the old ID, RentOpened for the new ID, and Renewed linking both IDs with amount/new end.

---

# 13. Custody and numeric safety

For each token, use one normative X36 backing ledger across all Markets:

```text
MarketLiability[token] =
    sum(cell Available[token])
  + sum(cell LockedQuote denominated in token)
  + fundedActiveYield[token]
  + fundedExit[token]       // includes immediate principal, funded events and funded Exit Yield
  + residualCredits[token] // only if removed from another bucket; includes unconditional vested credit if separate

balanceOf(core,token) * UNIT = sum(MarketLiability[token]) + surplus[token]
surplus[token] >= 0
```

All terms are disjoint. Funded Active Yield includes owed Yield (vested or not) and vested credits unless a credit is accounted separately. Fees, forfeited Active Yield and processed forfeited Exit Yield are protocol surplus, not user liabilities. Unprocessed gross-of-vesting, net-of-fee Exit Yield remains a funded liability until the ticket-level calculation in §5.2; only then may its forfeited part become surplus. Only whole raw units of nonnegative aggregate surplus may be sent to immutable `FEE_TO` (§14). Locked Quote raw balances convert to X36 exactly. W, Active shares, pending E, time-tree sums, Exit prefix indexes, provider snapshots and event records describe existing claims and are not extra custody. Historical claims remain counted even after burn or expiry. Dust is kept backed and cannot simultaneously count as surplus and user credit. Donations never mint shares. Withdraw/Collect pay only whole raw units, retaining fractional credit; never round each liability down before aggregate backing check. Validate exact balance deltas for accounted transfers. The model requires truthful balances, ordinary transfer semantics and no external authority or side effect that can debit the core outside its authenticated transfers. Fee-on-transfer, false-return, rebasing or callback behavior is rejected when detectable and incompatible with these rules. An incompatible token can impair value and transfers in Markets that use it. It cannot grant claims on unrelated conforming-token custody. Token and Market admission are permissionless and do not certify token behavior. The sole temporary accounting credit is the original principal of the isolated Native Flash in §15.

Backing checks are token-local. An action validates each token it transfers or uses for new exposure. A pure internal reclassification conserves or reduces each token's aggregate physical liability, so synchronization, Exit reservation and ticket crystallization do not query ERC-20 balances. Withdraw and Collect support a two-bit payout mask for token0, token1, or both. Unselected claims remain backed and claimable. Actual payouts validate the selected paying token's balance and exact transfer, and a requested two-token payout reverts atomically if either leg fails. Selecting Active Yield always applies the shared vesting clock across both token legs, including for a single-token payout. The seven-day guarantee funds principal entitlements, with transfers subject to the payable token's behavior.

The EVM admission expression is `liabilityX36[token] + 2*workingX36[token] <= MAX_ACCOUNTING_AMOUNT*UNIT`; existing settlement does not require new admission. Use the fixed accounting constants in §2, the share and gain-index envelope in §4.1 and §5, directed Q240 price arithmetic, Q128 utilization and the `MAX_ACCOUNTING_AMOUNT=1e30` raw token admission envelope with checked aggregation. Establish explicit bounds for market sums, cumulative liabilities, time tree, exit lifetime counters, products and surplus arithmetic before deployment; use 512-bit or wider checked mulDiv as necessary, not unchecked intermediate multiplication. Solidity must reject unsupported extreme amounts before admission, establish arithmetic headroom for every previously accepted position to settle, and never rely on overflow to reject required Repay or Withdraw. Apply the static minimum-share and gain-index lifetime envelope in §5 without per-Rent Yield index reservations; other liability, principal and FIFO counter bounds remain mandatory. PriceGrid/YieldMath and integer fee rules must be verified against exact rational values including minimum/maximum tick and differing decimals. No untested precision claim. Expose token liability and total gross Working through Core so Lens can distinguish user limit checks from accounting admission. A mathematically supported price or passing user limits does not imply available global headroom.

---

# 14. Fees and economic policy

**Fee policy.** Incentivize ongoing Active liquidity while charging for Swap access, conversions, funded Yield and Flash. No upfront Rent fee, no additional Renew fee, no maturity Yield payment, no withdrawal fee or liquidation.

| Operation | Fee | Basis / payer |
| --- | ---: | --- |
| Swap taker | 0.1% (10 bps) | Gross Asset output, deducted from taker receipt |
| Active conversion (Swap or maturity) | 0.01% (1 bp) | Gross allocated Quote, deducted from Active maker proceeds |
| Exit conversion at maturity | 0.1% (10 bps) | Gross allocated Quote, deducted from Exit maker proceeds |
| Yield (Repay/Renew) | 1% (100 bps) | Actually funded gross Asset Yield, deducted from maker Yield |
| Flash | 0.01% (1 bp) | Raw token accessed, paid in addition to principal |
| Rent | 0 | Full Asset delivered |
| Provide, Exit, Withdraw, Collect, sync, fund | 0 | No protocol fee |
| Renew | 0 additional | Ordinary funded Yield fee only |

Whole-raw-unit floors, no minimum fee. For each Swap fill: `takerFeeRaw=floor(grossAssetRaw/1000)`; `activeFeeRaw=floor(grossQuoteRaw/10000)`. Deliver net Asset, credit net Quote, and put the fees in surplus in their respective tokens. On each cell/direction aggregate maturity, first split gross Quote in X36 by Exit-first principal allocation (§9). For each allocated gross domain amount `qX36`, compute `feeRaw=floor(qX36/(UNIT*divisor))`, divisor 10000 for Active and 1000 for Exit. Deduct `feeRaw*UNIT` from the corresponding allocation; all raw Locked Quote is extinguished. No per-owner or per-ticket conversion fee; no second charge at claim. Yield fee is `floor(grossYieldRaw/100)` per Repay/Renew action (§11); Flash fee is `floor(amountRaw/10000)`. Fee rounding may depend on partitioning; benchmark and test. Repay and Renew do not trigger conversion fees on returned principal or unlocked Quote. Independent actual Swap/maturity conversions retain ordinary fees.

At one GRID of 100 raw ticks, the gross same-cell round-trip price factor is `1.0001^100`; the Active maker net factor after two 0.01% conversion fees is `1.0001^100 * (1-0.0001)^2`, approximately +0.9848% in the starting token for a completed full-size cycle, ignoring raw rounding and other costs. This is contractual spread, not guaranteed realized strategy profit. Swap taker fees are borne by takers, not those maker proceeds. Renters can still choose favorable settlement; a maturity conversion fee is protocol revenue, not maker compensation. The linear capacity curve and inward priority limit new rental exposure near REF, not all future grid interruptions or economic losses.

All protocol fees, forfeited unvested Yield and eligible donations form surplus, not new LP fee distribution or separate user claims. Permissionless fee collection transfers only to immutable `FEE_TO`, using `floor(surplusX36/UNIT)` after strict backing checks; no mutable treasury, fee rate governance, or collection during Flash. No administrative rescue of user liabilities. Active conversion principal reinvests net proceeds. Gas remains separate from protocol fees.

## 14.1 Economic validation — release gate (open)

Maker-selected Limit prices and grid Ranges are the intended products. Rent can use waiting liquidity and generate Yield on Repay/Renew, while maturity converts at the original agreed boundary. The linear capacity curve prioritizes nearby grid liquidity while allowing full Rent capacity at or beyond 10 GRID; far-first traversal prefers waiting capital within user bounds. Neither guarantees demand, nor preserves all future grid trades. No upfront premium is approved.

The structural optionality remains: for one unit of Asset at contractual Quote `K`, a rational renter able to source Asset repays at the last opportunity if `(1+y_t)*S_t < K`, where `S_t` is market price and `y_t` elapsed gross Yield fraction. Fully vested maker receives `(1+0.99*y_t)*S_t` on Repay or `(1-f_m)*K` at maturity, ignoring rounding, where `f_m=0.0001` Active or `0.001` Exit. Early Repay is possible. Locked Quote is recoverable on Repay and is not guaranteed maker compensation. Compared to an otherwise identical completed immediate conversion at K, Rent may delay conversion or leave the maker with Asset instead. Comparing to an immediate Swap at a distant K is conditional, not evidence that such a Swap would have filled at the starting spot.

**Execution incentives and reference risk.** At the same contractual execution boundary, a fee-free Rent delivers the full gross Asset whereas Swap deducts its taker fee. A renter may choose maturity instead of Repay, delaying maker conversion and potentially reducing protocol revenue relative to Swap. When comparable Swap depth exists at REF, a Rent at positive maker-favorable distance requires more gross Quote per gross Asset (approximately 1.005% at one GRID); this is not a guarantee of higher cost relative to the actual executable Swap book. Test thin, wide and stale books, exhaustion of nearer Swap depth, same-boundary substitution, and intentional maturity. In an ordinary two-sided cell, a Swap delivering token1 at the bid can set REF to the lower boundary under the directional rule; the best executable ask can then be the upper boundary of that same cell, one GRID away. A subsequent Rent delivering token0 can consume up to `min(A, max(0, floor((A+Wa)/10)-Wa))` in X36 before raw-unit flooring, even though the same ask is the best Swap price. The symmetric case follows a Swap at the ask. No manipulation or stale REF is required. Compare actual net Asset output, locked Quote, conversion delays, blocked fills and fee revenue, including a renter intentionally holding to maturity. Rent remains fee-free under this specification.

Directional REF resolves the demonstrated wrong-direction dust update, not all low-cost price movement. The capacity curve is a liquidity allocation rule, not a manipulation-resistant price guarantee. Its economic effectiveness depends on the executable book around REF. A small Swap can move REF substantially in the permitted direction across a wide or thin book, including within a transaction, and can change Rent eligibility, capacity and Yield. Test both directions, including deliberate REF movement followed by Rent or Renew. Locked Quote backing and existing settlement rights do not depend on REF.

Only mathematically executable cells are admitted. Distant executable supply still dilutes global utilization and temporary cross-block capital can change Rent pricing. Funded Yield checkpoints protect past gains, not incumbent share of future Repay Yield; a large late Provide can dilute future yield and then forfeit its own unvested allocation rather than redistribute it. New supply also shares future Working conversions at book principal valuation. These are open economic findings, not new accounting or fee rules. Evaluate the magnitude and cost of JIT dilution, late entry, and intentional maturity as part of the gate; do not imply they are remediated by the execution changes.

Evaluate the opportunity cost of rented principal that is unavailable for Swap when a price touches its Limit or Range boundary. Compare matched Limit orders and matched multi-cycle Ranges with and without Rent, including both price-driven repayment and utility-driven renters (such as Multiply users), and sensitivity to volatility and utilization. No isolated rental model establishes a strategy-level profitability guarantee.

**Required economic release evidence:** predeclare representative asset pairs, price paths and volatility, demand/fill and repayment assumptions (including rational adverse selection and actual utility-driven renters), capital opportunity costs, fee/rounding/slippage/gas, and comparable initial allocations. Compare matched Limit orders with and without Rent, and matched multi-cycle Swap-only and Swap+Rent Ranges; report Hold as an exposure benchmark, not a universal required outperformance condition. Include realistic bid/ask execution, existing Working exceeding the current capacity after REF changes or Swap/Exit, repeated Rent attempts, temporary capital expanding capacity, stale/manipulated REF, temporary capital supply, Renew failures and both directions. Report expected net returns in token and common numeraire, drawdowns, blocked grid fills, utilization, maker retention and protocol revenue. Quantify break-even incremental activity: if Rent causes expected net maker shortfall L relative to matched Swap-only strategy and incremental activity earns positive net contribution c per unit of volume, the required incremental volume is L/c (if c≤0 and L>0, no finite positive volume closes the gap under those assumptions). Avoid double-counting already-modeled fills or assuming every extra Rent is profitable. Fix numerical maker-return and risk budgets with product owner before evaluating scenarios, report uncertainty and sensitivity to demand, and require explicit signoff for intended launch strategies. No pass mark is asserted here. No new premium or term changes are authorized by this specification. Implement and test the selected architecture; do not deploy an immutable economic model without review of this evidence. If evidence fails, revisit the smallest affected economic policy by explicit approval.

---

# 15. Execution, interfaces and periphery

Execution phases: **Synchronize · Calculate · Aggregate · Validate · Execute · Account**. Equivalent checks-effects-interactions or verified callback sequencing are acceptable if no unsafe intermediate state escapes. All user bounds, authorization, deadlines, exact receipt, price and maturity are validated. Calculate net token transfers; commit all storage changes atomically. No arbitrary strategy callbacks during normal operations; use a strict action-level reentrancy guard on mutating entrypoints, including `sync`, fee collection and withdrawals. Native Flash has an explicit isolated callback phase, with controlled action entry between transfers (§15.1), not unrestricted reentrancy into an in-progress action. Renew uses internal primitives within one guarded action. Views must not be used as if intermediate locked state were final.

Implemented action surface (parameter names abbreviated; [Ethereum specification](ethereum.md) and generated ABI are authoritative for tuple types and returns):

```text
createMarket(tokenA, tokenB)
provide(market, lower, allocations, deadline)
swap(market, direction, amount, limits, deadline)
rent(market, direction, amount, limits, deadline)
repay(orderId, amount, maxYield, deadline)
renew(orderId, amount, limits, maxAdditionalQuote, maxAccruedYield, deadline)
exit(market, lower, shares, minImmediateX36, deadline)
withdraw(market, lower, owner, tickets, recipient, tokenMask, minimum)
setExitRecipient(market, lower, recipient)
collect(market, lower, tickets, active, principal, recipient, tokenMask, minimum)
sync(market, lower)
fund(token, to, amount)
flash(token, amount, recipient, callback, data)
multicall(bytes[] data)
collectFees(token)
```

A provider account is keyed by Market, aligned lower cell boundary and owner. A Range is an SDK presentation of those accounts, not an onchain `rangeId` or transferable receipt. `provide` allocates any nonempty consecutive array within the grid and transaction/numeric limits. `exit` burns shares in one cell; it funds immediate principal in the account and returns up to two pending FIFO ticket IDs (zero denotes no ticket for that direction). `withdraw` claims funded principal; `collect` selects funded Yield, optionally Active Yield and principal. A claim synchronizes its cell before processing its locally scoped tickets. Payout mask 1 selects token0, 2 token1, and 3 both; unselected minimums must be zero. Selecting Active Yield may reset the shared vesting clock for both token legs. Owner-authorized withdrawal may target a recipient; an explicitly designated cell recipient can withdraw only to itself. Collection is owner-initiated. Permissionless `sync` cannot redirect funds. Partial Repay preserves the old order ID; Renew always opens a new ID and settles the selected old principal. Expiry and completed repayment are exposed through the order's `live` flag. No individual `close` is required. Core events identify Markets, cell share changes, actual Swaps, Rent lifecycle, aggregate maturity, FIFO requests and funding, withdrawals, collection, fees and Flash. See the actual ABI for event topics and data.

## 15.1 Native Flash — physical custody

Native Flash accesses backed physical token balances across all Markets, including Available, Locked Quote, funded Exit, funded Yield and surplus. Working Asset outside custody is not accessible. No balance is reclassified into Available by Flash. No new shares, Yield, persistent debt, or change of maturity or vesting arises from Flash itself. Protocol fee remains 0.01%.

Use an isolated Flash-credit model. At entry require strict backing of the borrowed token, a positive amount no greater than actual physical custody and representable exact repayment. Establish a single active context identifying the authenticated initiator, token, amount, recipient, callback and fee. The payer is the authenticated initiating caller; the caller explicitly authorizes the callback and any distinct recipient. An arbitrary payer address must never confer authority to pull another account's tokens. For the Safe path, the Safe initiates Flash, receives the tokens and repays through its own approval to the core; the callback may be YieldFlash. The core exposes the actual initiator to its callback through authenticated context or callback arguments, not untrusted user data. Transfer exactly the amount, verify the borrowed-token deficit bound, and then invoke the callback. Controlled normal protocol actions (in particular Rent, Repay and Swap for Multiply) may execute during the callback as separately guarded actions; each must satisfy ordinary authorization, Available-depth, price, maturity, Exit and exact transfer rules. No nested Flash, fee collection, or reentry into a partially executed action. Any operation needing an actual payout must have enough physical balance for that transfer, irrespective of its accounting entitlement. No new physical shortfall on other tokens, and the borrowed token's shortfall may never exceed the original Flash principal in X36.

```text
L = aggregate exact user liabilities in X36
B = actual token balance * UNIT
outside Flash: B >= L for every token
inside Flash:  B + flashPrincipal*UNIT >= L for flashToken
               B >= L for every other token
```

Do not treat Flash credit as Available, collateral, fee surplus or extra provider ownership. Require explicit exact principal-plus-fee repayment, distinct from transfers for normal Provide/Repay/Rent/Swap. Implementation baseline: pull `amount+fee` from the initiator after callback completion and check exact received balance delta. Ordinary operations can change liabilities during the callback, so neither the initial balance alone nor final balance alone proves repayment. Clear the Flash context and verify strict backing of the borrowed token. Each callback operation is responsible for checking its own affected tokens. These local checks preserve backing under ordinary token behavior without an affected-token list or global enumeration. The exact Flash fee contributes to surplus independently of other action fees or forfeitures. All mutations revert if any check fails. No external transaction can observe a persistent deficit or depend on a future repayment.

The callback phase and guard transitions are mandatory security review targets. Verify cross-market operations, withdrawals during a callback, actual balance limits, fee collection lock, malicious reentry, token restrictions, underpayment, nested Flash and full rollback. Native Flash is the standard liquidity source for Multiply and Resolver; no external Flash provider or adapter is required by the v0.7 stack. Explicitly authorized external calls remain possible in generic strategies.

## 15.2 Unified approvals, fund and Multicall

Core is the protocol-facing spender. `fund(token,to,amount)` is a caller-authorized token transfer helper using the Core allowance, not a financial deposit, position, credit, or approval delegation. Sending tokens directly to Core without an accounted operation creates surplus, not ownership or repayment. Core Multicall uses OpenZeppelin self-dispatch and preserves the authenticated caller for each subcall, with ordered return data and atomic rollback. No arbitrary delegatecall target or forged caller identity. Core-to-Safe funding does not authorize the Safe to use the original wallet's allowance. Safe-owned funds and external venues have their own account-specific approvals. Native ERC-20 operations use wrapped native tokens as appropriate. Do not require product-specific approvals to Lens or YieldFlash.

## 15.3 YieldLens — authoritative read helpers

Lens is read-only and optional, with no custody or settlement dependency. Expose Market and materialized cells, caller-sized Range and book pages, provider and FIFO claims, O(1) order headers and caller-sized order leg pages, token-wide admission headroom, materialized Swap/Rent previews. Use exact integer types and the supported price domain. Book paging returns an inclusive continuation boundary; no hidden fixed page cap. A page may be empty or exhausted; use its continuation flag and keep reads at a common block when necessary.

Materialized liquidity and Market utilization can differ from fully synchronized state. Report due maturity and projected local availability without claiming an exact global effective order book. `meetsLimits` only answers caller-specified trade bounds. Separate admission status (`Unknown`, `Pass`, `Fail`) estimates token-wide numeric admission; due maturity can make it unknown. The core remains authoritative. Always simulate the intended actual core action at the caller's account before submission; no read helper guarantees execution, token behavior or gas fit. Settlement and recovery must be possible by direct Core calls without Lens or offchain indexer.

## 15.4 YieldFlash — Safe-authorized strategy execution

Only the two generic periphery contracts exist in v0.7: YieldLens and YieldFlash. YieldFlash executes the exact plan submitted by an enabled Safe through an authorized Safe transaction. Safe/SafeL2 v1.5.0 is the deployment baseline; verify actual official chain infrastructure before enabling flows. The account holds assets and positions, and owns its allowances. No dedicated Range, Multiply or Resolver financial contract. Direct wallet and direct Safe Core actions remain available independently of YieldFlash.

The plan binds `chainId`, Safe, Core and deadline, optional Flash token/amount, an ordered array of normal-call actions, final balance assertions, and optional per-Safe metadata. Reject zero action target, the Safe itself and YieldFlash itself. No delegatecall, no arbitrary payer or approval borrowing, no execution authority from metadata. No hardcoded action, assertion or metadata-size cap; actual transaction, memory, calldata and storage resources apply. Only authorized strategy composition, not Safe administration, is intended. Integrators must not grant indirect administrative capabilities as ordinary strategy permissions.

Each action specifies a signed/authorized return policy: `CallSuccess` (generic call success, arbitrary return data), `ERC20Bool` (exact canonical true), or `ERC20BoolOrEmpty` (canonical true or empty data only from a code-bearing target). Execute through Safe `execTransactionFromModuleReturnData`; false or malformed token returns revert under ERC-20 policy. SDK builders must explicitly select an ERC-20 policy for token approvals/transfers; generic success does not prove a token operation succeeded. Include relevant final balance assertions for critical transfers and strategy outcomes; these are caller supplied, not a universal proof of arbitrary target semantics. Assertions use account/token balance floor and optional minimum increase, with native currency represented by zero token address. Evaluate after Flash repayment and all actions; metadata writes and execution event occur only after success. Authenticate the active Safe, Core callback, Flash context and exact plan hash. Reject nested or forged plan execution. Any failure reverts the entire plan, including funding, metadata and Flash effects. Safe nonce, owner/module configuration and transaction authorization remain the Safe's responsibility.

## 15.5 Product compositions

Limit and Range use the same provider-cell ownership and direct core actions. A strategy may isolate a managed position in a Safe for account-level operations, but does not change economic rights. Rerange exits selected old cells, claims funded assets and provides into new cells only with actual usable funds; track any pending Exit independently. Multiply (Pump/Dump) is an authorized composition of funding, native Flash, Rent/Repay and external execution as needed; final exact Flash repayment and balance assertions are mandatory for the strategy. Resolver is optional discovery and execution infrastructure for profitable price differences with actual simulation and final balances. Neither is required for basic liquidity execution or settlement. No strategy-specific account policy becomes a core constraint. See [product.md](product.md).

---

# 16. Invariants and release acceptance

The economic and security gates remain open until reviewed and explicitly approved. Source implementation, a passing test case or a predicted deployment address is not proof of immutable-release readiness. Test the actual selected commit with its ABI, production build and chain configuration. Preserve numeric and custody proofs, authorization, one-cell settlement and independent healthy-token claims, and record worst-case gas, code size and chain-specific evidence.

## 16.1 Required regression cases — FIFO and vesting

All quantities below assume exact representable amounts and no additional conversion fee unless explicitly stated. Test raw-token rounding separately. Yield values are net of the ordinary Repay Yield fee.

| Scenario | Required result |
| --- | --- |
| Exit with 100 Available and 100 Working | 100 Available funded immediately; Working settlement funded by request + TERM, earlier on Repay when possible. |
| Two pending Exit requests with later Rents and repayments | Oldest principal interval funded first; later requests cannot dilute the older deadline; no global flag. |
| Exit at age 2 days, 700 funded net Yield | 200 eligible Yield, 500 forfeited; principal unchanged. |
| Exit at age 1 day, multiple funding/claim partitions totaling 700 net Yield | 100 vested, 600 forfeited, independently of claim timing; no double payment. |
| Exit fully vested; later settlement | All net allocated Yield eligible; no reset of frozen ticket age. |
| Provide into a previously fully vested account then Collect/Exit at same timestamp | Provide resets age; Collect cannot restore age or bypass the Exit guard. |
| Early Active Collect then same-timestamp Exit | Reverts under single-clock guard; Exit first or wait for later timestamp. No second timestamp. |
| Fully vested Active Collect then Exit | Collect preserves clock; ordinary Exit guard still applies. |
| Claim only funded Exit or unconditional credits | No Active reset and no payment from unvested owed ledger; frozen ticket age unchanged. |
| Full Exit and later Provide, prior ticket unclaimed | New generation and age; old funded claims remain independently payable. |
| Pending Exit settled solely by maturity | Locked Quote funds principal net of contractual conversion fee; zero new Yield. |
| Pending Exit receives old principal through partial/full Renew | Old principal and elapsed Yield fund FIFO first; new Rent must use remaining eligible Available or revert atomically. |
| Numerous expired Rents or unrelated unsynchronized cells | Claimant synchronizes only relevant cells; no Close backlog or owner iteration blocks claims. |
| High-share and wide-counter extremes, rounding and token mask | Exact backing, no double claim, minimum share invariant, safe arithmetic, healthy-token isolation. |

## 16.2 Required regression cases — Unified Execution and approvals

| Scenario | Required result |
| --- | --- |
| User approves Core and calls `fund(token, Safe, amount)` directly or through Multicall | Only caller tokens spent; Safe receives standard-token amount; no Market/share changes or fee. |
| Attacker, periphery or different Safe tries to use another user's Core allowance | Cannot debit that user; caller identity is not inherited across external calls. |
| Fund directly to Core | No minted shares, credit or accounted repayment; backing increases as uncredited surplus. |
| Later call in Multicall or Safe strategy fails | All prior changes in transaction, including metadata and Flash effects, revert. |
| Core Multicall action plus getter simulation | Same caller in each subcall, ordered ABI-encoded results, ordinary guards, atomic rollback. |
| Arbitrary delegatecall, unsupported selector, forged caller or repeated native value | Reject or prove no authorization/guard bypass. |
| Safe initiates native Flash and authenticates YieldFlash callback | Safe identity preserved; exact principal plus fee returned; strict final backing. |
| Third party invokes callback, forges Safe/plan/initiator or replays signed plan | Reject without spending Safe or user funds. |
| Malicious token/callback attempts reentry into fund, partially executed action, nested Flash or fee collection | Reject prohibited path; full rollback; no cross-token or persistent deficit. |
| Callback includes permitted Multicall or normal core operations | Only supported transitions; no caller spoof or liability bypass. |
| Final strategy balance shortfall after Flash repayment/fees | Entire strategy reverts. Test nonstandard decimals, native balance assertions and snapshot handling. |
| Metadata across authorized accounts | No cross-account overwrite; metadata never grants execution or spending authority. |
| Safe uses external AMM | Venue approval belongs to Safe; no user allowance to YieldFlash required. |

## 16.3 Required regression cases — topology and integration

| Scenario | Required result |
| --- | --- |
| v0.7 build and deployment manifest | YieldOrders, YieldLens and YieldFlash are the only core/product periphery contracts; no YieldRange, YieldMultiply or dedicated Resolver deployment; linked libraries and external Safe infrastructure may be separate. |
| Range Provide, Exit, Withdraw and Collect | Core-native operations and Lens reads; no product-specific user approval. |
| Multiply open and close | Safe/YieldFlash native Flash, Rent/Repay and external swaps as needed; exact repayment and backing, atomic failure. |
| Resolver | Authorized Safe/YieldFlash composition, direct Swap and final balance assertions after repayment; unprofitable or unauthorized execution reverts. |
| Lens reads and previews | Caller-sized read pages, core-derived state, clearly scoped materialized/projected results, separate admission; compare actual simulated actions. |
| SDK/deployment dependency audit | Only specified active v0.7 contracts and approvals; other deployment references remain isolated. |
| Positions on other deployments | Version-specific reads, Repay, settlement, Collect and withdrawal without mixing liabilities. |

## 16.4 Required regression cases — Safe v1.5.0 integration

| Scenario | Required result |
| --- | --- |
| New strategy account on Ethereum, Base or Robinhood Chain | Verify official pinned v1.5.0 deployment components and runtime code for chain; initialize owners, threshold and permissions atomically; unverified infrastructure disables flow. |
| Direct wallet-owned or Safe-owned Range | Same core economic rules; account authorization remains explicit. |
| Safe-owned position with YieldFlash disabled | Authorized Safe can directly settle and withdraw/collect; no module dependency. |
| Multiply and Resolver through actual v1.5.0 artifacts | Safe as initiator/recipient/payer; exact repayment, correct balances and rollback. |
| Forged Safe, mismatched chain/core, unauthorized/replayed plan or Module Guard rejection | Reject without spending funds or changing metadata. |
| ERC-20 false, malformed return, disallowed empty return; later failing action | Explicit return policy enforced and entire transaction rolled back; code-bearing requirement for empty return. |
| Correct bool, allowed empty, generic arbitrary return data | Only authorized policy semantics accepted; final relevant balance assertions. |
| Strategy tries to alter owners, threshold, modules, guards or administration | Do not grant administration through scoped strategy permissions; separately authorized owner administration. |
| Multiple versions/accounts coexist | Route by chain, account and protocol version, no forced upgrades or shared backing; isolate metadata and funds. |

Run against Safe and SafeL2 v1.5.0 artifacts, with fork or equivalent integration tests for supported deployment paths. Confirm target-chain configurations and any SDK/relayer requirements; no chain-specific deployment or bytecode verification is claimed here.

## 16.5 Required regression cases — fees, trading priority and FIFO claims

| Scenario | Required result |
| --- | --- |
| Swap vs Rent of identical gross principal at same eligible price | Swap deducts 0.1% Asset taker fee; Rent delivers full Asset and locks gross Quote; maker conversion rates apply only to actual conversions. |
| Swap 10,000 raw Asset and Quote | 10 Asset taker fee and 1 Quote Active fee; 9,990 Asset delivered; 9,999 Quote credited to Active. |
| Maturity with 20,000 raw Quote, equal Active/Exit allocation | 10,000 gross each; Active fee 1, Exit fee 10; net Active 9,999 and Exit 9,990; gross Quote extinguished. |
| Maturity all Exit, all Active or mixed | Domain-specific rates and floors after gross split; conserve both tokens and surplus; zero Yield at maturity. |
| Repay/Renew, partial or full | Principal repayment and Quote release have no conversion/taker fee; 1% actually funded gross Yield per action. New Renew order has no extra fee. |
| Flash 10,000 raw units | Exact principal plus 1 raw fee; ordinary backing. |
| Dust, split fills, sync partitions | Whole-unit fee floors and conservation; quantify partition sensitivity rather than claim invariant fee revenue. |
| Exact-output fee plateau, depth 999/1000/1001, both directions | Consume intermediate cell fully if moving to worse price; final minimum gross, exact output and maxQuote; Core/Lens parity. |
| Temporary far Provide/Exit around near-reference Rent | Use global directional totals, fixed integrated pricing; test savings, capital costs and maker economics. |
| Rent from chosen target +5 / −5 GRID | Direction 0 visits +5,+4,+3,+2,+1 descending; direction 1 −5,−4,−3,−2,−1 ascending; skip empty/zero-capacity cells; no fixed work/leg cap, no crossing target/REF. |
| REF, adjacent boundary, ±2 GRID, ±10 GRID, farther, wrong side, extreme ticks, target-only | REF and wrong side zero; 1 GRID 10%, 2 GRID 20%, 10 GRID+ 100% Active Working cap; checked signed arithmetic and authorized bounds. |
| Existing Working exceeds changed local capacity | Block additional Rent only; old settlement rights unchanged. |
| Long FIFO history, interior endpoints, repeated claims | Canonical prefix search, telescoping funding, correct vesting, no unrelated claimant dependence. |
| Recipient authorization/revocation with funded entitlement | Specific Unauthorized after revocation, owner retains withdrawal ability; no false pass due to empty balance/minimum. |

## 16.6 Required regression cases — audit remediation

| Area | Acceptance cases |
| --- | --- |
| Directional REF | Original wrong-direction dust PoCs and mirror; first/zero REF, mixed-price multi-fill, rollback, Multicall/Flash; measure residual thin/one-sided directional manipulation. |
| Unrestricted execution | More than old 8/4/16 caps, 64 one-unit cells, enough gas and authorized bounds; both directions, candidate skips, strict bound rejection, no replacement arbitrary cap. |
| Executable domain | Both extremes and next invalid aligned boundary, old structurally unexecutable inventory PoCs, conversion into opposite side via Swap and maturity, grid ID and defaults. |
| Repay | Many-leg order, repay one raw unit/one whole head/multiple/all via batches; touched-prefix-only cost, cursor and aggregate invariants; expiry and owner authorization. |
| Renew | Partial/full new ID, independent maturities, net refund/top-up, failed replacement rollback, FIFO, repeated generations and partial head. |
| Accounting | Randomized two-sided action sequences and time advances, independent model after each step; cap/near-cap amounts, wide limbs, mixed vesting, exact residual claims, reject unexpected reverts. |
| Lens | Admission Unknown/Pass/Fail separate from meetsLimits; shared-token Markets, same-state simulation, pagination and due flags. |

Benchmark at minimum 1/4/8/16/64 cells, larger realistic batches where chain resources allow, sparse/dense traversal, long historical order with one-leg Repay/Renew and long FIFO history. Include both directions, cold storage, due maturities on both sides, interior time-tree endpoints and Safe/Flash. Demonstrate worst-case single accepted leg/cell/ticket settlement under actual supported transaction envelopes. Verify EIP-170/EIP-3860 using production settings for every linked component; do not hide regressions by changing compiler settings. Capture actual test, gas and size results separately from requirements.

Run full protocol, ABI, SDK/product, Skills, data and deployment verification. Rerun audit PoCs, record changed behavior and economic residuals, resolve or explicitly sign off §14.1, verify target-chain runtime/creation evidence, fee recipient, links, immutables, CREATE3 occupancy and Safe infrastructure. Obtain independent review and explicit release approval before immutable production deployment. No test execution or deployment is claimed by this document.
