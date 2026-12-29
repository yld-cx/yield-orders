# yld.cx — Yield Orders Protocol

**Canonical Cross-Chain Economic & Accounting Specification**  
**Version:** 0.7  
**Targets:** Ethereum / EVM-compatible chains + Solana

> **Unified Liquidity: Asset moves. Quote locks.**

Yield Orders is an immutable, permissionless liquidity primitive that unifies trading and fixed-term token rentals within the same liquidity pool. A Liquidity Rental Market is a two-sided market for a token pair where providers can use the same liquidity for trading and renting to earn Yield.

**Price Grid — where. Time Grid — when. ProductSum — who. Distance — capacity. Utilization — Yield. Execution — how.**

**Design standard:** Simple Core. Powerful Lens. Smart SDK. YieldOrders owns financial state, bounded execution and invariant enforcement. YieldLens provides read-only discovery and previews. The SDK composes strategies and translates user intent into explicit execution limits. No mandatory event indexer, trusted quote service or provider enumeration. Benchmark common and worst-case paths.

The Ethereum implementation organizes immutable parameters and accounting into Constants, PriceGrid, TimeGrid, ProductSum, YieldMath and Uint512. YieldEngine is the single linked financial library. See [Ethereum implementation](ethereum.md), [product specification](product.md) and [Solana specification](solana.md).

---

# 1. Unified Liquidity

**Unified Liquidity. Unified Execution. Unified Approvals.**

`YieldOrders` is the canonical spender for protocol-facing ERC-20 approvals on each deployment and implements native Ranges. `YieldLens` is the read-only periphery; `YieldFlash` is the generic, authorized Safe execution periphery, not a financial primitive or a new custody pool. These are the only two v0.7 protocol periphery contracts. Multiply and Resolver are SDK-defined strategies composed from core operations and explicitly authorized external calls through Safe and YieldFlash (§15). New strategy accounts use Safe v1.5.0 as their deployment baseline; Range may be owned directly by a wallet or by a Safe without changing core accounting.

One Market per unordered token pair. Provide creates liquidity; Swap converts immediately; Rent transfers Asset against physically locked Quote. A renter can return Asset plus elapsed Yield before maturity to recover its remaining Quote. At maturity the conversion becomes final, and the locked Quote funds the provider-side settlement. Renew is an atomic settlement and new Rent, with netting where safe. Exit reserves the provider's entitlement and Withdraw claims funded tokens.

Quote is held in the contract, segregated in accounting for each live Rent. It cannot be supplied, swapped, rented, pledged, withdrawn or included in Available liquidity while locked. The only persistent outcomes are release to the renter on Repay or allocation to providers on maturity. Native Flash is the sole atomic exception: it may access physical custody, including Locked Quote, provided exact repayment and strict final backing are enforced (§15). It cannot turn Locked Quote into persistent Available liquidity.

No external oracle, LTV, health factor, price-triggered liquidation, recursive Rent, collateral share exchange, inherited maturity, ownership forest, descendant mask, or market-wide Exit flag. Provide is not a prerequisite for Rent. The user supplies Quote directly in the Rent transaction.

```text
Provide: wallet tokens -> Active liquidity
Swap:    Available Asset minus taker fee -> taker; net Quote -> opposite Active liquidity
Rent:    Available Asset -> renter; Quote -> Locked
Repay:   Asset + Yield -> protocol; Locked Quote -> renter
Mature:  Locked Quote -> Exit first, then Active opposite liquidity (domain conversion fees)
Renew:   atomic Repay + Rent, netting transfers where valid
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
DISTANCE_SCALE = 10 * PRICE_GRID; // shared capacity saturation and Yield discount scale, raw ticks
TIME_GRID = 1 days;
TERM = 7 * TIME_GRID;  // exactly 604800 seconds
MIN_YIELD_BPS = 1;     // marginal rate per TIME_GRID
MAX_YIELD_BPS = 100;
UNIT = 1e36;          // X36 principal and liability scale
INDEX_SCALE = UNIT;   // funded Yield gain-index scale
SHARE_UNIT = 1e18;    // initial shares per raw token unit; minimum nonzero provider-cell share balance
MAX_TOTAL_SHARES = 1e48; // per cell, shared across both directions
```

`token0 = min(tokenA, tokenB)`, `token1 = max(tokenA, tokenB)`, `marketId = keccak256(abi.encode(token0, token1))`. Market creation is permissionless. Require distinct, nonzero token addresses with deployed code, and reject duplicate unordered pairs. Creation does not query token metadata or establish compatibility. The core retains no token registry. Direction 0 delivers token0 (Asset), receives token1 (Quote); direction 1 delivers token1, receives token0. Prices share canonical `p(t)=1.0001^t`, raw token1 per raw token0. Human prices adjust for both token decimals; never use display rounding in core math.

Aligned grid boundaries are -887200 to +887200 inclusive (17744 cells). A cell is `[lower, upper]` with `upper=lower+PRICE_GRID`. Canonical bid is `p(lower)`, ask is `p(upper)`. Direction 0 executes at ask, direction 1 at reciprocal bid. Boundaries are gross contractual prices for takers, not the maker’s net conversion proceeds. A one-cell Range is a Limit. Both share the same reinvesting cell ownership; there is no one-shot Limit flag or separate regular/linked domain. A user who wants to stop reinvesting must request Exit. This cell convention is the implementation baseline and must be tested at extremes. Consecutive boundaries differ by approximately 1.005%. PRICE_GRID is also the unit of reference-price distance for rental pricing (§8). TIME_GRID is the unit of Yield accrual and the base for TERM and maturity indexing (§6, §11). Neither grid introduces a user-selectable term. The factor 10 is the shared immutable distance scale for the linear Rent capacity and hyperbolic Yield discount. There is no separate minimum Rent distance parameter.

Market stores a reference tick and explicit initialized bit. The first successful actual Swap initializes it; each subsequent actual Swap updates it to the last executed boundary. Provide, Rent, Repay, Renew, Exit, maturity and Flash do not move it. Zero is a valid tick. Reference price is used for discovery/UI, Rent side eligibility, capacity and rental discount, never for backing or liquidation. Explicit user absolute limits remain independently enforced. Rent (including replacement Renew legs) requires initialized REF; no bootstrap exception. Provide and Swap are available before initialization. Reference-price manipulation affects pricing, new Rent capacity and side eligibility; test dust Swap, same-transaction and cross-block manipulation. No TWAP or external oracle is introduced. Existing Rent repayment, maturity, Exit and withdrawal rights do not depend on REF.

---

# 3. Price Grid — shared cells and native Ranges

Each initialized cell is a shared two-sided pool. A Range is native ownership across selected contiguous cells; no separate Range strategy contract, no per-Range inventory graph. A user supplies token0, token1 or both with explicit allocation over cells. The SDK may choose a uniform raw funding split, putting the integer residual in the last eligible cell. Share counts can differ across cells because existing pools have different book balances. Do not promise constant share density after execution.

Swaps and matured Rents convert the Active part of the consumed direction into opposite-direction principal in the same cell, at contractual price. The opposite inventory becomes executable only when the conversion is materialized. Each cell has two fixed boundaries, so repeated trading does not create dynamic segments or exhaust a segment budget. A Range's width is bounded at admission; a price movement never consumes a permanent Range storage quota.

Implemented admission and batching bounds: `MAX_RANGE_CELLS = 16`, `MAX_FILLS = 8`, `MAX_RENT_LEGS = 4`, `MAX_CANDIDATES = 16` (Rent candidate inspection and Lens book page), and `MAX_CLAIM_TICKETS = 16` (per cell claim). These are the current immutable implementation constants, not a measured worst-case gas guarantee. A wider strategy can be composed of several orders. An existing order can always Exit one cell at a time; no admission bound may obstruct existing settlement. Benchmark 1, 4, 8, 16 cells, maximum touched time-tree nodes and worst-case index writes before selecting immutable limits.

Use a two-level bitmap for each direction, indexing materialized Available inventory that supports a positive raw fill. A best ask is the lowest executable ask; a best bid is the highest executable bid. Update bitmap after each balance change and sync. The summary can represent all 70 leaf words per direction. Signed floor division is required for negative compressed coordinates. Explicit price bounds are validated after each sync.

**Cursorless lazy discovery:** the book contains materialized liquidity; a matured but unsynchronized conversion is a funded economic entitlement, not yet executable opposite liquidity. `sync(cell)` makes that liquidity discoverable without any individual Close. The Market's direct Swap searches the current executable bitmap, synchronizes a selected cell and revalidates best available materialized price before consuming it. Do not advertise exact global best price including unsynchronized cells. An indexer or permissionless caller can synchronize relevant cells; an optional exact projected discovery index can be added only if bounded and proven. Unrelated unsynchronized cells do not block transactions or Exits. This is a deliberate simplicity trade-off, not an exact effective-book projection claim.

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

**Valuation policy:** use the principal-based mint equations above, with no additional premium or discount for Active Working principal, locked Quote valuation, or reference-price adjustment. A new maker acquires shared future settlement gains and risks at book principal value, not past funded Yield. This protects immediate book value within the stated band in the rational model; it does not guarantee non-dilution under every subsequent conversion or market price. Do not treat vesting as protection against principal conversion gains. Test strategic entry before conversion or repayment, repeated Provide/Exit, and cross-block value extraction. A material adverse finding is a release blocker, not permission to silently introduce a new valuation policy.

Burn `h` shares for Exit proportionally in both directions, subject to the minimum remaining provider-cell share balance above. Compute `a=floor(A*h/S)`, `w=floor(Wa*h/S)` in X36, with exact residual allocation on a full burn. For partial burns, retained rounding remains backed in Active. Transfer `a` to funded Exit immediately and `w` to pending Exit, then burn shares. Do not pay Active Working as cash. Apply the vested/unvested Yield attribution in §5 to the burned shares before burning; reject Exit at the same timestamp as the applicable provider timestamp (§5), including a reset from early Active Collect. Fully vested Collect does not reset that timestamp. For Range Exit, every accepted cell burn receives its own timestamp/deadline; UI should expose any cells not yet requested if batching.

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

**Mandatory FIFO Exit vesting rule:** freeze the provider's `elapsed` at Exit request on every new pending ticket, using the Active vesting clock and TERM. Apply the same Exit-time vested fraction to future Yield allocated to that ticket. An Exit before TERM forfeits the unvested fraction; it cannot become fully vested merely by waiting after leaving Active ownership. An Exit at or after TERM has a 100% eligible fraction. The frozen age is derived from the last applicable Provide/Collect reset, not the age of an individual Rent. Later Provide, Collect, Repay, Renew, synchronization, or withdrawal cannot change an existing ticket’s frozen age. Pending Exit continues earning its allocated Yield on Repay/Renew until funded; only the eligible fraction is payable to the provider. Fully funded Exit principal no longer earns new Yield. Principal remains unconditionally claimable once funded, regardless of the vesting factor.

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

Synchronize the selected cell and provider checkpoints; evaluate eligible Active Yield using the pre-reset timestamp. Collect pays whole raw units from eligible Active Yield and unconditional credits and, if requested, funded Exit claims after applying the ticket-level Yield rule in §5.2. For each token use an explicit deterministic debit order (unconditional credits first, then eligible Active Yield, then separately selected eligible funded Exit claims); retain all fractional residuals without double payment. A standalone Withdraw of an already accepted FIFO ticket does not reset unrelated Active vesting. Active principal is not collected as Yield. Optional reinvestment is a new Provide, not hidden reinvestment of Yield. Snapshot the pre-Collect age once per selected provider-cell account before computing entitlements and any timestamp change; apply the reset rule in §5.1 after debits across both tokens. A fully vested Active Collect must preserve age, so Collect then Exit in the same timestamp is permitted if the ordinary guard is satisfied. A claim selecting only unconditional credits or funded Exit claims does not select Active Yield and cannot pay from the unvested owed ledger. Provide always resets age; no call ordering or same-timestamp Collect can clear a newly funded account’s Exit restriction. Preserve separately crystallized vested credits across resets. No fee on Collect. The combined-claim debit and rounding paths must be differential-tested against the specified entitlement, debit, rounding and timestamp rules.

---

# 6. Time Grid — exact maturity without individual Close cursor

Each Rent records exact `start = block.timestamp`, `end = start + TERM`, with `TERM = 7 * TIME_GRID`. TIME_GRID is a one-day mathematical and indexing unit, not a rounding rule for contractual maturity. A daily index, if needed for reads, is `floor(end / TIME_GRID)`; this never replaces the exact second. All legs of one Rent share that maturity. No daily rounding, common Sunday checkpoint, inherited maturity or shortened Commit terms.

For each cell/direction, maintain a sparse time sum tree of raw `(asset, quote)` at exact absolute maturity seconds. Asset and Quote are the only two aggregate sums; no Yield reservation or third sum is maintained. Entries combine all compatible Rents at that timestamp. Rent adds, Repay subtracts, Renew removes the remaining old pair and adds a new pair. Maturity at `now >= end` is final; Repay/Renew require `now < end`. Never resurrect expired orders.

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

Order records can remain in storage after expiry without any economic effect. Views determine expiration from timestamp even before sync. Emit aggregate maturity events. The current implementation retains order records and exposes a separate `live` flag; there is no individual cleanup or Close entrypoint. Cleanup is not required for availability or withdrawal. Indexers must not infer a live Rent solely from existence of storage. No individual `close` is required.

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

Active book principal remains unchanged (`A+Wa`). Renter receives the full gross Asset `x`; principal owed on Repay is `x`. Rent has no execution fee. Validate all aggregate token deltas and backing before finalizing. Store order ID, owner, market, start/end, per-leg cell/direction, initial and remaining Asset/Quote, term Yield basis and cumulative accounting. No provider-to-renter mapping. All fills are atomic; the same new Quote cannot fund the same Rent. No upfront Yield or collateral supply shares. A Rent can consume compatible cells up to admitted leg bound; each leg stores its original contractual price.

Swap consumes only Available and settles immediately. Reduce source Available by gross Asset; transfer gross Asset less the per-fill taker fee to the taker; credit gross Quote less the Active conversion fee to opposite Available in the same cell; preserve shares. Both fees enter surplus in their own denominations. Price bounds, exact-input refund/unused input and exact-net-output semantics are explicit. A multi-cell exact-input Swap consumes no more than caller input, stops at max fills/price bounds and refunds or never pulls unused Quote; partial execution requires caller opt-in and minimum net output. Exact-net-output must deliver exactly the requested net output or revert; gross fill solving must account for whole-raw-unit taker fee floors. Only successful nonzero Swap updates reference price to the last executed boundary. Swap follows best executable asks ascending (direction 0) or bids descending (direction 1), not an artificial REF cutoff. It may trade at REF or either side of stale REF; the Rent capacity curve never blocks Swap.

## 7.1 Direct Rent execution — distance-based capacity and inward traversal

**Swap: best price first. Rent: far → near.** Both Limit and Range use the same shared cell ownership and liquidity accounting. All Available capital is Swap-eligible. Rent capacity is graduated by distance from REF. There is no independent minimum-distance condition, separate Limit/Range pool, price history or per-provider election. Capacity is a restriction on new rental principal, not a reservation or guarantee of future Swap depth.

Let `r` be the initialized canonical REF snapshot at the start of the Rent action, `g=PRICE_GRID`, `s=10*g=DISTANCE_SCALE`, `t` the actual canonical execution boundary and `target` the caller-selected aligned absolute far boundary. Define the signed maker-favorable distance `delta=t-r` for direction 0, `delta=r-t` for direction 1. Use widened signed arithmetic and valid aligned tick bounds. No unsigned subtraction until positive distance is established. The curve is symmetric in economic direction, not an absolute-value permission to Rent on the wrong side of REF.

| Direction                                   | Search interval   | Traversal from target | Example (GRID offsets from REF) |
| ------------------------------------------- | ----------------- | --------------------- | ------------------------------- |
| 0 — deliver token0, canonical ask `t=upper` | `r < t <= target` | descending ticks      | +5 → +4 → +3 → +2 → +1          |
| 1 — deliver token1, canonical bid `t=lower` | `target <= t < r` | ascending ticks       | −5 → −4 → −3 → −2 → −1          |

REF itself has zero capacity; the wrong side is ineligible. The first positive aligned boundary is one GRID away as a consequence of the Price Grid and capacity formula. Do not introduce a separate minimum-distance check. Absolute caller price limits intersect these intervals. A target-only interval is valid. Invalid targets, empty intervals or insufficient capacity revert unless explicitly authorized partial execution satisfies the minimum output. The SDK translates selected maximum distance, direction and decimals into absolute aligned limits. Execution never shifts absolute bounds as REF moves. Enforce max gross Quote, max full-term Yield and deadline. At one GRID, contractual Quote is approximately 1.005% above the reference conversion rate in the maker-favorable direction, ignoring rounding and taker fees. This is not a guarantee of external price or actual executable depth at REF.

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

| Distance (GRID) | Maximum Active Working fraction |      Yield multiplier |
| --------------: | ------------------------------: | --------------------: |
|               0 |                              0% | 100% (not executable) |
|               1 |                             10% |                90.91% |
|               2 |                             20% |                83.33% |
|               5 |                             50% |                66.67% |
|               8 |                             80% |                55.56% |
|              10 |                            100% |                   50% |
|              20 |                            100% |                33.33% |

Example: at distance 2 GRID, `A=900`, `Wa=100`, `L=1000` raw-equivalent units. The limit is 200, so additional capacity is 100, not 180 or 200. After that Rent, `A=800`, `Wa=200`, `L=1000`; another Rent has zero capacity at unchanged REF. At distance 10 GRID the entire remaining Available balance is rentable. Rent shifts A into Wa, preserving L; repeated or split Rents cannot bypass the cap at unchanged state. Provide, Swap, Exit, Repay, sync and REF movement change capacity naturally through existing state. A subsequent Swap can consume the remaining Available and REF can move toward old Working, leaving Wa above the newly computed limit; this is valid and simply blocks additional Rent until headroom returns. Never recall, reprice, liquidate or shorten an existing Rent. Exit may remove Working from Active into pending E; its principal rights and exact deadline are unaffected. Capacity is not a global invariant `Wa<=C*L` after arbitrary actions, nor is it a cap on total W including Exit.

**Bounded discovery:** use the Available bitmap in reverse order. A set bit represents materialized Available, not necessarily positive Rent capacity; do not clear a Swap bit for a zero-capacity Rent candidate. Select candidates from target inward, synchronize and revalidate capacity and ordered materialized depth before pricing. Skip empty or zero-whole-unit-capacity cells; every inspected candidate including skipped/synchronized cells counts against a fixed benchmarked work bound distinct from successful leg count. No unbounded scan, capacity bitmap, SDK-selected tick path, outward fallback or unrelated maturity processing. If the required ordered path cannot be established within the budget, revert rather than silently violate priority; explicit partial mode may stop at the bound only after a valid ordered prefix and minimum output. Fix post-sync Market totals before pricing and apply integrated utilization intervals sequentially in actual far-first order. Recompute/check capacity at consumption against authoritative state. Core fills full requested Asset or reverts unless explicit partial mode is authorized. Lens exposes both Available and additional Rent capacity, the current REF and scope of synchronization; preview cannot guarantee execution. Candidate work limit and successful leg bound must be measured and chosen so existing settlement rights remain executable.

Renew settles the old Rent under its original rights first, then uses ordinary new Rent rules: initialized current REF, same inward traversal, post-settlement local capacity and global pricing. Full remaining principal must fit replacement capacity or the entire Renew reverts. No grandfathering of old legs, in-place maturity extension or priority over Exit. Existing Repay, maturity, Exit, Withdraw and Collect remain independent of current capacity. Only actual Swap moves REF; a preceding Swap in the same Multicall or Flash callback can change subsequent Rent capacity. Snapshot once per Rent action; no intermediate callback or hidden REF change. Test dust/reference manipulation, temporary Provide/Exit capacity expansion, and stale materialized book. No TWAP, history or new anti-manipulation state is approved.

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

**Utilization scope:** use unweighted global utilization per Market direction, not local or distance-weighted utilization. The core maintains aggregate Available and Active Working counters; calculate utilization on demand from them in O(1). Do not store a separate utilization percentage or introduce a weighted price index. Capital at any distance in the same direction contributes equally to these aggregates, including Available liquidity with zero Rent capacity; only new Rent execution is constrained by the local capacity in §7.1. Global utilization controls price, not the local capacity ceiling. No utilization reclassification when REF changes. The distance discount applies to each executed Rent leg, not the weight of supplied capital. Extra distant Available principal can reduce the variable rate near the reference; this is an accepted pricing trade-off, not a backing failure. The minimum marginal rate remains 1 bps per TIME_GRID. Real capital is required to increase Available; same-timestamp Exit protection blocks the direct atomic Provide–Rent–Exit pattern, but does not prevent temporary cross-block capital or all composed manipulations. Test strategic provision/withdrawal, stale book state, cheap fixed-term Rent and profitability including capital costs, gas, and maker losses. Do not add a weighting mechanism without evidence and a separate design decision.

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

The Quote split above is gross; charge each domain’s conversion fee from its actual gross allocation, using the whole-raw-unit floor in §14. Subtract the fee from that domain before funding its principal; never split net Quote at a blended rate. The split residual stays in Active; if `e=x`, all gross Quote is Exit. No fee on returned principal or released renter Quote. Fund Exit principal and associated Yield using §10; Active returned Asset becomes Available in source direction, net Active Quote becomes Available in opposite direction, and Active Yield updates ProductSum. On maturity decrement raw Q by the exact gross tree delta, not the net allocation; credit the fee to protocol surplus. On Repay decrement Q by the exact released Quote and return it to the renter. Expired Rent cannot reclaim Quote. At every transition `E <= W` and share/custody equations must hold. Settlement at one cell never depends on any other cell's Rent.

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

After sync at an accepted Exit request, the old outstanding principal `W_old` includes all existing Exit principal and the new interval's pending portion. The amount still required to fund the prefix ending at this request is at most `W_old`, because `E<=W`. All old Rents expire by `requestTime+TERM`, or extinguish earlier through Repay or atomic Renew. Every extinguishment funds the oldest pending Exit principal first. A new Rent does not reduce funded principal, and a later Exit appends after the old prefix. Therefore by the deadline, old principal alone suffices to fund that prefix, regardless of new Rents, later Exits, price movements or voluntary repayment. If a Rent renews, it must actually extinguish its old principal through the same settlement and fund Exit first (§12). It cannot simply move its maturity when Exit is pending.

With locked Quote, all maturity outcomes are already physically backed. A claimant can trigger bounded sync on its cell at or after the deadline and then withdraw funded tokens; no automatic transfer or guaranteed transaction inclusion is implied. This proof assumes correct integer backing, admission capacity, and permissionless gas-bounded execution. Vesting is independent: it must never delay principal or already funded unconditional Exit claims. Native Flash cannot leave any deficit after its transaction. The guarantee does not claim that a wide Range's entire withdrawal must fit in one transaction. Each accepted cell request has its own immutable deadline, and all are independently claimable.

New Rent continues against Available. No global or local blanket Exit flag, no dependency graph, no protection mask. Dust Exit creates only its own pending amount; it cannot switch off other users' rental capacity. It can affect a particular renewal if that principal must fund it and insufficient Active liquidity remains, but cannot globally disable Renew. Spam/storage grief and minimum raw amount rules still need testing.

## 10.2 Indexer-free FIFO lookup — one canonical binary search

Keep the append-only cumulative funding ledger (§10) as the sole authoritative history. Expose bounded read access to record count and records by cell/direction and ordinal index through core getters and YieldLens. No extra search index, duplicate ledger or offchain event reconstruction is required.

Core synchronizes the relevant cell first, derives the actual ticket coordinates `a` and `min(b, exitFunded)` from storage, and computes each nonzero funded prefix by lower-bound binary search for the first endpoint `r >= z`. For the selected record, the predecessor endpoint `l` (zero for first record) and current endpoint `r` satisfy `l < z <= r`. Read cumulative endpoints from authoritative storage; require `r>l`. Compute the prefix using the canonical interpolation formula (§10). For zero or unfunded coordinates skip unnecessary lookup. A fully funded prefix at the ledger end can read the last cumulative record directly. Debit already claimed amounts, update processed Exit Yield, and transfer whole raw units under ordinary custody and authorization rules.

Use an overflow-safe midpoint and a fixed bit-width-derived iteration bound (at most 256 iterations per endpoint for uint256 record ordinals; approximately 20 for one million records). Benchmark worst-case reachable history and combined sync/Withdraw. Record ordinals remain stable once appended. Neither SDK nor Lens supplies record indexes to mutating core operations. Lens may call or reproduce the same read-only search for previews via `eth_call`, without transaction gas; previews must distinguish materialized and projected state. No mandatory external callback or Lens invocation from core.

Keep one lookup path in the v0.7 baseline. No optional lookup hints, second validation path or trusted service. A later optimization requires measured gas/bytecode evidence, explicit review, equivalent entitlement and independent direct claims; it is not part of this implementation target.

---

# 11. Repay and Yield rounding

Before maturity, owner-authorized Repay returns Asset principal plus accrued Yield. Support partial or full Repay. For each leg remaining gross principal `A`, locked Quote `Q` and repaid amount `x<=A`:

```text
releasedQuote = floor(Q*x/A)   // full Repay releases exact residual Q
A -= x
Q -= releasedQuote
TimeGrid.subtract(end, x, releasedQuote)
```

Partitioning can change intermediate raw-unit refunds but full recovery is exact. Allocate repayment in stored leg order; full repayment clears all residuals.

For a term with initial principal `A0`, fixed full-term Yield `F0` calculated over `(end-start)/TIME_GRID`, and start/end, accumulate billable exposure `B += x * max(1,now-start)` for each repaid principal amount. Billable elapsed is capped by term duration; before maturity only. TIME_GRID is the rate unit, not a minimum billing interval: elapsed Yield is prorated in exact seconds by `elapsed/(end-start)` (equivalently `(elapsed/TIME_GRID)/(TERM/TIME_GRID)`). Do not round elapsed time to days or separately round daily Yield. Cumulative gross Yield `Gnew=ceil(F0*B/(A0*(end-start)))`; charge `Gnew-Gcharged`, then set Gcharged=Gnew. Use one exact numerator/ceiling at the defined scope (per leg). Partial repayments at equal elapsed time have the same total accrued Yield regardless of splitting; subsequent payments may legitimately have zero incremental raw Yield due to earlier ceiling. Full Repay settles all remaining elapsed exposure. No refund of previously funded Yield, no upfront premium.

Charge a 1% Repay fee, floored to whole raw units on each Repay action: `yieldFee=floor(grossYield/100)`. Sum the funded gross Yield of the action in the same Asset denomination, allocate fee deterministically across legs (e.g. cumulative proportional prefixes), and never charge more than each leg's funded Yield. Net Asset Yield allocated under §9. Actual transfer checks and caller maxYield protect execution. Only collected funds create gain credits. Maturity extinguishes remaining principal with no unpaid Yield liability. Renew settles the old term under this same fee rule and resets the new term exposure and charged Yield. No additional renewal fee or lifetime fee counter. Verify cumulative gross Yield split-payment behavior and the per-action fee-floor partition sensitivity. Do not confuse cumulative gross billing with cumulative fee charging.

---

# 12. Renew — atomic Repay + Rent helper

Renew is a composition of existing operations, not a new economic primitive or a right to continued rental. It is optional and owner-authorized, before expiry; new start `now`, new end `now+TERM` must strictly extend old end (`now>oldStart`). No automatic Renew, grace period, special reservation, maturity-only extension or priority over Exit.

The initial helper renews the entire remaining gross principal in the same Market and direction. It executes ordinary Rent selection subject to caller price limits, available depth and new Yield/Quote bounds; the old cell or price can be selected explicitly but is not reserved or guaranteed. Preserve position identity and owner while replacing old legs and term basis. A separate Repay and Rent remain available for other strategies or amounts.

```text
Synchronize old Rent cells
Calculate and settle full remaining Repay + elapsed Yield
    -> extinguish old Working and remove old Time Grid entries
    -> fund FIFO Exit first, return Active residual to Available
    -> release old Locked Quote
Synchronize/revalidate replacement cells and quote a fresh Rent
    -> consume only eligible post-Repay Available
    -> lock full new Quote; insert fresh exact maturities
Net Asset and Quote transfers; validate all bounds and backing
Commit atomically, or revert every change
```

Require sufficient post-settlement additional Rent capacity for the full renewed principal, not merely Available depth. Price and integrated Yield are calculated using normal post-settlement Rent rules, including current reference tick, local capacity and materialized Market utilization. Pay accrued Asset Yield, including the ordinary 1% Yield fee; Rent itself is free. No new gross Asset transfer is necessary when old and new principal match. If new required Quote exceeds the released Quote, collect the difference; if lower, refund the difference. Netting must not create temporary spendable liquidity from still-locked Quote or conceal a deficit. Use separate bounds for old accrued Yield, new full-term Yield and new Quote/top-up; enforce caller deadline and ordinary price limits.

If a pending Exit consumes returned principal or the replacement cells lack sufficient additional Rent capacity, Renew fails. Every state change rolls back, so the existing Rent keeps its original rights and maturity. Renew can succeed if replacement liquidity exists without displacing Exit. It cannot move the old maturity in place. No extra fee, accounting pool, or special liquidity flag.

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

The EVM admission expression is `liabilityX36[token] + 2*workingX36[token] <= MAX_ACCOUNTING_AMOUNT*UNIT`; existing settlement does not require new admission. Use the fixed accounting constants in §2, the share and gain-index envelope in §4.1 and §5, directed Q240 price arithmetic, Q128 utilization and the `MAX_ACCOUNTING_AMOUNT=1e30` raw token admission envelope with checked aggregation. Establish explicit bounds for market sums, cumulative liabilities, time tree, exit lifetime counters, products and surplus arithmetic before deployment; use 512-bit or wider checked mulDiv as necessary, not unchecked intermediate multiplication. Solidity must reject unsupported extreme amounts before admission, establish arithmetic headroom for every previously accepted position to settle, and never rely on overflow to reject required Repay or Withdraw. Apply the static minimum-share and gain-index lifetime envelope in §5 without per-Rent Yield index reservations; other liability, principal and FIFO counter bounds remain mandatory. PriceGrid/YieldMath and integer fee rules must be verified against exact rational values including minimum/maximum tick and differing decimals. No untested precision claim.

---

# 14. Fees and economic policy

**Fee policy.** Incentivize ongoing Active liquidity while charging for Swap access, conversions, funded Yield and Flash. No upfront Rent fee, no additional Renew fee, no maturity Yield payment, no withdrawal fee or liquidation.

| Operation                                    |           Fee | Basis / payer                                                |
| -------------------------------------------- | ------------: | ------------------------------------------------------------ |
| Swap taker                                   | 0.1% (10 bps) | Gross Asset output, deducted from taker receipt              |
| Active conversion (Swap or maturity)         |  0.01% (1 bp) | Gross allocated Quote, deducted from Active maker proceeds   |
| Exit conversion at maturity                  | 0.1% (10 bps) | Gross allocated Quote, deducted from Exit maker proceeds     |
| Yield (Repay/Renew)                          |  1% (100 bps) | Actually funded gross Asset Yield, deducted from maker Yield |
| Flash                                        |  0.01% (1 bp) | Raw token accessed, paid in addition to principal            |
| Rent                                         |             0 | Full Asset delivered                                         |
| Provide, Exit, Withdraw, Collect, sync, fund |             0 | No protocol fee                                              |
| Renew                                        |  0 additional | Ordinary funded Yield fee only                               |

Whole-raw-unit floors, no minimum fee. For each Swap fill: `takerFeeRaw=floor(grossAssetRaw/1000)`; `activeFeeRaw=floor(grossQuoteRaw/10000)`. Deliver net Asset, credit net Quote, and put the fees in surplus in their respective tokens. On each cell/direction aggregate maturity, first split gross Quote in X36 by Exit-first principal allocation (§9). For each allocated gross domain amount `qX36`, compute `feeRaw=floor(qX36/(UNIT*divisor))`, divisor 10000 for Active and 1000 for Exit. Deduct `feeRaw*UNIT` from the corresponding allocation; all raw Locked Quote is extinguished. No per-owner or per-ticket conversion fee; no second charge at claim. Yield fee is `floor(grossYieldRaw/100)` per Repay/Renew action (§11); Flash fee is `floor(amountRaw/10000)`. Fee rounding may depend on partitioning; benchmark and test. Repay and Renew do not trigger conversion fees on returned principal or unlocked Quote. Independent actual Swap/maturity conversions retain ordinary fees.

At one GRID of 100 raw ticks, the gross same-cell round-trip price factor is `1.0001^100`; the Active maker net factor after two 0.01% conversion fees is `1.0001^100 * (1-0.0001)^2`, approximately +0.9848% in the starting token for a completed full-size cycle, ignoring raw rounding and other costs. This is contractual spread, not guaranteed realized strategy profit. Swap taker fees are borne by takers, not those maker proceeds. Renters can still choose favorable settlement; a maturity conversion fee is protocol revenue, not maker compensation. The linear capacity curve and inward priority limit new rental exposure near REF, not all future grid interruptions or economic losses.

All protocol fees, forfeited unvested Yield and eligible donations form surplus, not new LP fee distribution or separate user claims. Permissionless fee collection transfers only to immutable `FEE_TO`, using `floor(surplusX36/UNIT)` after strict backing checks; no mutable treasury, fee rate governance, or collection during Flash. No administrative rescue of user liabilities. Active conversion principal reinvests net proceeds. Gas remains separate from protocol fees.

## 14.1 Economic validation — release gate (open)

Maker-selected Limit prices and grid Ranges are the intended products. Rent can use waiting liquidity and generate Yield on Repay/Renew, while maturity converts at the original agreed boundary. The linear capacity curve prioritizes nearby grid liquidity while allowing full Rent capacity at or beyond 10 GRID; far-first traversal prefers waiting capital within user bounds. Neither guarantees demand, nor preserves all future grid trades. No upfront premium is approved.

The structural optionality remains: for one unit of Asset at contractual Quote `K`, a rational renter able to source Asset repays at the last opportunity if `(1+y_t)*S_t < K`, where `S_t` is market price and `y_t` elapsed gross Yield fraction. Fully vested maker receives `(1+0.99*y_t)*S_t` on Repay or `(1-f_m)*K` at maturity, ignoring rounding, where `f_m=0.0001` Active or `0.001` Exit. Early Repay is possible. Locked Quote is recoverable on Repay and is not guaranteed maker compensation. Compared to an otherwise identical completed immediate conversion at K, Rent may delay conversion or leave the maker with Asset instead. Comparing to an immediate Swap at a distant K is conditional, not evidence that such a Swap would have filled at the starting spot.

**Execution incentives and reference risk.** At the same contractual execution boundary, a fee-free Rent delivers the full gross Asset whereas Swap deducts its taker fee. A renter may choose maturity instead of Repay, delaying maker conversion and potentially reducing protocol revenue relative to Swap. When comparable Swap depth exists at REF, a Rent at positive maker-favorable distance requires more gross Quote per gross Asset (approximately 1.005% at one GRID); this is not a guarantee of higher cost relative to the actual executable Swap book. Test thin, wide and stale books, exhaustion of nearer Swap depth, same-boundary substitution, and intentional maturity. In an ordinary two-sided cell, a Swap delivering token1 at the bid sets REF to the lower boundary; the best executable ask can then be the upper boundary of that same cell, one GRID away. A subsequent Rent delivering token0 can consume up to `min(A, max(0, floor((A+Wa)/10)-Wa))` in X36 before raw-unit flooring, even though the same ask is the best Swap price. The symmetric case follows a Swap at the ask. No manipulation or stale REF is required. Compare actual net Asset output, locked Quote, conversion delays, blocked fills and fee revenue, including a renter intentionally holding to maturity. Rent remains fee-free under this specification.

The capacity curve is a liquidity allocation rule, not a manipulation-resistant price guarantee. Its economic effectiveness depends on the executable book around REF. A small Swap can move REF substantially across a wide or thin book, including within a transaction, and can change Rent eligibility, capacity and Yield. Test both directions, including deliberate REF movement followed by Rent or Renew. Locked Quote backing and existing settlement rights do not depend on REF.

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
renew(orderId, limits, maxAdditionalQuote, maxAccruedYield, deadline)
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

A provider account is keyed by Market, aligned lower cell boundary and owner. A Range is an SDK presentation of those accounts, not an onchain `rangeId` or transferable receipt. `provide` allocates up to 16 consecutive cells. `exit` burns shares in one cell; it funds immediate principal in the account and returns up to two pending FIFO ticket IDs (zero denotes no ticket for that direction). `withdraw` claims funded principal; `collect` selects funded Yield, optionally Active Yield and principal. A claim synchronizes its cell before processing its locally scoped tickets. Payout mask 1 selects token0, 2 token1, and 3 both; unselected minimums must be zero. Selecting Active Yield may reset the shared vesting clock for both token legs. Owner-authorized withdrawal may target a recipient; an explicitly designated cell recipient can withdraw only to itself. Collection is owner-initiated. Permissionless `sync` cannot redirect funds. Partial Repay and successful Renew preserve the order ID; expiry and completed repayment are exposed through the order's `live` flag. No individual `close` is required. Core events identify Markets, cell share changes, actual Swaps, Rent lifecycle, aggregate maturity, FIFO requests and funding, withdrawals, collection, fees and Flash. See the actual ABI for event topics and data.

## 15.1 Native Flash — physical custody

Native Flash accesses backed physical token balances across all Markets, including Available, Locked Quote, funded Exit, funded Yield and surplus. Working Asset outside custody is not accessible. No balance is reclassified into Available by Flash. No new shares, Yield, persistent debt, or change of maturity or vesting arises from Flash itself. Protocol fee remains 0.01%.

Use an isolated Flash-credit model. At entry require strict backing of the borrowed token, a positive amount no greater than actual physical custody and representable exact repayment. Establish a single active context identifying the authenticated initiator, token, amount, recipient, callback, payer and fee. The payer is the authenticated initiating caller by default; the caller must explicitly authorize the callback and any distinct recipient. An arbitrary payer address must never confer authority to pull another account’s tokens. For the Safe path, the Safe initiates Flash, receives the tokens and repays through its own approval to the core; the callback may be YieldFlash. The core exposes the actual initiator to its callback through authenticated context or callback arguments, not untrusted user data. Transfer exactly the amount, verify the borrowed-token deficit bound, and then invoke the callback. Controlled normal protocol actions (in particular Rent, Repay and Swap for Multiply) may execute during the callback as separately guarded actions; each must satisfy ordinary authorization, Available-depth, price, maturity, Exit and exact transfer rules. No nested Flash, fee collection, or reentry into a partially executed action. Any operation needing an actual payout must have enough physical balance for that transfer, irrespective of its accounting entitlement. No new physical shortfall on other tokens, and the borrowed token's shortfall may never exceed the original Flash principal in X36.

```text
L = aggregate exact user liabilities in X36
B = actual token balance * UNIT
outside Flash: B >= L for every token
inside Flash:  B + flashPrincipal*UNIT >= L for flashToken
               B >= L for every other token
```

Do not treat Flash credit as Available, collateral, fee surplus or extra provider ownership. Require explicit exact principal-plus-fee repayment, distinct from transfers for normal Provide/Repay/Rent/Swap. Implementation baseline: pull `amount+fee` from the designated payer after callback completion and check exact received balance delta; an equivalent verified callback mechanism is acceptable if it cannot misclassify another action's transfer as Flash repayment. Ordinary operations can change liabilities during the callback, so neither the initial balance alone nor final balance alone proves repayment. Clear the Flash context and verify strict backing of the borrowed token. Each callback operation is responsible for checking its own affected tokens. These local checks preserve backing under ordinary token behavior without an affected-token list or global enumeration. The exact Flash fee contributes to surplus independently of other action fees or forfeitures. All mutations revert if any check fails. No external transaction can observe a persistent deficit or depend on a future repayment.

The callback phase and guard transitions are mandatory security review targets. Verify cross-market operations, withdrawals during a callback, actual balance limits, fee collection lock, malicious reentry, token restrictions, underpayment, nested Flash and full rollback. Native Flash is the standard liquidity source for Multiply and Resolver; no external Flash provider or adapter is required by the v0.7 stack. Explicitly authorized external calls remain possible in generic strategies.

## 15.2 Unified Execution and Unified Approvals — YieldOrders

The core exposes three general execution primitives: `fund`, `flash` (§15.1) and OpenZeppelin `multicall(bytes[])`. None creates a new ownership domain, credit entitlement, Market, pricing rule or fee policy. Product-specific logic belongs outside the core.

**Fund.** Transfer the authenticated caller’s ERC-20 capital to an explicit recipient using the caller’s existing allowance to YieldOrders. Illustrative Solidity (the actual entrypoint uses the reviewed action guard and SafeERC20 integration):

```solidity
function fund(address token, address to, uint256 amount) external {
    IERC20(token).safeTransferFrom(msg.sender, to, amount);
}
```

- Source is always the actual caller of the core operation (including a correctly dispatched multicall subcall). No arbitrary `from`, `payer`, forwarded identity or `tx.origin` fallback. A third party cannot spend a user’s allowance by supplying that user’s address.
- `fund` has no Market accounting, fee, additional persistent storage, share mint, protocol credit or ownership change. It is not a deposit or an implicit Provide/Repay. Sending tokens directly to the core does not establish a claim; such a transfer is an uncredited donation/surplus subject to §13–14 (never a substitute for an accounted repayment).
- Use safe ERC-20 transfers; token failure reverts. Core accounting operations continue to require exact transfer deltas and supported token behavior; a successful `fund` transfer alone does not establish token compatibility or guarantee net receipt for nonstandard external tokens. The existing reentrancy/action guards apply, including during Flash callbacks. Do not expose an unguarded token-call path.

**Multicall.** Use OpenZeppelin Multicall and `multicall(bytes[] data)` interface, with ordered `bytes[]` results, atomic revert propagation and caller-preserving self-delegatecall semantics. Each exposed entrypoint retains its own ordinary validation and authorization. Support initialization, batched provider actions and action-plus-getter simulation workflows. No new custom dispatcher, separate batch executor or arbitrary delegatecall target is required. Adapt the inherited implementation only if necessary to satisfy the v0.7 action/Flash guard invariants; any such deviation requires explicit security review. No caller override, signature bypass, unguarded selector or external-call identity inheritance. A self-`call` that changes `msg.sender` to the core is not an acceptable substitute. Keep the ERC-20-only Multicall path nonpayable; if native value is ever supported, prevent reuse of the same value across subcalls.

A batch is not an authorization or backing exception. Each subcall must honor the normal action-level guards, settlement, fee, ownership and price bounds. A batch can include `fund` and a permitted Flash operation. During an authenticated Flash callback, separately guarded actions or an explicitly supported callback batch may run; no nested Flash, no fee collection, no reentry into a half-completed action, no impersonation of the outer caller. Do not use a blanket multicall lock that prevents intended safe callback composition; define and test the allowed call/guard state transitions. Do not add nested batch functionality. Review the inherited behavior (including any self-nested multicall) against action and Flash guards; no nested batch may bypass them.

**Approval boundary.** Users approve YieldOrders once per ERC-20 token and deployment (subject to allowance amount, expiry or revocation). They can fund their Safe or other chosen recipient using those approvals without approving each product periphery. This is not a universal allowance across wallets, chains or tokens. A Safe has its own token balances and its own approvals to the core; external AMMs or other protocols can require distinct approvals from the Safe. Neither a periphery address nor an arbitrary caller inherits the user’s existing core allowance. The caller-preservation guarantee ends at an external call: a call from a Safe to the core acts as that Safe, not as the user who funded it.

## 15.3 YieldFlash — generic Safe periphery

YieldFlash is a generic, authorized execution helper for Safe-based consumers such as Multiply, Resolver and optional Safe-owned Range strategies. The default new account implementation is Safe Smart Account v1.5.0 (§15.3.1). It uses Native Flash from YieldOrders, not a required external flash-liquidity dependency. Keep the helper strategy-agnostic: no hardcoded market, AMM route, leverage, arbitrage, product metadata schema or financial accounting. No direct user token allowances to YieldFlash are required or consumed.

- **Authorized Safe execution:** an explicitly authorized Safe can execute a bounded ordered strategy plan, including core calls and external swaps. If implemented as a Safe module, enable it explicitly and require authenticated Safe authorization of each plan (or an explicitly scoped permission with equivalent protection). The implemented `execute(Plan)` requires the actual calling Safe and an enabled module; there is no separate signed-plan or session-permission entrypoint. Module enablement alone must not permit arbitrary third-party execution. A valid plan binds the Safe, chain, core, actions, targets, calldata, recipient and any applicable amounts/deadline; signed or delegated plans need replay protection. The Safe executes calls in its own identity. Do not allow arbitrary delegatecalls in Safe context as the baseline.
- **Native Flash:** a Safe-authorized plan may initiate core Flash with the Safe as initiator/recipient/payer and YieldFlash as callback. The callback validates the canonical core caller, active Flash context and authenticated Safe initiator; user-supplied data naming a Safe is not authorization. The callback can execute only the authorized plan via that Safe, and must preserve repayment and backing invariants. A Safe’s token allowance to the core is distinct from any user allowance.
- **Optional metadata:** consumer-defined opaque data, scoped to the authorized Safe/consumer or position namespace; consumers decide what to store and how to interpret it. Only authorized execution may write/delete its namespace. Metadata is never proof of authority, a token allowance, a repayment or a core financial entitlement. No mandatory metadata schema or core storage is introduced.
- **Generic balance assertions:** support a reusable assertion over an explicitly specified account and token (including native currency if supported), such as `balanceAfter >= minBalance` or `balanceAfter - balanceBefore >= minDelta` using checked comparisons. The baseline must be captured in the same authenticated plan before the relevant operations, not accepted as an unverified caller-provided historical balance. For profitability checks, measure after all relevant costs and Flash repayment; a callback-only check must reserve outstanding principal and fee or be followed by a post-Flash check in the outer atomic Safe batch. Gas-inclusive profit requires an explicit gas cost bound or accounting method; a token balance check alone does not prove net profit after transaction gas. Any failed assertion reverts the entire strategy. No protocol-specific oracle or profitability guarantee.

Implemented Safe execution flow (see `YieldFlash.execute(Plan)` and the Ethereum specification for exact ABI):

```text
User -> YieldOrders.fund(token, Safe, capital)  // caller's own approval
Safe -> YieldFlash.execute(Plan), through authorized Safe transaction:
  YieldFlash snapshots required balance(s)
  YieldFlash -> Safe module CALL -> YieldOrders.flash(..., YieldFlash, Plan)
    YieldOrders -> Safe: flash principal
    YieldOrders -> YieldFlash: authenticated callback
    YieldFlash -> Safe module CALL: execute authorized core / external calls
    YieldOrders <- Safe: exact flash principal + fee
  YieldFlash asserts final balance(s), net of Flash repayment
  optionally persists consumer metadata
```

Funding may be a separate transaction or part of an explicitly supported atomic user/Safe workflow. A later strategy revert cannot reverse a funding transaction already confirmed separately. For Safe-owned funds, funding itself can be included in the applicable Safe batch. No periphery may turn a user's allowance to the core into delegated spending authority. No permanent Flash deficit, unapproved Safe action, partially successful strategy, or protocol liability change outside normal accounting may persist.

### 15.3.1 Safe Smart Account v1.5.0 — account and deployment baseline

**Account version:** use the official audited Safe Smart Account v1.5.0 release for newly created v0.7 strategy accounts. Pin the release and the verified chain-specific deployment configuration; do not resolve a floating `latest` dependency at runtime. The upstream release is [v1.5.0](https://github.com/safe-fndn/safe-smart-account/releases/tag/v1.5.0), identified by upstream commit `dc437e8`. Reference the [official deployment registry](https://github.com/safe-global/safe-deployments), [supported networks](https://docs.safe.global/advanced/smart-account-supported-networks?version=v1.5.0), [v1.5.0 release overview](https://safefoundation.org/blog/introducing-safe-v1-5-0-module-guards-enhanced-smart-account-features) and [upstream audit references](https://github.com/safe-fndn/safe-smart-account/blob/main/docs/audit_1_5_0.md). Upstream audits do not cover the new YieldFlash integration.

**Separation of responsibilities:** Safe owns account assets, positions, approvals and account authorization. YieldFlash executes explicitly authorized strategies using the Safe identity. YieldOrders owns the financial state and core custody. The core must not import Safe-specific authorization logic, require a particular account implementation, or discriminate between a direct wallet and a Safe as an otherwise authorized caller. YieldFlash should depend only on the minimal reviewed Safe interfaces required for execution, not on Safe singleton internals. Supporting a later Safe version requires explicit compatibility review and deployment configuration, not a financial-core redesign.

**Account creation and chain configuration:** before enabling new Safe-based product flows on Ethereum, Base or Robinhood Chain, establish the verified chain ID, canonical v1.5.0 singleton (or supported L2 variant), proxy factory, and any required fallback handler and batching components. Pin their addresses and verify deployed runtime bytecode, proxy initialization and actual singleton/version against the official release artifacts. Use atomic account initialization with the intended owners, threshold and explicitly authorized modules; prevent uninitialized or attacker-controlled accounts. If a target chain lacks a verified compatible deployment, use the reviewed upstream deployment process or keep the affected Safe-based strategy unavailable on that chain until verification succeeds. Do not silently downgrade new strategy accounts or substitute an unverified singleton. Direct core operations remain independent of Safe deployment availability. SDK configuration must distinguish account versions, chain IDs and protocol deployment addresses. Exact factory/SDK integration, account reuse versus isolation per strategy or position, and bundler/relayer selection are implementation choices; no particular account abstraction transport is mandatory for the core or YieldFlash.

**Authorization and execution:** the implementation may use Safe's module execution interfaces, with explicit enablement and authenticated per-plan authorization as required by §15.3. Use only ordinary CALL for strategy targets in the baseline; never expose arbitrary delegatecall in Safe context. If using a Safe module, every failed module execution must be propagated as a revert (including a false success return), so no partially executed plan can persist. Safe v1.5.0 supports Module Guards; a configured guard must be respected and its rejection propagated. A Module Guard is optional defense in depth, not a substitute for YieldFlash authorization, callback validation or post-Flash assertions. Do not require a separate protocol-owned guard contract in the baseline. Any signed-plan implementation must verify the intended Safe's authorization under the actual v1.5.0 signature semantics, bind the scope and consume replay protection before external execution. A module that is enabled but not independently authorized for the exact plan must not spend account funds. Unrelated accounts must not share authorization or metadata scope. No strategy can acquire permission to change Safe ownership, thresholds, modules or guards merely through a scoped trading authorization; explicit account-owner administration is separate. The precise module/session mechanism and permission representation remain security-reviewed implementation choices.

**Account lifecycle:** Multiply, Resolver and optional automated Range positions can share the same Safe integration and YieldFlash execution infrastructure without being forced to share one account or one position namespace. Safe-owned Range Provide, Exit, Collect and Withdraw use ordinary core calls in the Safe's identity; YieldFlash is only needed when the chosen strategy requires its execution features. Direct wallet-owned Range positions never require Safe creation, a module or YieldFlash. Safe-owned core positions remain directly manageable by the authorized Safe even if YieldFlash is disabled; the protocol does not depend on a particular module to settle positions. Positions on other protocol deployments must remain accessible through their compatible account and protocol paths. Do not force account upgrades, change owners or permissions, migrate assets or reassign position ownership during the v0.7 rollout. A voluntary account upgrade is a separate authorized operation and must be reviewed for compatibility with existing handlers/modules and open positions.

## 15.4 Products and boundaries

Multiply and Resolver are SDK-defined consumer strategies, not dedicated v0.7 smart contracts. Their flash-based execution uses Safe v1.5.0 (default for new accounts) + YieldFlash + YieldOrders Native Flash; non-flash operations may use ordinary authorized Safe/core calls. Multiply relies on full locked Quote recovery on Repay, not collateral shares, and retains independent TERM. Resolver can direct Market Swap against the materialized book without provider/tick path supplied by caller. A strategy may enforce actual balance-based profitability atomically instead of relying on an offchain quote alone. Range is native to the core and requires neither Safe, YieldFlash nor a separate Range contract. It supports direct wallet-owned positions as well as Safe-owned positions, including optional authorized automation through YieldFlash. Both use identical core financial rules; Safe-owned claims belong to the Safe. YieldLens is the mandatory read-only periphery in the target deployment; the distribution of read methods between core and Lens is an implementation choice, not a choice to omit Lens. UI product design remains separate: Provide, Swap, Rent, Renew, Exit and Multiply expose exact Quote, full Asset received, gross repayment principal, elapsed/full-term Yield, funded/vested Yield, vesting timestamp, maturity, pending Exit deadline and funded claim amounts. No separate renting power, no required Provide before Rent. Positions, fee logic and event namespaces of distinct protocol deployments remain isolated; no implicit migration or reuse of backing across deployments.

**Product and execution boundaries:** Rent and Renew expose maximum distance/absolute target, distance-based per-cell additional Rent capacity, amount, actual fill boundaries, full-term Yield, gross principal and locked Quote; no SDK tick optimization is required (§7.1). Multiply must preview actual Flash and external execution costs, not assume zero total opening cost merely because Rent has no taker fee. YieldLens uses the canonical core read-only FIFO lookup for materialized claim previews and provides book previews. SDK converts user preferences to explicit limits and composes strategies; no funding-record indexes are required for Withdraw or Collect. Core retains direct bitmap execution, maturity aggregation, accounting, authorization, exact fee and custody validation; it does not depend on Lens for correctness. Keep core bytecode and gas small by excluding product optimization and unnecessary read-only discovery; retain the canonical bounded FIFO lookup for claims.

## 15.5 Mandatory contract topology

The v0.7 protocol exposes one stateful core and exactly two protocol-owned periphery contracts. This is a mandatory implementation and deployment requirement, not an optional optimization.

| Contract      | Layer               | Responsibility                                                                                                                                                                                                                                                           |
| ------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `YieldOrders` | Core                | Markets, native Ranges, principal and Yield accounting, Price Grid, Time Grid, ProductSum, FIFO Exit, custody, settlement, fees, `fund`, Native Flash and Multicall.                                                                                                     |
| `YieldLens`   | Periphery — Read    | Read-only getters, batched/aggregated state, book discovery and previews over the canonical core. Expose shared cells, native Ranges, exact maturity, FIFO funding-record lookup and claims, vesting, global utilization, Yield pricing and derived local Rent capacity. |
| `YieldFlash`  | Periphery — Execute | Generic authorized Safe execution, authenticated Native Flash callbacks, optional consumer metadata and balance assertions (§15.3). No product-specific financial logic or user allowance inheritance.                                                                   |

`YieldLens` must not hold user custody, mutate Market state, authorize spending or maintain an independent financial ledger. Its views must expose materialized versus projected state clearly, including pending synchronization; previews are estimates, not guaranteed fills or substitutes for actual execution checks. Where a preview cannot provide a bounded exact result, disclose its scope and use simulation of actual core operations through the Multicall interface as appropriate. Do not introduce global unbounded enumeration or a requirement to synchronize unrelated cells merely to read or withdraw. Core entrypoints must enforce all economic and authorization invariants independently of Lens. Expose the record getters and read-only claim previews specified in §10.2. Lens may be queried via `eth_call` without a user-paid transaction; onchain calls still consume gas. Exact getter placement, ABI and batching limits are engineering decisions.

```text
YieldOrders (core, native Range, fund, flash, multicall)
  YieldLens  -> read core state / previews
  YieldFlash -> authorized Safe execution / Native Flash callbacks

SDK Range    -> Wallet or Safe v1.5.0* -> YieldOrders (+ YieldLens for reads)
SDK Multiply -> Safe v1.5.0* + YieldFlash + YieldOrders (+ YieldLens for reads)
SDK Resolver -> Safe v1.5.0* + YieldFlash + YieldOrders (+ YieldLens for reads)

* Default for new strategy accounts; optional YieldFlash for Safe-owned Range.
  Core operations do not depend on a specific Safe version.
```

**Deployment and integration requirements:**

The active v0.7 source/build, deployment manifest, scripts, address registries, generated ABIs/bindings, SDK execution paths, allowance requests, integration tests and documentation must use the three-contract topology with its single linked engine. Product/SDK integration is a separate post-audit/deployment workstream; existing legacy integration is not evidence of v0.7 support. No dedicated YieldRange, YieldMultiply or Resolver deployment or mandatory external Flash provider is part of v0.7. Audit repository references and verify the actual dependency graph. Maintain behavioral and security coverage for all native Range and generic Safe/YieldFlash product flows.

Preserve version-specific artifacts, ABIs, addresses, read paths, and recovery/settlement/withdrawal functionality for live positions on other protocol deployments, isolated from the v0.7 build/deployment and normal product routing. Do not revoke user allowances without authorization, migrate outstanding liabilities implicitly or mix backing across deployments. Safe infrastructure, explicitly selected external AMMs, shared libraries and implementation-linked accounting libraries are not additional Yield Orders product periphery.

The deployment manifest, SDK configuration and integration tests must enforce this topology and the verified Safe v1.5.0 baseline for new strategy accounts (§15.3.1). Safe proxies, canonical Safe infrastructure and any explicitly chosen external account services are not additional Yield Orders periphery contracts. A v0.7 product flow must not depend on a separate product-specific contract or a required external Flash provider.

On Ethereum, `YieldEngine` is the linked financial execution library. Its calls operate on explicit storage references owned by `YieldOrders`. The core enforces authorization, exact transfers and token-local backing. Price Grid, Time Grid, ProductSum, YieldMath and Uint512 are internal primitives.

The v0.7 manifest pins each component to canonical CreateX CREATE3 with a public salt independent of the signer and chain. The expected runtime and creation transaction must be verified before trusting an address. Each component records its own verified deployment block and transaction hash on each chain. Either periphery may be deployed independently once that chain's core and linked dependencies are verified. The release procedure requires explicit acceptance of public-salt occupation risk. [Ethereum implementation](ethereum.md)

---

# 16. Verification and implementation order

Implement exact-rational and integer reference models for principal allocation, share mint/burn, custody, sparse maturity sums, FIFO prefix funding, vesting, price and fee arithmetic, utilization integration, capacity and execution priority. Differential-test against naive per-order and per-owner reference implementations where appropriate. Include randomized action/time transitions, at least 1,000 distinct maturities, adversarial later-Rent/later-Exit cases and exact-second/partial-repayment rounding cases. Reference models do not replace production Solidity, gas, bytecode, token-behavior or security verification. No test result or production readiness is asserted by this specification.

Mandatory gates and implementation sequence:

0. **Economic validation in parallel with implementation:** implement the selected rules as specified; execute the strategy-level release gate in §14.1 before immutable deployment. No unapproved economic policy change. In parallel, prototype and benchmark the sparse Time Grid on the target EVM before committing to its storage layout or admission limits; exact-second maturity, exact TERM and independent settlement remain mandatory.
1. **Principal kernel and custody:** implement fixed cell pools, lock/release Quote, exact directed price arithmetic, shared share mint/burn; differential against rational model. Assert `E<=W`, Active principal and physical backing on every entrypoint. Include fee/dust and zero-share generations; verify the initial and proportional mint formulas, minimum nonzero provider-cell share balance, share cap, minimum-supply and near-cap gain-index arithmetic, generation isolation and settlement arithmetic bounds without per-Rent Yield reservations, and test strategic late entry, cross-block Provide/Exit, same-timestamp guards, multiple ownership identities and future principal conversion gain capture.
2. **Time Grid:** implement epoch-tagged sparse prefix tree and verify exact expiry boundaries, multiple Rents at same/different seconds, long idle gaps, partial Repay, Renew, old records and slot reuse. Benchmark worst-case fresh node writes, many filled cells and exact deadline sync. Compare to naive per-order sum. No per-order Close dependency.
3. **Exit and Renew:** implement FIFO prefix funding with integer interpolation, overlapping Exits, partial claims, later Rent/Exit, successful/failing Renew including changed cells/prices and net Quote differences, no future deposits/Repay, and independent cell settlement. Prove prefix coverage and physical backing at deadline, including rounding and counter caps. Measure worst-case Withdraw including sync and binary search. Verify the single lookup against a naive cumulative prefix reference, including exact record endpoints and newly appended records. Avoid unbounded history traversal.
4. **Price Grid and Range:** implement bitmap and same-cell redirection; verify repeated wide price movements, mixed inventory non-dilution at gross and net prices, partial fills, extremes, no permanent segment exhaustion, materialized-book discovery, direct market Swap and bounded inward Rent/Renew traversal and linear local capacity (including repeated fills, REF movements and zero-capacity candidate skips) without SDK tick-path discovery. Quantify stale book pricing and optional sync costs. Enforce bounded admission only on new work, not existing obligations.
5. **Yield and fees:** integrate cubic curve over actual fills, preserve discount floor and endpoint cap, exact full-term/elapsed calculations, partial and multi-leg Repay, Renew resets, cumulative gross Yield rounding, per-fill Swap taker/Active maker and per-domain maturity fee floors, Yield/Flash fee floors, fee partition sensitivity and maturity with zero Yield. Implement and differential-test the specified vesting and Collect rules: 0/TERM boundaries, early Collect resets, fully vested Collect preserving age, same-timestamp Provide/Exit guard, repeated Provide/Collect, partial/full Exit, forfeiture and vested credits, zero-share reopening, late-entry FIFO Exit Yield capture (including a regression showing why unconditional future Exit Yield is disallowed), frozen-age boundaries at one second, TERM-1, TERM and TERM+1, immutable ticket age across later Provide/Collect and delayed funding, full eligibility for a fully vested Exit, repeated partial claims, lazy forfeiture, and principal deadline independence. Simulate maker/renter economics under rational selective repayment, price/volatility scenarios, reference manipulation, grid trading net of the Active 0.01% conversion fee and temporary distant capital supply/exit. Validate revenue, maker retention incentives and the marginal rate floor; no optionality-free or profitability claim.
6. **Solidity/security:** exact token transfers, authorization, reentrancy, Flash isolation and controlled normal callbacks, exact repayment and final backing, no persistent locked Quote reuse, fee withdrawals, incompatible token behavior and token-local isolation, stale refs, malicious dust/slot/index spam, caller-only fund, inherited OpenZeppelin Multicall compatibility and Safe-authorized YieldFlash using real v1.5.0 accounts, module failure propagation, configured Module Guard compatibility, versioned signature/authorization behavior, gas and bytecode across target deployments. Solidity and Node.js differential and invariant tests plus independent security review and testnet validation before immutable release.

7. **Periphery and deployment:** implement and deploy YieldLens and generic YieldFlash; integrate native Range and Safe-based Multiply/Resolver flows. Verify the three-contract topology and SDK routing against §15.5 and §16.3, the pinned Safe account deployment/authorization requirements against §15.3.1 and §16.4, and continued isolated access to positions on other deployments.

## 16.1 Required regression cases — FIFO and vesting

All quantities below assume exact representable amounts and no additional conversion fee unless explicitly stated. Test raw-token rounding separately. Yield values are net of the ordinary Repay Yield fee.

| Scenario                                                                                                                         | Required result                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Alice reserves 100 pending principal at day 0; Bob reserves 100 at day 4; 100 settles at day 7 and another 100 at day 10         | Alice is fully funded at day 7; Bob at day 10. Later requests do not dilute earlier reservations.                                                    |
| Provider exits with 100 Available and 100 Working principal                                                                      | 100 Available funded immediately; Working settlement funded by the request deadline, earlier on Repay when possible.                                 |
| Provider requests Exit at vesting age 2 days; ticket receives 700 net Yield                                                      | 200 eligible Yield, 500 forfeited; principal unchanged.                                                                                              |
| Same ticket receives 700 net Yield in several separate funding/claim events, even after the original provider reaches age 7 days | Same cumulative 200 eligible and 500 forfeited; ticket age remains 2 days.                                                                           |
| Provider requests Exit at age exactly TERM; ticket receives 700 net Yield                                                        | All 700 eligible; zero forfeiture.                                                                                                                   |
| Provider requests Exit at age TERM-1 second                                                                                      | Fraction is `(TERM-1)/TERM`, using exact-second directed rounding; principal unchanged.                                                              |
| Fully vested provider Collects then Exits at same timestamp, or Exits then Collects                                              | Both permit the ordinary Exit and freeze full age on the same pending principal, absent other state changes; actual claim amounts reconcile exactly. |
| Active Collect at age TERM-1, TERM, TERM+1, including zero payout                                                                | Reset only below TERM; preserve at and above TERM; retain separately crystallized credits.                                                           |
| Provide into a previously fully vested account then Collect/Exit at same timestamp                                               | Provide resets age; Collect cannot restore age or bypass the Exit guard.                                                                             |
| Early Active Collect then same-timestamp Exit                                                                                    | Reverts under the single-clock guard; Exit first or wait for a later timestamp. No second timestamp.                                                 |
| Claim only funded Exit or unconditional credits                                                                                  | No Active reset and no payment from the unvested owed ledger; frozen ticket age is unchanged.                                                        |
| Pending Exit is settled solely by maturity                                                                                       | Locked Quote funds principal settlement (net of contractual conversion fee); zero new Yield.                                                         |
| Pending Exit receives old principal through Renew                                                                                | Old principal and elapsed Yield fund FIFO first; new Rent must use remaining eligible Available or revert atomically.                                |
| Matured Rents are numerous or unrelated cells remain unsynchronized                                                              | Claimant synchronizes only relevant cells; no sequential Close backlog or owner iteration blocks Collect/Withdraw.                                   |

## 16.2 Required regression cases — Unified Execution and approvals

| Scenario                                                                                                                        | Required result                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| User approves only YieldOrders; user calls `fund(token, Safe, amount)` directly or through multicall                            | Only caller tokens are spent; Safe receives standard-token amount; no Market or share changes and no fee.                                           |
| Attacker, periphery or a different Safe tries to use another user’s core allowance                                              | Cannot debit that user; caller identity is not inherited across external calls.                                                                     |
| Fund transfers directly to core                                                                                                 | No minted shares, credit or accounted repayment; backing increases only as uncredited surplus.                                                      |
| A later call in a multicall or atomic Safe strategy fails                                                                       | All prior changes in that transaction, including any funding, metadata and Flash effects, revert.                                                   |
| Existing OpenZeppelin Multicall executes ordered v0.7 core calls, including `fund` and action-plus-getter simulation            | Same caller in each subcall, ordered ABI-encoded results, ordinary guards, atomic rollback; no separate dispatcher.                                 |
| Core multicall dispatch encounters arbitrary delegatecall, unsupported selector, forged caller or repeated native value         | Reject or otherwise prove it cannot bypass authorization or guards.                                                                                 |
| Safe initiates native Flash and authenticates a YieldFlash callback; normal core/external actions run in the plan               | Safe identity and authorization remain intact; principal plus fee returned exactly; final custody sound.                                            |
| Third party invokes callback, forges Safe/plan/initiator, replays a signed plan, or tries an arbitrary enabled-module execution | Revert without spending Safe or user funds.                                                                                                         |
| Malicious token or callback attempts reentry into fund, partially executed action, nested Flash or fee collection               | Reject prohibited path; full rollback on failure; no cross-token or persistent deficit.                                                             |
| Flash callback includes permitted multicall or normal core operations                                                           | Only explicitly supported guard transitions execute; no caller spoof or liability bypass.                                                           |
| Strategy is profitable before repayment but fails its final balance assertion after repayment/fees                              | Entire strategy reverts. Test nonstandard decimals, native-token assertions if supported, overflow/underflow and stale or forged balance snapshots. |
| Two consumers store metadata for different authorized namespaces                                                                | No cross-namespace overwrite; metadata never grants execution or spending authority.                                                                |
| Safe uses an external AMM                                                                                                       | Any approval needed by that AMM belongs to the Safe; no user allowance to YieldFlash is required.                                                   |

Test successful and failing flows end-to-end in a real Safe integration, including exact fee/repayment transfers, authorized module or equivalent execution, permissions/replay resistance, rollback and gas/bytecode overhead. These cases are acceptance requirements, not executed or benchmarked results.

## 16.3 Required regression cases — Contract topology and integration

| Scenario                                  | Required result                                                                                                                                                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| v0.7 build and deployment manifest        | YieldOrders, YieldLens and YieldFlash are the only core/product periphery contracts; no YieldRange, YieldMultiply or dedicated Resolver deployment; implementation libraries and external Safe infrastructure may be separate. |
| Range Provide, Exit, Withdraw and Collect | Core-native operations and Lens reads; no YieldRange dependency or product-specific user approval.                                                                                                                             |
| Multiply open and close                   | Authorized Safe/YieldFlash composition of native Flash, Rent/Repay and external swap as needed; final exact repayment and backing, atomic failure, no YieldMultiply or mandatory external flash provider.                      |
| Resolver execution                        | Authorized Safe/YieldFlash composition with direct Market Swap and final balance assertions after Native Flash repayment; unprofitable or unauthorized execution reverts; no dedicated Resolver contract dependency.           |
| YieldLens reads and previews              | Read-only, bounded, core-derived state and clearly scoped materialized/projected results; compare previews to actual simulated actions, including lazy maturity, FIFO claims and vesting.                                      |
| SDK and deployment dependency audit       | Active v0.7 routing uses only the specified contracts and approvals; other deployment references remain isolated and intentional.                                                                                              |
| Positions on other deployments            | Version-specific reads, repayment, settlement, Collect and withdrawal remain accessible without mixing deployment liabilities.                                                                                                 |

These are required implementation acceptance tests; they are not yet executed.

## 16.4 Required regression cases — Safe v1.5.0 integration

| Scenario                                                                                               | Required result                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| New strategy account on Ethereum, Base or Robinhood Chain                                              | Verify official pinned v1.5.0 deployment components and runtime code for that chain; initialize owners, threshold and permissions atomically; unsupported or unverified deployment disables the affected Safe flow without downgrading silently. |
| Direct wallet-owned Range                                                                              | Provide, Exit, Collect and Withdraw succeed without Safe or YieldFlash; identical economic rules and claim semantics.                                                                                                                            |
| Safe-owned Range                                                                                       | Direct authorized Safe calls create/manage Safe-owned positions; optional YieldFlash plan can compose supported actions; only the Safe or an explicitly authorized recipient can access claims under core rules.                                 |
| Safe-owned Range or Rent with YieldFlash disabled                                                      | Authorized Safe can still directly operate/settle its positions and withdraw/collect applicable claims; no dependency on the module for core settlement.                                                                                         |
| Multiply and Resolver through actual v1.5.0 accounts                                                   | Native Flash uses the Safe as initiator/recipient/payer; strategy runs in Safe identity; full repayment, final assertions, correct balances and atomic rollback.                                                                                 |
| Enabled module with unauthorized or replayed plan, forged Safe or mismatched chain/core/target         | Reject without spending account funds or changing metadata; validate actual v1.5.0 authorization semantics.                                                                                                                                      |
| Safe module execution returns false, a downstream action reverts, or a configured Module Guard rejects | Propagate failure and revert the whole strategy, including snapshots, metadata and Flash effects.                                                                                                                                                |
| Scoped strategy tries to alter owners, threshold, modules, guards or other account administration      | Reject unless separately authorized as an explicit owner administration action; no escalation from strategy permissions.                                                                                                                         |
| Multiple account versions coexist                                                                      | SDK routes by chain, account and protocol version; existing accounts/positions remain operable without forced upgrades, asset migration or shared financial backing.                                                                             |
| Strategy account and metadata isolation                                                                | Multiple authorized accounts/positions cannot use another account's permissions or metadata; test both reused and isolated accounts if both are offered.                                                                                         |

Run against actual Safe v1.5.0 contract artifacts and verified chain configurations, with fork or equivalent integration tests for supported deployment paths. These are acceptance requirements, not results from an executed integration test. Confirm target-chain deployments and any required SDK/relayer support before enabling production strategies; no chain-specific deployment or bytecode verification is claimed in this specification.

## 16.5 Required regression cases — fees, trading priority and FIFO claims

| Scenario                                                                                             | Required result                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Swap vs Rent of identical gross principal at the same eligible price                                 | Swap deducts 0.1% Asset taker fee; Rent delivers full Asset and locks gross Quote; maker conversion rates apply only to actual conversions.                                                                                                                                                                                                                                                                                   |
| Swap with 10,000 raw Asset and 10,000 raw Quote                                                      | 10 raw Asset taker fee and 1 raw Quote Active fee; 9,990 Asset delivered; 9,999 Quote credited to Active.                                                                                                                                                                                                                                                                                                                     |
| Maturity with 20,000 raw Quote and 50% Active/50% Exit allocation                                    | 10,000 gross each; Active fee 1 raw, Exit fee 10 raw; net Active 9,999 and Exit 9,990; exact gross Locked Quote extinguished.                                                                                                                                                                                                                                                                                                 |
| Maturity all Exit, all Active, or mixed                                                              | Apply domain-specific rates and floors after gross split, conserve both tokens and surplus; zero Yield at maturity.                                                                                                                                                                                                                                                                                                           |
| Repay / Renew, partial or full                                                                       | Principal repayment and Quote release have no conversion or taker fee; 1% of actually funded gross Yield per action. Renew opens the new term without additional fee, subject to ordinary liquidity and FIFO settlement.                                                                                                                                                                                                      |
| Flash of 10,000 raw units                                                                            | Exact principal plus 1 raw fee; no change to 0.01% rate or backing rules.                                                                                                                                                                                                                                                                                                                                                     |
| Dust, split fills, sync partitions                                                                   | Verify whole-unit fee floors and conservation; quantify partition sensitivity, do not claim invariant fee revenue.                                                                                                                                                                                                                                                                                                            |
| Temporary far-away Provide and later Exit around near-reference Rent                                 | Use global per-direction totals and fixed-term integrated pricing; test savings, capital costs, subsequent withdrawal, floor and adverse maker economics. No distance weighting.                                                                                                                                                                                                                                              |
| Rent from chosen target +5 / −5 GRID                                                                 | Direction 0 visits +5,+4,+3,+2,+1 descending; direction 1 −5,−4,−3,−2,−1 ascending; fill only additional capacity, skip empty/zero-capacity cells, enforce work and leg caps, never cross target or REF.                                                                                                                                                                                                                      |
| REF, adjacent boundary, ±2 GRID, ±10 GRID, farther, wrong side, extreme ticks, target-only           | REF and wrong side zero; 1 GRID 10%, 2 GRID 20%, 10 GRID and beyond 100% Active Working cap; checked signed arithmetic and no unauthorized clamping.                                                                                                                                                                                                                                                                          |
| Existing Active Working, repeated/partial Rent, fractional X36 balances                              | Deduct Wa before raw flooring; A+Wa unchanged by Rent; split fills never bypass limit; whole-unit rounding conservative.                                                                                                                                                                                                                                                                                                      |
| Pending Exit and FIFO funding                                                                        | E excluded from Active numerator and denominator; test existing W>E, immediate Exit, subsequent Repay/Renew funding and all deadlines.                                                                                                                                                                                                                                                                                        |
| Swap/REF/Exit changes capacity after Rent                                                            | Existing Rent may exceed recalculated ceiling; reject new Rent if no headroom, allow Swap, Repay, Exit and maturity unconditionally under ordinary rules.                                                                                                                                                                                                                                                                     |
| Available bitmap with many zero-capacity candidates                                                  | Skip within fixed candidate work budget, no additional bitmap or clearing Swap bits; deterministic partial/revert, no unbounded scans.                                                                                                                                                                                                                                                                                        |
| REF uninitialized or changed after preview                                                           | Rent rejects uninitialized REF; only actual Swap initializes it; absolute target invalid after REF change reverts, otherwise revalidate current side eligibility, capacity and discount without shifting user bounds.                                                                                                                                                                                                         |
| REF moves into existing Working cell; Renew replacement capacity becomes insufficient                | Old Repay, maturity and Exit rights unchanged. Renew needs new eligible full principal or reverts atomically; no in-place maturity extension.                                                                                                                                                                                                                                                                                 |
| Swap through zero-capacity or distant boundary; preceding same-transaction Swap changes REF          | Swap unaffected by Rent capacity; best materialized price first, actual last fill updates REF; subsequent Rent uses new REF. Test manipulation and bounds.                                                                                                                                                                                                                                                                    |
| Inward Rent candidate sync changes available bitmap or depth                                         | Revalidate ordered path under bounded candidate budget, no outward fallback, no over-capacity fill; exact/full or explicitly authorized partial semantics. No SDK tick route.                                                                                                                                                                                                                                                 |
| First mint, empty Active pool, including zero-share reopening and two-sided deposits                 | First positive raw deposit mints exactly `depositRaw*SHARE_UNIT`; token0 before token1, next mint uses updated proportional valuation. Zero mints and share-cap violations revert; old funded claims remain backed.                                                                                                                                                                                                           |
| Minimum provider-cell share balance on Provide and partial/full Exit                                 | New nonzero balance below `SHARE_UNIT` reverts; exactly `SHARE_UNIT` succeeds under ordinary rules; adding a smaller positive mint to an already valid balance is allowed. Partial burns leaving `SHARE_UNIT-1` or less but nonzero revert, leaving exactly `SHARE_UNIT` is valid, and full provider-cell burns remain permitted. Test both directional mints, composed actions, multiple providers and zero-share reopening. |
| Funded Yield at `S=SHARE_UNIT`, near maximum share supply and after repeated mint/burn               | Exact wide-index increment and checkpoint math; at the admitted `1e30` raw funding bound the increment is at most `1e84`; bounded per-event flooring and conserved provider remainder. Verify the lifetime envelope, checked `2^512` intermediate bound, zero-share generation isolation and accepted settlement safety. Compare against arbitrary-precision reference. No per-Rent index reservation.                        |
| Rent, partial Repay, Renew and lazy maturity with live or expired positions                          | Time Grid nodes aggregate only Asset and Quote; no Yield reservation is created or released, and no additional maturity sum or per-order cleanup is required for index accounting. Verify exact settlement, custody and independent claims.                                                                                                                                                                                   |
| Provide just before outstanding maturity; subsequent settlement or Exit                              | Existing principal-based mint formula; no prior funded Yield capture; both future conversion gains and risks shared. Quantify any adverse value transfer; do not claim vesting protects principal.                                                                                                                                                                                                                            |
| Flash/Multicall Provide → settlement → Exit at same timestamp                                        | Same-timestamp guard rejects Exit from the newly funded account; test pre-existing positions, multiple accounts, Range identity and all composed paths. Cross-block strategies are separate economic tests.                                                                                                                                                                                                                   |
| FIFO claim and Lens preview                                                                          | Core searches authoritative post-sync ticket coordinates; compare exact cumulative amounts against a naive reference and Lens materialized preview. No caller-supplied record indexes.                                                                                                                                                                                                                                        |
| Large FIFO history and appended records during sync                                                  | Bounded core lookup resolves the actual post-sync coordinates; benchmark worst-case record reads, gas and bytecode. No unrelated cell work.                                                                                                                                                                                                                                                                                   |
| Prefix zero, exact record endpoints, partial funding, fully funded ticket and sync appending records | Correct canonical record selection, telescoping integer allocation and no double claims, using the canonical lookup. Unfunded and immediate-principal-only paths do not require record lookup.                                                                                                                                                                                                                                |
| No Lens, SDK or indexer available                                                                    | Direct core sync and Withdraw/eligible Collect remain permissionless and executable within benchmarked gas limits, with ordinary owner/recipient authorization.                                                                                                                                                                                                                                                               |
| Ordinary two-sided cell after opposite-direction Swap sets REF across the spread                     | The opposite boundary may be both best Swap price and Rent-eligible at one GRID; capacity is 10% of Active principal less Active Working, capped by Available and raw flooring. Check both directions, net taker receipt, intentional maturity, blocked grid fills and maker/protocol proceeds.                                                                                                                               |
| Same-boundary Swap vs fee-free Rent followed by maturity; thin/wide/stale book and dust REF movement | Measure actual executable costs, maker fill delays, capacity change and protocol revenue; do not assume Swap depth at REF or a manipulation-resistant reference.                                                                                                                                                                                                                                                              |

These are implementation acceptance criteria, not results from an executed test suite. Differential-test fee scopes, inward traversal, capacity boundaries and canonical FIFO lookup against exact-rational/integer reference models. No Solidity gas, bytecode, deployment or security result is claimed.

Required evidence includes worst-case gas, not just average tests; any candidate cap must be set low enough for all existing rights to be settled without cooperation from other owners or processing unrelated matured orders. Collect and Withdraw must remain independently callable with bounded work for each accepted cell/ticket. If the time tree or Exit history gas exceeds limits, redesign the bounded index or reduce new admission work; do not change exact TERM, unlock Quote, weaken provider deadlines or silently introduce a global Close dependency. A user can always settle its accepted cell independently. No claim that storage growth or arithmetic headroom has already been proved for infinite history.

---

# 17. Protocol summary

| Component            | v0.7                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Market               | One unordered pair, both directions                                                                                                                                                                                                                                                                                                      |
| Price Grid           | Shared cells, PRICE_GRID=100, native Ranges; distance unit                                                                                                                                                                                                                                                                               |
| Time Grid            | TIME_GRID=1 day; exact independent TERM=7\*TIME_GRID; sparse aggregate maturity sums                                                                                                                                                                                                                                                     |
| ProductSum           | Shared cell shares; first mint `depositRaw*SHARE_UNIT`, minimum nonzero provider-cell balance `SHARE_UNIT=1e18`, cap `1e48` shares per cell; principal-based mint valuation; funded Yield index scale `1e36`, checked wide arithmetic and lifetime envelope, no per-Rent index reservation; FIFO prefix; no Working valuation adjustment |
| Yield vesting        | linear vesting with TERM; Provide and early Active Collect reset; fully vested Collect preserves age; early-Exit forfeiture; freeze age on FIFO Exit tickets for future Yield (mandatory); no historical participation model                                                                                                             |
| Ownership            | Active and Exit; Quote locked as Rent backing, not a share pool                                                                                                                                                                                                                                                                          |
| Utilization          | Unweighted global per Market direction, Active Working / (Available + Active Working); existing counters, on-demand O(1) calculation                                                                                                                                                                                                     |
| Rent Yield           | cubic curve, 1–100 bps per TIME_GRID marginal; distance factor 10*PRICE_GRID/(10*PRICE_GRID+distance)                                                                                                                                                                                                                                    |
| Reference            | Actual Swap only; initialized REF required for Rent/Renew; no oracle                                                                                                                                                                                                                                                                     |
| Rent capacity        | Local per cell/direction, `C=min(1,d/10)` for maker-favorable distance; additional raw capacity from `max(0,floor((A+Wa)*C)-Wa)` in X36 then raw floor; REF zero, ≥10 GRID all Available; both Limit and Range; no new state                                                                                                             |
| Execution priority   | Swap best materialized price first; Rent and Renew far → near within selected absolute bounds                                                                                                                                                                                                                                            |
| Rent                 | Direct full Quote lock, full Asset output, no upfront fee or Yield; amount + maximum distance UX; bounded inward core bitmap; economic release gate §14.1                                                                                                                                                                                |
| Repay                | Return Asset + elapsed Yield; unlock exact remaining Quote proportion                                                                                                                                                                                                                                                                    |
| Renew                | Atomic Repay + eligible fresh Rent; normal price/liquidity limits; net Asset and Quote; preserve identity; no priority or extra fee                                                                                                                                                                                                      |
| Maturity             | Aggregate locked Quote conversion, Exit first                                                                                                                                                                                                                                                                                            |
| Synchronization      | Lazy Time Grid prefix aggregation; no individual Close cursor or global backlog                                                                                                                                                                                                                                                          |
| Exit                 | Immediate available funds plus FIFO pending principal; deadline request+TERM                                                                                                                                                                                                                                                             |
| Withdraw             | Actual funded tokens; principal independent of vesting; bounded O(log N) core binary search; read-only Lens previews                                                                                                                                                                                                                     |
| Fees                 | Swap taker 0.1% Asset; Active maker 0.01% Quote; Exit maker 0.1% Quote; funded Yield 1%; Flash 0.01%; no Rent taker/additional Renew fee; whole-raw-unit floors                                                                                                                                                                          |
| Native Flash         | physical custody, 0.01%, controlled callbacks, exact repayment and final backing                                                                                                                                                                                                                                                         |
| Multicall            | OpenZeppelin `multicall(bytes[])`; preserve caller and atomicity                                                                                                                                                                                                                                                                         |
| Fund                 | Caller-only `fund(token, to, amount)`; no fees or Market accounting                                                                                                                                                                                                                                                                      |
| Unified execution    | `fund` + Native Flash + Multicall                                                                                                                                                                                                                                                                                                        |
| Unified approvals    | YieldOrders as canonical protocol-facing ERC-20 spender per deployment/token; Safe approvals separate                                                                                                                                                                                                                                    |
| Contract topology    | One core (`YieldOrders`), one linked library (`YieldEngine`), two periphery contracts (`YieldLens`, `YieldFlash`); external infrastructure separate                                                                                                                                                                                      |
| YieldLens            | Required read-only periphery; aggregated state, bounded previews and canonical core FIFO lookup over onchain records; no required event indexer                                                                                                                                                                                          |
| YieldFlash           | Required generic Safe-authorized execution periphery; Native Flash callbacks, optional consumer metadata and balance assertions                                                                                                                                                                                                          |
| Safe accounts        | Official Safe Smart Account v1.5.0 pinned for new strategy accounts; verified chain-specific deployments; no core dependency or forced account upgrade                                                                                                                                                                                   |
| Range ownership      | Direct wallet or Safe; YieldFlash optional for automated strategies; same core financial rules                                                                                                                                                                                                                                           |
| Product strategies   | Range native in core; Multiply and Resolver SDK-defined via Safe + YieldFlash; no dedicated product-specific contracts                                                                                                                                                                                                                   |
| Deployment isolation | Version-specific position access, liabilities and approvals; no implicit migration                                                                                                                                                                                                                                                       |

The specification defines the protocol implementation and acceptance requirements. Production release requires economic validation (§14.1), precision, gas, bytecode, authorization, target-chain verification and independent security review (§16). The current EVM ABI, bounds, storage layout and authorization mechanisms are documented in [ethereum.md](ethereum.md); changes remain subject to these gates. Materialized discovery does not promise exact global best price including unsynchronized cells. Locked Quote, exact TERM, FIFO principal rights, frozen Exit vesting and bounded cursorless settlement are mandatory invariants.

**Unified Liquidity. Unified Execution. Unified Approvals.**

**Provide · Swap · Rent.**

**Price Grid — where. Time Grid — when. ProductSum — who. Distance — capacity. Utilization — Yield. Execution — how.**

**Asset moves. Quote locks.** 👑
