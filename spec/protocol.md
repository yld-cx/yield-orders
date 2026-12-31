# yld.cx — Yield Orders Protocol

**Canonical Cross-Chain Economic & Accounting Specification**  
**Version:** 0.7  
**Targets:** Ethereum / EVM-compatible chains + Solana

> **Unified Liquidity: Asset moves. Quote locks.**

Yield Orders is an immutable, permissionless liquidity primitive that unifies trading and fixed-term token rentals in the same liquidity pool. A Liquidity Rental Market is a two-sided market for a token pair where providers can use the same liquidity for trading and renting to earn Yield.

**Price Grid — where. Time Grid — when. ProductSum — who. Distance — capacity. Utilization — Yield. Execution — how.**

**Design standard:** Simple Core. Powerful Lens. Smart SDK. Core owns financial state and invariant enforcement; Lens provides read-only discovery and previews; the SDK composes user-authorized operations. No external oracle, mandatory keeper, event indexer or trusted quote service. Owners can discover and settle their positions directly from onchain state. Financial settlement never enumerates providers or owner histories.

**Incremental settlement.** Cell, fill, Rent-leg, candidate, ticket and ownership batch sizes are caller-selected within execution resources. Explicit user limits and mathematical bounds apply. Every accepted position must have an independently executable settlement path. Large positions may require multiple transactions.

This specification defines economic outcomes, accounting, rights and invariants. [Ethereum](ethereum.md) and [Solana](solana.md) define chain-specific architectural requirements; [Product](product.md) defines user-facing behavior. Concrete interfaces, storage layout, commands and measured build results belong to the implementation and its documentation.

---

# 1. Unified Liquidity

**Unified Liquidity. Unified Execution. Unified Approvals.**

One Market per unordered token pair. Provide creates liquidity; Swap converts immediately; Rent transfers Asset against physically locked Quote. A renter may return Asset plus elapsed Yield before maturity to recover Quote. At maturity the conversion is final. Renew atomically settles a selected amount and opens a fresh Rent for the same principal. Exit reserves the provider's entitlement; Withdraw claims funded principal; Collect claims eligible funded Yield.

| Action | Economic effect |
| --- | --- |
| Provide | Wallet tokens become Active liquidity with immutable Limit or Range intention. |
| Swap | Available Asset moves to the taker after fees. Range Quote reinvests and Limit Quote becomes claimable principal. |
| Rent | Available Asset moves to renter; full Quote locks. |
| Repay | Asset and accrued Yield return; proportional locked Quote releases. |
| Mature | Remaining locked Quote funds FIFO Exit first, then Limit proceeds and opposite Range liquidity, net of conversion fees. |
| Renew | Atomic Repay and new Rent of the selected amount; transfers net where valid. |
| Exit | Active ownership burns; principal becomes funded credit and/or pending Exit. |
| Withdraw | Funded principal transfers to an authorized recipient. |
| Collect | Eligible funded Yield and optionally funded principal transfer. |
| Fund | Caller tokens transfer to an explicit recipient without Market accounting. |
| Flash | Physical custody is accessed atomically, with exact principal and fee returned. |

Locked Quote is actual segregated custody in the accounting ledger. It cannot be supplied, swapped, rented, pledged or withdrawn as Available. Its only persistent outcomes are release on Repay or allocation on maturity. Native Flash is the sole atomic exception under §15.1; it never creates persistent Available liquidity.

No LTV, health factor, price-triggered liquidation, recursive Rent, collateral share exchange, inherited maturity, ownership forest, descendant mask, Commit pool or market-wide Exit flag. Provide is not a prerequisite for Rent. The user supplies Quote directly.

A provider may Exit subject to the same-timestamp guard. Available principal is funded immediately; Working principal must be funded within TERM. Vesting governs Yield, not principal. Maturity pays no Asset Yield. No oracle or liquidation does not imply absence of market, token, strategy or contract risk. Rent creates real conversion optionality and may replace or delay a maker's otherwise executable trade.

---

# 2. Constants, Market and canonical price

| Parameter | Value |
| --- | --- |
| PRICE_GRID | 100 raw ticks |
| MIN_BOUNDARY / MAX_BOUNDARY | -690800 / +690800, inclusive |
| CELL_COUNT | 13,816 |
| DISTANCE_SCALE | 10 × PRICE_GRID = 1000 raw ticks |
| TIME_GRID | 86,400 seconds |
| TERM | 7 × TIME_GRID = 604,800 seconds |
| MIN_YIELD_BPS / MAX_YIELD_BPS | 1 / 100 per TIME_GRID |
| BPS | 10,000 |
| UNIT / INDEX_SCALE | 10^36 |
| SHARE_UNIT | 10^18 |
| MAX_RANGE_SHARES | 10^48 Range shares per cell |
| MAX_ACCOUNTING_AMOUNT | 10^30 raw units per token (EVM reference envelope) |

The immutable Market identity derives from the two distinct, canonically ordered token identities. On EVM the Market ID is the hash of the ABI-encoded, address-sorted pair. Creation is permissionless, creates no inventory and does not initialize REF. It does not certify token compatibility. No global Market or token registry is required; a known pair can be looked up directly.

Canonical price `p(t)=1.0001^t` is raw token1 per raw token0. A cell `[lower, upper]` has `upper=lower+PRICE_GRID`; bid `b=p(lower)`, ask `a=p(upper)`. Direction 0 delivers token0 at ask and receives token1. Direction 1 delivers token1 at reciprocal bid and receives token0. Prices are gross contractual conversion prices. Human display accounts for both decimals and inversion. Adjacent boundaries differ by approximately 1.005%. The product normally places a Limit in one cell and a Range across multiple cells.

**Only executable liquidity.** Every supported cell is mathematically executable for one raw unit in either direction under the Quote cap. Validate alignment, complete consecutive ranges and both boundaries. Reject invalid selections. Range proceeds reinvest in the same cell. Distant supply and sub-raw residuals remain valid. Supported price does not guarantee current depth or admission headroom. Chain-specific narrower mathematical envelopes require parity review.

**Directional REF.** Store an initialized bit; zero is a valid tick. The first successful nonzero Swap fill initializes REF. Each subsequent actual fill updates it only in its trade direction:

```text
direction 0: refTick = max(refTick, executionTick)
direction 1: refTick = min(refTick, executionTick)
```

Better-price execution on either side remains valid but cannot move REF against the trade direction. Apply the rule in fill order; reverted actions change nothing. No other economic action changes REF (an actual Swap inside a composed action may). Provide and Swap are available before initialization; Rent and Renew require initialized REF. REF is not an oracle, guaranteed midpoint, last fill in all cases or external spot. It affects discovery, rental eligibility, capacity and Yield, never custody or existing settlement rights. Thin, one-sided or stale books may allow cheap permitted-direction movement; directional REF fixes the wrong-direction update, not all manipulation.

---

# 3. Price Grid — shared cells and native Ranges

Provide accepts an immutable `exit` intention. With `exit=true`, each converted portion of a Limit earns claimable principal in the opposite token. With `exit=false`, each converted portion of a Range reinvests in the opposite direction in its cell. Both intentions participate in Swap and Rent. A provider can own both in the same cell. To change the intention of provided principal, Exit the selected ownership amount and provide again.

Each cell has one two-sided Range domain and one Limit domain for each Asset direction. They share executable depth, Rent capacity and pricing, maturity aggregates and FIFO funding. Provide may allocate either or both tokens across consecutive cells. Two-token Limit deposits create independent directional positions. Separate transactions can build a Range incrementally at its fixed cell boundaries.

The book discovers materialized Available inventory of at least one raw unit by direction, skipping empty cells. Best ask is the lowest executable ask; best bid is the highest executable bid. Synchronization and inventory changes update executable discovery. There is no REF cutoff on Swap and no Rent-capacity-dependent removal of Swap liquidity.

**Cursorless lazy discovery.** Due but unsynchronized maturity is an economically final settlement, not yet executable opposite inventory. Synchronize a selected cell and revalidate the ordered materialized path before consuming it. No exact global projected book is promised. A permissionless caller may synchronize known relevant cells. A separate global maturity or Working discovery index is not required by v0.7. Unrelated unsynchronized cells do not block independently accepted settlement or claims.

The finite grid bounds distinct candidates per traversal. Atomic failure, including insufficient gas, reverts all changes. Partial trades require explicit authorization. Repay, Renew, Exit and claims support independent smaller amounts or cell, ticket and ownership selections. The SDK chooses transaction sizes.

---

# 4. Principal and ownership

For each cell and direction `k`, use X36 unless stated otherwise:

```text
A[k]  = AL[k] + AR[k]           // Limit and Range Available
W[k]  = E[k] + WL[k] + WR[k]    // gross Working (Asset out of custody)
Wa[k] = W[k] - E[k]             // Active Working
L[k]  = A[k] + Wa[k]            // Active principal
DL[k] = AL[k] + WL[k]           // Limit principal
DR[k] = AR[k] + WR[k]           // Range principal
Q[k]  = locked Quote of rents delivering token k, raw token[1-k]
```

`E` is pending FIFO Exit. Range balances are derived as `AR=A-AL` and `WR=W-E-WL`. Range shares represent both directions. Each Limit ownership records X36 principal in one Asset direction. Claims and locked Quote are outside these buckets.

## 4.1 Provide and Exit

Synchronize the affected cell and checkpoint the selected ownership. For Range, let `D` be the deposited amount in X36, `S` the Range supply, and `b` and `a` its bid and ask.

```text
Range token0: floor(D * S / (DR[0] + DR[1]/b))
Range token1: floor(D * S / (DR[1] + DR[0]*a))
```

Round the Range valuation denominator upward. Mint token0 then token1, with the second mint using updated principal and supply. The initial mint equals `depositRaw * SHARE_UNIT`. Each positive Range mint must issue positive shares, meet its directional minimum and fit `MAX_RANGE_SHARES`. The final atomic provider balance must reach `SHARE_UNIT`. A partial Range Exit must leave at least `SHARE_UNIT` shares. The Range cap and valuation continue to constrain extreme allocations.

Limit Provide adds exactly `depositRaw * UNIT` to the synchronized owner and to `AL[k]` of the current generation. Its directional minimum is expressed in X36 principal. Both modes require a zero minimum for a zero deposit. Provide resets that ownership's vesting clock. A later generation has independent gains and age.

Exit amount means shares for Range and X36 principal for Limit. Resolve the maximum uint256 sentinel to the full synchronized ownership. Require a positive amount within the ownership balance and a timestamp strictly later than its vesting reset, including in Flash and Multicall. For each Range direction, floor Available and Working independently in proportion to shares burned. For Limit principal `b`, apply:

```text
immediate = floor(AL[k] * b / DL[k])
pending   = b - immediate
```

Use the same splits for materialized full provider balances and selected Exit previews. A full Range supply burn or Limit aggregate exit retires the corresponding exact balances. Available principal becomes funded credit after satisfying both directional minimums. Working becomes pending in the shared FIFO. Checkpoint and apply §5.2 before removing ownership. Earlier Limit proceeds remain unconditional.

## 4.2 Position discovery

Provide references are scoped by deployment, Market, canonical lower cell boundary, owner, domain and generation. Domain 0 is Range with generation 0. Domains 1 and 2 are token0 and token1 Limit respectively, with generation IDs starting at 1 per cell and direction. A Rent has a deployment-local order ID. An Exit ticket records the original Provide reference. A product Range can group several references.

Provide references, Rent IDs and provider-scoped FIFO ticket references must be enumerable through stable onchain pages without event history. Repeated deposits to the same ownership retain its reference. A successful Renew registers its replacement Rent ID. Failed actions roll back discovery records. Keep outstanding claims discoverable after Limit completion, zero shares or principal, or full ticket processing. Current financial state determines what can be recovered. Financial settlement never scans these discovery lists.

---

# 5. ProductSum — principal, funded Yield and vesting

Range uses two fixed-denominator Yield indices. For funded `G` in X36 and Range supply `S`, add `floor(G * INDEX_SCALE / S)` to the corresponding index. A checkpoint credits the integer quotient of `shares * (index - checkpoint) + priorRemainder` divided by `INDEX_SCALE`, saving the remainder. A full provider Exit clears that ownership's sub-X36 Yield remainder. When Range supply reaches zero, reset its indices. Index rounding retains less than `S/INDEX_SCALE` X36 units per event. Under fewer than 2^128 events the cumulative Range index is below 2^408 and cumulative FIFO funding is below 2^348.

Limit uses scalar Product-Sum per generation. Start with `P=10^66`, scale zero and two empty scale sums (Asset Yield and opposite Quote Proceeds). Fund each net gain `G` by adding `floor(G * P / DL)` to its stream at the current scale, using pre-event `P` and `DL`. Swap and maturity fund proceeds before depleting by their converted Limit principal. Rent and Repay move principal between buckets without depletion. Repay also funds Yield. Provide and manual Exit add or remove the selected owner's principal directly.

For positive remaining `DL'`, choose the smallest `j` in [0,8] with `P'=floor(P * DL' * (10^9)^j / DL) >= 10^57`. Advance the scale by `j` and keep prior sums readable. Skipped scales have zero sums. Completion requires `DL'=0` exactly, including Working. Freeze final product, scale and sums, retaining all claims and tickets. The next positive Provide opens a new generation. Positive sub-raw principal remains backed, including principal that rounds below the representation of every owner.

For snapshot principal `d0`, product `p0` and scale `s0`, materialize live principal as `floor(d0 * P / (p0 * (10^9)^(scale-s0)))`. Completed generations and distances above eight materialize zero principal. For each gain stream, read at most 19 scale records from the snapshot scale, subtracting its checkpoint from the first sum. Evaluate their discounted value by integer Horner division by `10^9` from farthest to nearest, multiplying each sum delta by `d0` before adding it. Divide the final accumulator by `p0` once. Refresh principal and both checkpoints together. Preserve funded X36 amounts. Limit's result includes a final floor per stream with no sub-X36 carry. An owner with zero materialized principal can still claim accumulated gains.

### Scalar numeric and rounding envelope

With `C=10^66`, custody and global Working bound `DL<=C`. Eight scale jumps suffice since the smallest positive remainder is 1 and `(10^9)^8>C`. Minimal jumps keep `P` within [10^57,10^66]. A scaling multiply takes a numerator below `10^57 * DL` to a value below 10^132. A normalized snapshot amount is at most 10^75, so distance nine yields zero. A checked uint256 scale counter advances by less than 2^131 under the 2^128 event assumption.

Every settlement has at least one raw Asset and at most 10^30 raw Quote or Yield. A leg's incremental rounded Repay charge is at most the repaid raw Asset. The additional exposure times full Yield over initial principal times TERM is at most that Asset, and the difference of ceilings is at most the ceiling of that increment. Fees only reduce gains. FIFO's first proportional floor can add less than one X36 quantum to the active residual. The second proportional floor allocates at most that residual times the Limit share of settled principal. Consequently `G/DL <= 10^30+1` when Limit receives a gain, and zero Limit allocation receives zero gain. Maturity sums inherit the global custody and Working bounds. Renew uses the same settlement path.

Under fewer than 2^128 events, each scale's stream sum is below `(2^128-1) * (10^30+1) * 10^66 + 1 < 2^448`. The principal-times-sum product fits 668 bits. Two limbs suffice for stored sums and three for the transient Horner evaluation and its bounded tail. With `d0/p0<=10^9`, the total omitted gain beyond distance 18 is below one X36 quantum per stream. The bound also follows by discounting all omitted terms by at least `(10^9)^19` and bounding their combined undiscounted sum by the lifetime event bound.

Each conversion factor and gain increment rounds down. Proportional depletion therefore preserves the invariant that total owner principal is at most `DL`. Direct deposits and exits change actual and attributed principal by the same amount. At each event, funded gain entitlement across owners is at most its funded reserve. Checkpoint floors and the truncated tail only reduce entitlement, and completed generations retain their original snapshots. Unpaid whole-X36 gains and pooled credits are disjoint liabilities bounded by token custody. Completed vesting tracks cumulative crystallization separately from remaining owed Yield, preventing replay.

Separate the error measures in release evidence. Each depletion contributes less than `C/10^57 = 10^9` X36 units of aggregate principal error before future compounding. Each materialized principal checkpoint contributes less than one X36 unit. A Limit funding floor can leave less than `DL/P <= 10^9` X36 units unallocated. A Range index floor leaves less than `S/INDEX_SCALE <= 10^12`. Limit gain checkpoints and omitted tails each lose less than one X36 unit per stream. Divide these amounts by 10^36 for raw tokens. For cumulative sensitivity, weight the preceding aggregate principal error by the actual `G/DL` of each later funded event, summing over events and adding index, checkpoint and tail error separately. In particular, a per-depletion principal error below 10^-27 raw can correspond to a bound of roughly 10^3 raw at the extreme generic gain ratio before accounting for later events. A production error budget requires actual operational bounds and exact-rational differential evidence under repeated conversions and extreme prices. The conservative widths and one-event floors supply no lifetime economic approval.

## 5.1 Seven-day linear vesting

Yield is funded only by actual Repay or Renew. Range uses one ownership timestamp across both tokens, and each Limit ownership has its own timestamp.

```text
age = min(now - providerTimestamp, TERM)
activeEligible = floor(owedYieldX36 * age / TERM)
completedEligible = floor((owedYieldX36 + crystallizedYieldX36) * age / TERM) - crystallizedYieldX36
```

Provide resets the selected ownership age. An early Collect explicitly selecting Active Yield resets that ownership's age if it has Range shares or positive synchronized Limit principal, including at zero payout. Fully vested Collect and principal-only Withdraw preserve age. Manual Exit preserves the remaining ownership age and freezes the age assigned to new tickets. Natural completion freezes the product and gain sums and preserves the timestamp and unclaimed funded Yield. Collect moves newly eligible completed Yield into pooled vested credit without resetting age. Cumulative crystallized Yield includes both credit still held in the pool and credit already paid. Principal is independent of vesting.

## 5.2 Exit and forfeiture — Active and FIFO Yield

After checkpoint, for Exit amount b out of pre-Exit balance h in the ownership's unit:

```text
attributable = floor(owedYieldX36 * b / h)
vested = floor(attributable * age / TERM)
forfeited = attributable - vested
owedYieldX36 -= attributable
vestedCreditX36 += vested
```

Forfeiture reduces liability and becomes surplus, not redistribution. Full provider burn attributes exact remaining owed. Existing unconditional credits and previous tickets are unaffected. No vesting on principal.

Freeze the provider's age on each newly pending FIFO ticket. Subsequent funding of that ticket uses the frozen fraction forever; waiting or re-providing does not increase it. Pending Exit earns allocated net Yield only on actual Repay/Renew until its principal is funded. For cumulative net funded ticket Yield Y:

```text
vestedTotal = floor(Y * frozenAge / TERM)
forfeitedTotal = Y - vestedTotal
newVested = vestedTotal - vestedProcessed
newForfeited = forfeitedTotal - forfeitedProcessed
```

Advance cumulative processed totals. Crystallize newVested into unconditional provider credit; release newForfeited to surplus. Until processed, the full unprocessed funded Yield remains backed. Splitting claims must not change cumulative vesting. At one day of frozen age, 700 net Yield units yield 100 vested, 600 forfeited, irrespective of claim time. Fully vested tickets retain all allocated net Yield. No new Yield at maturity.

## 5.3 Collect

Synchronize the cell and process selected local tickets into pooled owner-cell credits. Checkpoint selected Limit proceeds when claiming principal and pool their X36 credits by token. Validate each selected reference against the actual owner and cell. Ownership references must be strictly ordered by ascending domain, then ascending generation within each domain. Ticket IDs must be strictly increasing. Validate adjacent entries in both selections to reject duplicates and out-of-order input. Unknown Rent and Exit IDs return InvalidInput, while selection of an issued record belonging to another owner or cell returns Unauthorized. Ownership and ticket selections are caller-sized and may be empty.

When Collect selects ownership Yield, checkpoint the selected ownerships. For each selected token, move eligible completed Limit Yield from owed Yield into vested credit and advance the cumulative crystallized amount by the same X36 value, including on zero-payout transactions. The position no longer contributes that amount to eligible ownership Yield.

For each selected token, floor the combined selected credits to raw units once. Debit pooled vested Yield first, eligible Active ownership Yield next, and funded principal last. Consume Active Yield in reference order using the pre-reset age. Ticket processing and Limit proceeds checkpointing can accrue pooled balances regardless of token mask. Empty ownership and ticket selections can pay existing pooled credits. Withdraw selects principal independently of ownership Yield. Claims carry no fee.

---

# 6. Time Grid — exact maturity without individual Close cursor

Each Rent records exact start and end (`end=start+TERM`); all legs share the term. TIME_GRID is a rate/indexing unit, not a rounding rule. At `now>=end` the Rent is non-live, its remaining Quote is committed to maker settlement and no renter repayment or Quote-unlock right remains. No grace period, daily maturity bucket, inherited maturity or manual Close.

Aggregate exact raw Asset and Quote by cell, direction and absolute maturity second. One leg and one maturity update per filled cell cover all ownership domains. Domain weights are determined at settlement from current Working balances. Rent adds, live Repay subtracts exact residual amounts, Renew settles the old amount and adds the new term. No third Yield sum. The time index supports bounded point updates and due-prefix queries independent of order count and distinct timestamps; EVM reference uses two tagged reusable TERM-length epochs (see [Ethereum specification](ethereum.md)). Synchronize due aggregate deltas in both directions before any affected principal/ownership mutation. Processed prefixes are aggregate checkpoints, not individual order cursors; only future live points can be edited. A dormant cell can settle without scanning old orders, owners or unrelated cells. No keeper dependency.

At sync all due amounts in one direction form one aggregate settlement event. Allocate combined exact gross Quote by principal under §9; different sync partitions may produce different raw fee floors or FIFO payout composition. Preserve exact per-order Quote recovery before expiry. Order records may remain after expiry; historical unpaid balances are not live rights. Materialize opposite inventory and maker credits lazily, without resurrecting expired orders. The economic maturity is exact even when storage remains unsynchronized.

---

# 7. Rent and Swap price calculation

For gross raw Asset fill x, direction 0 requires `q=ceil(x*ask)` raw token1; direction 1 requires `q=ceil(x/bid)` raw token0. Both use the same contractual price math, positive output and Quote, caller absolute bounds and deadline. Swap deducts its taker fee from gross Asset. Rent delivers full gross Asset with no upfront fee or additional Quote buffer. Maker proceeds are net of applicable conversion fees.

Rent consumes only Available within post-sync capacity, never Working, pending/funded Exit, Yield or locked Quote:

```text
A[k] -= x * UNIT
W[k] += x * UNIT
Q[k] += q
```

Active principal A+Wa is unchanged. Record the original cell, principal, locked Quote and fixed full-term Yield for each leg, plus exact term and owner. Quote is transferred in and physically locked. All accepted fills and transfers are atomic; the new locked Quote cannot fund the same Rent. No provider-to-renter mapping.

For a Swap fill of gross Asset `x` X36 and gross Quote `q` X36, allocate `xL=floor(x*AL/A)` to Limit and `xR=x-xL` to Range. Split gross Quote as `qL=floor(q*xL/x)` and `qR=q-qL` before applying each domain’s conversion fee. Limit net Quote funds its Proceeds stream before scalar depletion. Range net Quote increases opposite Available. Debit the exact source allocations and compute the taker fee once per fill. Fees enter surplus. Full-depth X36 consumption retires both Available balances exactly. Traverse global best materialized ask ascending or bid descending, even on the opposite side of REF. If a better price is outside the authorized interval, reject instead of skipping; stop at the worst permitted boundary. Synchronize selected cells and revalidate ordering. Exact-output mode delivers exactly requested net Asset and cannot be partial; the completing fill uses the minimum gross amount delivering that net residual. Consume an intermediate fully used better-priced cell even when the last unit lies on a fee-floor plateau. For full exact input, require `maxQuote >= amount` and treat `amount` as gross Quote budget. At an authorized synchronized positive-depth cell, fill up to the smaller of depth and whole-raw affordability. Full exact input completes when the budget is spent, the fill equals affordability, or an authorized positive-depth cell has zero affordability. Depth smaller than affordability requires continuing. Book or price exhaustion by itself leaves full exact input incomplete. Keep price bounds, nonzero net output and minimum Asset on every successful trade. Partial mode uses the smaller of amount and max Quote as budget. Pull only actual Quote spent.

## 7.1 Direct Rent execution — distance-based capacity and inward traversal

**Swap: best price first. Rent: far → near.** Rent from the caller-selected aligned absolute target toward a snapshot of initialized REF. Let t be execution tick, r REF, s DISTANCE_SCALE:

| Direction | Eligible interval | Order |
| --- | --- | --- |
| 0 — ask | r < t <= target | Descending |
| 1 — bid | target <= t < r | Ascending |

Intersect with the caller's absolute price limits. A target-only interval is valid. Wrong side and REF have zero capacity; one GRID is the first positive aligned distance, not a separate minimum rule. Never widen absolute limits as REF changes. Require full selected amount unless explicitly authorized partial fill satisfies minAsset, maxQuote and max full-term Yield. Skip empty or zero-capacity candidates; do not remove their Swap availability. No outward fallback, hidden SDK-selected path or arbitrary count cap. Synchronize and revalidate candidates before pricing; use the resulting Market totals and price sequentially in actual far-first order.

```text
delta = direction 0 ? t-r : r-t
Wa = W - E
L = A + Wa
n = min(max(delta, 0), s)
workingLimit = floor(L * n / s)       // X36
capacityX36 = min(A, max(0, workingLimit - Wa))
capacityRaw = floor(capacityX36 / UNIT)
```

At zero/wrong-side distance capacity is zero. At 1 GRID maximum Active Working is 10% of L; at 2 GRID 20%; at 5 GRID 50%; at 10 GRID or beyond 100%. For A=900, Wa=100, at 2 GRID capacity=100, not 180 or 200. No mixing token denominations, Exit or locked Quote. A new Rent preserves L; splitting cannot bypass capacity at unchanged state. REF movement, Swap or Exit may leave Wa above current limit; this only blocks new Rent. Never recall, reprice, shorten or liquidate an existing Rent. Allocate each Rent fill `x` as `xL=floor(x*AL/A)` and `xR=x-xL`. Move the allocated amounts from Available to Working without changing total Active principal. Use one aggregate leg per cell and calculate full-term Yield once from aggregate utilization and capacity. Capacity protects some nearby inventory, not guaranteed future Swap depth.

Renew uses these ordinary rules after actual old settlement, not grandfathered capacity. All existing settlement rights are independent of REF and capacity.

---

# 8. Utilization and rental Yield

For the same token denomination in one Market direction:

```text
A_market = sum(A_cell)
Wa_market = sum(W_cell - E_cell)
T = A_market + Wa_market
U = Wa_market / T
```

When T=0, display U=0 and no rentable depth. Global unweighted materialized totals include all valid Active principal, including distant Available, sub-raw residuals and Available with zero Rent capacity. Pending/funded Exit, locked Quote and funded Yield are excluded. No oracle-valued TVL, local utilization or distance-weighted denominator. Capacity is local; price is global. Updates follow selected-cell synchronization and actual fill order. Other unsynchronized maturities may remain in Working; this is the defined materialized pricing state, not exact instantaneous global utilization. Temporary capital and selective sync can alter pricing; evaluate economics, not backing guarantees.

Marginal daily Yield in bps at maker-favorable positive distance `d` (raw ticks):

```text
D = DISTANCE_SCALE / (DISTANCE_SCALE + d)
r(U,d) = MIN_YIELD_BPS + (MAX_YIELD_BPS-MIN_YIELD_BPS) * U^3 * D
```

Do not truncate distance before discount. At ten GRID D=1/2; at one GRID D=10/11. Mathematical maximum is 100 bps/day at U=1 and d=0 (non-executable); executable marginal upper bound is 91 bps/day at 1 GRID (6.37% over TERM before rounding). This is a curve bound, not a fill quote. Minimum marginal rate 1 bp/day. Far liquidity can dilute variable near-REF pricing; no new weighting or premium is authorized.

For a leg of x raw Asset units, with T and Wa in raw-equivalent units after relevant sync:

```text
u0 = Wa/T
u1 = (Wa+x)/T
F = ceil((TERM/TIME_GRID) * T/BPS * (
      MIN_YIELD_BPS * (u1-u0)
      + (MAX_YIELD_BPS-MIN_YIELD_BPS) * D * (u1^4-u0^4)/4))
```

T stays constant during that leg. Compute intervals sequentially with each actual distance and cumulative utilization; no double-counted liquidity. Fix F per leg at admission. Use exact rational ceiling once per leg; bounded fixed-point intervals are allowed only if ambiguous ceilings are resolved exactly. A positive admitted leg has positive full-term raw Yield; partial subsequent billing may add zero. Dust effective percentage can exceed mathematical curve bounds due to ceiling. Hypothetical average 0-to-100% utilization over TERM is 1.8025% at REF, 1.645% at 1 GRID before rounding; local capacity and actual traversal constrain achievable intervals. Do not display marginal or hypothetical rates as realized/guaranteed Yield.

---

# 9. Settlement — direct locked Quote, Exit first

For each cell and direction, settle principal `x>0` in X36 using balances before the settlement.

```text
xE = min(E, x)
xA = x - xE
xL = xA == 0 ? 0 : floor(xA * WL / (WL + WR))
xR = xA - xL
```

Split gross maturity Quote or net funded repayment Yield `v` as follows.

```text
vE = floor(v * xE / x)
vA = v - vE
vL = xA == 0 ? 0 : floor(vA * xL / xA)
vR = vA - vL
```

Use full-precision multiplication and division. On Repay, retire `xE` into FIFO principal credit and return `xL` and `xR` to their source Available balances. Fund frozen ticket Yield and the Range and Limit Yield accounts from the corresponding net Yield allocations. Release exact gross locked Quote to the renter. At maturity, charge conversion fees on the three gross Quote allocations, fund FIFO Quote principal, fund Limit Proceeds before depleting Limit principal and reinvest Range net Quote. No Yield is newly funded at maturity.

Decrement gross Working by `x`, pending by `xE`, Limit Working by `xL` and locked Quote by the exact gross release. Working is pooled across Rents and settlement uses current ownership balances. The deterministic remainders preserve conservation without tracking ownership in each Rent leg.

---

# 10. Exit — FIFO principal funding, no global flag

Limit and Range Exit requests share chronological priority in each direction. Funding advances by principal units without iterating owners or tickets. This prevents later requests from diluting earlier deadlines. Each cell/direction has monotonic cumulative X36 coordinates issued I and funded F, with E=I-F. A positive new pending amount w reserves `[I,I+w)` then advances I. Each ticket retains owner, Market/cell/direction, original domain and generation, interval, processed coordinate initialized to start, exact request+TERM deadline, frozen age and cumulative processed vested/forfeited Yield. Immediate Available credit needs no ticket; one burn creates at most one per direction. Repeated partial burns can create new intervals; they must not jump older unrelated requests. Tickets are internal records of the original Provide account.

When settlement funds e>0, append one record covering `[l,r)` where l=F and r=F+e, with cumulative net Asset principal, Quote and Yield endpoints. Advance F. Funding cost is independent of ticket count, owner count and ledger length (apart from ordinary cell accounting). A claimant never needs another claimant to process a ticket first. No per-owner cash history or duplicate ledger.

For a funded principal coordinate z, locate its record and interpolate each stream:

```text
prefix(z) = priorCumulative + floor(eventAmount * (z-l)/(r-l))
fundedThrough = clamp(F, ticket.start, ticket.end)
newFunding = prefix(max(ticket.processed, fundedThrough)) - prefix(ticket.processed)
```

Define prefix(0)=0; skip nonexistent/unfunded deltas. Adjacent claims telescope including residuals. Advance processed only for newly credited funding. Crystallize principal in the provider's shared two-token funded principal credits, and Yield under §5.2 in shared vested credit and forfeiture. Processed denotes credited FIFO funding, **not cash withdrawn**. A fully processed ticket can leave unpaid pooled principal/Yield; claims may debit already credited balances without selecting tickets. Do not attribute actual payout per ticket. Whole-unit rounding and token masks apply to pooled credits (§5.3). Unfunded principal per ticket is `end-fundedThrough` in original Asset denomination, not an assurance of final payout token. Funded but unprocessed amounts are distinct from previously credited amounts and must not be double-counted.

## 10.1 Seven-day deadline argument

After synchronization at an accepted Exit request, the outstanding old W is at least all pending E including that request. Every old Rent expires by request+TERM or extinguishes earlier via Repay or actual Renew settlement. Each extinguishment funds the oldest pending principal first. Later Rent cannot decrease funded principal; later Exit appends behind the old prefix. Therefore old principal alone suffices to fund that prefix by its deadline, even with subsequent activity. Renew cannot simply extend old maturity. Quote is physically backed already; a claimant can materialize due funding locally and claim in one or more transactions. Guarantee concerns funded principal entitlement, not transaction inclusion, automatic transfers, market value or behavior of incompatible tokens. Yield vesting never delays principal.

Micro Exits create only their own pending principal. They do not halt other providers' Rent or settlement; no blanket local/global flag. A particular replacement Rent may fail because old settlement funds Exit first. A spammer increases its own discovery/claim history; other claimants do not iterate it.

## 10.2 Indexer-free FIFO lookup — one canonical bounded search

Authoritative cumulative funding records are accessible by cell/direction and ordinal. Locate the first endpoint r>=z using bounded lower-bound search, with predecessor l and l<z<=r. Calculate the incremental prefix against the stored processed coordinate; no trusted caller-supplied record hints or event reconstruction. Lookup O(log N) per selected ticket, N funding records. Funding itself never walks tickets. Synchronize relevant cell before mutating claims; read-only previews distinguish materialized from due settlement. Caller may select a single ticket or bounded batch. Do not require scanning all historical references to execute a claim. Counter width, interpolation arithmetic and history gas must be proven for supported runtime.

---

# 11. Repay and Yield rounding

Before exact maturity, owner returns an explicit positive amount no greater than remaining Asset. Consume the stored leg order from the first outstanding leg; advance cursor past fully repaid legs. Keep constant-size aggregate remaining Asset/Quote and liveness. A partial head remains the head; no copy/scan/delete of complete history to repay a small amount. A single positive raw unit or one head leg must be independently repayable. Full repayment clears exact residuals; partitioning can change intermediate refunds.

For remaining raw leg Asset A, Quote Q and returned x<=A:

```text
releasedQuote = floor(Q*x/A)
A -= x
Q -= releasedQuote
```

Subtract exact live maturity sums. For initial principal A0, fixed full-term Yield F0, accumulate billable exposure B and cumulative gross charged G:

```text
elapsed = min(TERM, max(1, now-start))
B += x * elapsed
Gnew = ceil(F0 * B / (A0 * TERM))
grossYield = Gnew - Gcharged
Gcharged = Gnew
```

Elapsed is exact seconds, not daily buckets. Repay allowed only before end. Splits at equal elapsed time preserve cumulative gross Yield per leg; later increments may be zero. No refund of prior funded Yield. For one action, total gross Yield across touched legs determines fee `floor(totalGrossYield/100)`. Allocate fee over legs by differences of cumulative proportional floors; net each leg by its share without charging more than gross. Fee is per-action, not cumulative lifetime; split actions can change fee-floor results. Validate caller max accrued Yield and exact transfer. Each leg allocates actual net funded Yield to pending Exit, Limit and Range under §9; maturity extinguishes remaining principal with no unpaid Yield obligation. Renew uses same billing of the selected old amount.

---

# 12. Renew — atomic Repay + Rent helper

Optional owner-authorized composition, not a right to continued rental or a maturity extension. Require oldStart < now < oldEnd and positive amount <= remaining Asset. Settle selected old principal and elapsed Yield, including FIFO funding and removal of its exact live maturity sums. Then rent **exactly** that amount in the same Market/direction at fresh limits, current initialized REF, post-settlement local capacity and global integrated Yield. Replacement receives new monotonic ID and start/end now/now+TERM. Old ID retains unrenewed remainder, cursor and original end; full Renew makes it non-live. Partial Renew refers to selected old principal, never partial replacement fill.

Net matching Asset principal and the two Quote transfers; renter pays accrued gross Yield and additional Quote, if required, or receives excess Quote. Enforce separate old accrued Yield, new full-term Yield, gross Quote and net additional Quote bounds plus deadline. No additional renewal fee. If replacement capacity or any check fails, the entire operation rolls back including old settlement, registration and transfers. No grandfathering, special priority, grace period or automatic Renew. Repay and new Rent independently remain available.

---

# 13. Custody and numeric safety

For each token, across all Markets, use disjoint X36 physical liability buckets:

```text
L = Available + LockedQuote + funded Active Yield
    + funded Exit principal and Yield + Limit proceeds
    + other distinct backed residual credits
B = actual token balance * UNIT
outside Flash: B = L + surplus, surplus >= 0
```

Working, shares, pending E, time sums, coordinates, checkpoints and discovery references describe rights, not additional custody. Unconditional credit belongs to one bucket only. Unprocessed net-funded Exit Yield remains backed until forfeiture is processed. Fees, forfeitures and donations are surplus; donations never mint shares. Fractions stay backed and cannot also be surplus. No aggregate liability flooring before backing check.

The reference token-wide numeric admission bound is `L + 2*grossWorkingX36 <= MAX_ACCOUNTING_AMOUNT*UNIT`. Every live raw Asset unit may return at most one principal and one incremental gross Yield unit (F0<=A0). Settlement consumes reserved headroom; expiry reallocates already locked Quote. Existing Repay, expiry, Exit and claims must not require new admission. Headroom is shared across every Market using the token. Activity or ordinary demand in one pair can deny new obligations in unrelated pairs by consuming headroom. Exposure depends on raw-unit supply, decimals, available capital and inventory, and repeated settlement. For a token with `d` decimals, the nominal cap is `10^(30-d)` whole tokens. Release requires explicit owner acceptance of this availability limitation or a redesigned accounting boundary and independent review. Check all arithmetic and bounds before accepting new obligations, including lifetime counters, exposure, prices, products, fees, share and gain envelopes. No settlement-time overflow as a rejection path for accepted rights. For Rent previews, compare hypothetical raw increases to remaining scaled headroom divided by UNIT before multiplying. For Swap, the admitted gross Quote bound permits scaling and allocation in X36. Distinguish user limits from numeric admission.

Token-local backing and observable exact transfer checks apply to tokens transferred or newly exposed. Internal reclassification conserves or reduces liabilities and need not query tokens. Support independent healthy-token claims, even when the other token fails. A selected two-token payout reverts atomically on failure. Incompatible, malicious, rebasing or privileged tokens can impair affected positions; exact checks cannot guarantee arbitrary token behavior. The guarantee assumes truthful balances and no uncontrolled external debits of conforming-token custody. No cross-token surplus or unauthorized claim, admin rescue or sweep of liabilities. Flash is the sole temporary credit exception (§15.1).

---

# 14. Fees and economic policy

| Operation | Fee | Basis |
| --- | ---: | --- |
| Swap taker | 0.1% (10 bps) | Gross Asset per fill |
| Limit conversion | 0.1% (10 bps) | Gross Quote allocated to Limit per Swap fill or aggregate maturity |
| Range conversion | 0.01% (1 bp) | Gross Quote allocated to Range per Swap fill or aggregate maturity |
| Exit conversion at maturity | 0.1% (10 bps) | Gross Quote allocated to Exit per aggregate maturity |
| Yield (Repay/Renew) | 1% (100 bps) | Actually funded gross Asset Yield per action, deducted from maker proceeds |
| Flash | 0.01% (1 bp) | Accessed raw token amount |
| Rent, Provide, Exit, Withdraw, Collect, sync, fund | 0 | No protocol fee |
| Renew | 0 additional | Ordinary funded Yield fee only |

Fees round down in raw units. Swap taker fee is `floor(grossAssetRaw/1000)` once per fill. Each conversion domain pays `floor(domainGrossQuoteX36 * feeBps / (UNIT * BPS))` on its gross allocation. Deduct that raw fee times UNIT. Funded Yield fees follow §11. Flash fee is `floor(amountRaw/10000)`. Principal claims and released renter Quote carry no additional fee. Partitioning can change fee floors. Fees and explicit forfeitures accrue to surplus. Fee collection transfers backed whole-raw surplus to the immutable destination outside Flash.

At one GRID, Range maker completed round-trip factor `1.0001^100*(1-0.0001)^2` is approximately +0.9848% in starting token before rounding/costs. It is contractual spread, not guaranteed profit. Rent maturity conversion fee is protocol revenue, not maker compensation.

Range Provide and Exit can indirectly redistribute existing two-token inventory without a protocol conversion fee. This behavior is retained. Include its economic effects alongside swap fees, Rent and maturity choices in the release evaluation.

## 14.1 Economic validation — release gate (open)

Maker-selected Limit and Range are intended products. Rent can use waiting liquidity and generate Yield, but can block trades or alter conversion outcomes. For one Asset and contractual Quote K, a rational renter able to source Asset repays at last opportunity when `(1+y_t)*S_t < K`, ignoring other costs. Fully vested maker receives `(1+0.99*y_t)*S_t` on Repay or `(1-f_m)*K` at maturity, ignoring rounding (`f_m` 0.0001 Range, 0.001 Limit or Exit). Early Repay is possible. Locked Quote is recoverable on Repay, not guaranteed compensation. Comparison to immediate Swap at distant K is conditional on actual executable depth.

Open evidence: same-price fee-free Rent vs Swap, intentional maturity, blocked grid fills, thin/one-sided or stale REF, temporary capital depressing global utilization, selective sync, JIT Yield dilution, late entry sharing Working conversion, repeated capacity changes and Renew failures. In an ordinary two-sided cell with REF at bid, same-cell ask is one GRID away and may be both best Swap and Rent-eligible (10% Working target); no manipulation is needed. Directional REF and vesting do not eliminate these economic effects. No upfront premium, weighted utilization or other new economic policy is authorized.

Before release predeclare representative pairs, price paths, volatility, demand, repayment/adverse-selection and actual utility-driven renter assumptions, fees/rounding/slippage/gas and capital costs. Compare matched Limit and multi-cycle Range with/without Rent; report Hold as exposure benchmark, not a universal outperformance requirement. Include both directions, repeated/split actions and realistic execution depth. Report net token and common-numeraire returns, drawdown, blocked fills, utilization, maker retention and protocol revenue. If incremental activity must offset modeled loss L at positive net contribution c per unit, break-even volume is L/c (none finite if c<=0 and L>0). Avoid double-counting fills. Set maker-return/risk budgets and obtain explicit owner signoff. No pass mark or completed economic review is asserted.

---

# 15. Execution, interfaces and periphery

**Synchronize · Calculate · Aggregate · Validate · Execute · Account.** Equivalent safe sequencing is acceptable. All actions enforce authenticated ownership, exact transfers, input/output bounds, deadlines, price and maturity rules, and atomic rollback. No arbitrary callbacks in ordinary financial operations. Action guards cover all mutating operations, including sync, withdrawal and surplus collection. Composition must not bypass validation. No trust in intermediate state as final. Owner can direct payouts to an authorized recipient; a cell-designated Exit recipient can only Withdraw to itself, never Collect on behalf of owner. Claims select token0, token1 or both, and explicit local ticket and ownership references. Unselected minimums must be zero. Permissionless sync cannot redirect funds. Partial Repay retains ID, Renew creates a new one. Events may describe actual actions and aggregate maturities, not authoritative ownership discovery.

## 15.1 Native Flash — physical custody

Native Flash accesses backed physical token balance, including Available, Locked Quote, funded credits and surplus; not Working Asset outside custody. No reclassification, new shares, persistent debt or maturity/vesting change. Require strict entry backing, positive amount within actual custody, representable exact repayment, authenticated initiator, explicit callback and recipient. Caller is payer; arbitrary payer nomination cannot spend others' allowances.

```text
outside Flash: B >= L for each token
inside Flash:  B + originalFlashPrincipal*UNIT >= L for Flash token
               B >= L for every other token
```

Single isolated context. Controlled ordinary separately guarded operations may execute between Flash transfers, subject to all normal checks. No nested Flash, fee collection or reentry into a partially executed action. Actual payouts require physical balance. Require explicit exact principal-plus-fee receipt distinct from ordinary action transfers; neither start nor end balance alone proves repayment when liabilities change. Clear context and verify strict final backing. Each action checks its own affected tokens; no global affected-token enumeration. Atomic failure reverts all state, references and transfers. No persistent deficit.

## 15.2 Unified approvals, Fund and Multicall

Core is the canonical protocol-facing spender. Fund is an authenticated caller-to-recipient transfer using Core allowance, not a deposit, repayment or delegated approval. Unaccounted direct transfers to Core are surplus. Multicall composes calls atomically with the same authenticated caller and ordered results; no arbitrary delegatecall target or forged identity. A wallet and its managed account own independent balances and approvals; external venues use their own approvals. Lens and generic strategy periphery do not require direct user token allowances.

## 15.3 YieldLens — authoritative read helpers

Lens is read-only and optional, with no custody or settlement dependency. Expose Market and materialized book/cell state, local Rent capacity and due flags, bounded Range/provider and owner-reference reads, exact materialized Available/Working/Exit principal, generation state, Limit proceeds, funded and eligible Yield, selected claim previews, ticket deltas, constant-size order header and paginated legs. Expose token-wide accounting headroom and read previews. Book continuation and owner-page semantics must be explicit; no mandatory full history aggregation. Read at a common state/block where appropriate. Separate materialized versus projected values, requested trade limits and accounting admission (Unknown/Pass/Fail). Due settlement can make a preview unknown or differ from execution. Simulate the intended actual action at the actual owner before signing. No guarantee of execution, token behavior or gas fit. Direct Core recovery remains available without Lens or indexer.

## 15.4 YieldFlash — authorized strategy execution

Generic strategy execution and Lens are the only protocol periphery roles. No dedicated financial Range, Multiply or Resolver contract. On EVM use verified Safe-based accounts and YieldFlash. Account owns positions, balances and allowances. Plans bind chain/deployment, account, deadline, exact calls and optional Flash; final relevant balance assertions occur after repayment. Metadata is optional, account-scoped and confers no authority. Authenticated callback and plan, explicit return policy, no arbitrary administrative or delegatecall powers, all failures atomic. No arbitrary action/assertion/metadata count cap beyond actual resources. Chain-specific authority, return semantics and infrastructure checks are in Ethereum/Solana specs.

## 15.5 Product compositions

Limit converts at the selected price with withdrawable proceeds and rental Yield while waiting. Range reinvests conversions within each selected cell for grid trading and rental Yield. Rerange exits selected old cells, claims actual funded balances and provides new liquidity with explicit authorization; pending Exit remains associated with original accounts. Multiply composes authorized funding, Flash, Rent/Repay and external execution; no fixed leverage or liquidation trigger in Core. Resolver is optional profitable atomic price-difference execution infrastructure. Neither changes financial rules or is needed for direct operations. Product-level account isolation and discovery are product/SDK requirements.

---

# 16. Invariants and release acceptance

Immutable release requires independent security and economic review, approved target-chain runtime/infrastructure, production build and current SDK/product integration. A source change, test file, passing prior run or predicted address is not proof of readiness. Required evidence includes exact-rational differential tests, randomized accounting, worst-case individually executable settlement and actual gas/size limits. No unapproved economic changes.

## 16.1 FIFO and vesting

Verify immediate Available credit, deadline under interleaved requests/new Rents, exact frozen fractions (2/7 and 1/7 examples), cumulative claim splits, zero-share/re-entry, early/fully vested Active Collect and same-timestamp guard, unrelated-token claims, maturity-only conversion, Renew funding FIFO, many micro tickets and long funding history. Process a ticket with one payout token selected and later recover remaining pooled credits without the ticket; no double debit or cash attribution. Funding never depends on earlier claimants.

## 16.2 Unified Execution and approvals

Verify Fund and composed actions spend only authenticated balances, exact Flash repayment amid liability changes, cross-market and claim composition, callbacks/reentrancy and nested Flash rejection, fee collection lock, late failure rollback including discovery references, token behavior and minimum final balances. No metadata or arbitrary account argument grants spending authority.

## 16.3 Topology and indexer independence

Verify native Limit and Range and direct wallet/account settlement, optional Lens/strategy execution, version isolation. With event indexing and centralized execution disabled, discover known token-pair Markets, enumerate Provide and Rent positions and local tickets, recover zero-share claims and execute every supported workflow. Discovery uniqueness, stable pagination, failed actions and Renew replacement IDs must be tested. Managed account discovery must be independently demonstrated for enabled product routes.

## 16.4 Authorized strategy accounts

Verify pinned account infrastructure, owners/threshold/module and guard rules, chain/deployment binding, callback authentication, correct return policy, actual strategy asset flows, nonce/replay behavior, post-repayment assertions and rollback. Direct authorized recovery remains possible when strategy module/service is disabled. Preserve legacy access without forced migration.

## 16.5 Fees, price priority and numeric accounting

Verify per-fill taker and Limit/Range conversion fees, aggregate maturity domain fees, action-level Yield fees and partition sensitivity; exact-output fee plateaus including depths 999/1000/1001, both directions, opposite-side REF price improvement, bounds and wrong-direction dust PoCs; first/zero REF, extreme ticks and next invalid boundary, dust and opposite conversion. Verify capacity curve at 0/1/2/5/10+ GRID, inward order, no new Rent above changed capacity, actual integral ceiling and cumulative exposure/Quote conservation. Validate Range's separate floors, Limit's exact Exit split and materialized vs simulated claims, admission vs requested limits and extreme hypothetical preview overflow. Prove Range share, Limit scale and gain, time, FIFO and backing envelopes. Verify sorted ticket selections and issued-ID errors.

## 16.6 Limit and Range accounting

| Invariant | Required evidence |
| --- | --- |
| L01–L02 | Limit conversions credit claimable principal. Claims leave unconverted principal intact. |
| L03–L04 | Completed claims are isolated from later generations. New Limit principal receives no past proceeds or Yield. |
| L05–L07 | Range reinvests. Attributed ownership balances do not exceed aggregate principal; numerical residuals remain backed. Settlement conserves principal, Quote and funded Yield across domains. |
| L08–L09 | Both ownership modes share FIFO priority, Rent capacity and utilization. |
| L10–L11 | Custody backs every credit and residual. Natural completion preserves earned Yield and cumulative vesting. |
| L12 | Execution never scans providers or historical generations. |

Test partial conversion and continued Rent, full conversion and re-entry, delegated principal-only claims, both Asset directions, late mint checkpoints and overlapping FIFO Exits in mixed ownership. Verify independent stateful accounting and wide proceeds indices under admitted amounts.

## 16.7 Execution resources and release evidence

Benchmark common and worst reachable Provide/Swap/Rent batches (including 1/4/8/16/64 cells where supported), sparse/dense traversal, first/repeated discovery registration, equal-size pages at early/late offsets, one-leg Repay/Renew after long history, long FIFO search, due maturities and Flash. Demonstrate settlement with one cell/ticket/partial leg within target transaction limits. Do not impose obsolete arbitrary count caps or alter compiler settings to hide regressions. Run current contract, ABI, SDK/product, agent/infra and deployment verification. Rerun audit PoCs, record remaining issues and explicitly approve §14.1 before irreversible deployment. Actual commands and measurements belong to implementation evidence, not this normative specification.
