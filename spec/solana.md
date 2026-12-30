# yld.cx — Yield Orders Protocol

**Solana / Anchor Implementation Specification**  
**Version:** 0.7  
**Depends on:** [protocol.md](protocol.md)

---

# 1. Scope and parity

Implement immutable, permissionless Liquidity Rental Markets with Unified Liquidity using Rust, Anchor, native Solana programs, SPL token vaults, PDAs and atomic instruction composition. Cross-chain parity means equivalent economic outcomes, fees, precision, timing, ownership, authorization and settlement rights for mutually admitted inputs. It does not require EVM storage layout, CREATE3, Solidity ABI, Safe, or identical computational limits. Do not introduce chain-specific economic policy without explicit approval. No oracle, mutable fee governance, LTV, health factor, price liquidation, mandatory indexer or global settlement cursor. Production requires independently reviewed program identity, immutable configuration and removal of upgrade authority under the approved release process.

The EVM implementation is the reference for economic parity. This specification defines the Solana implementation target; the program ABI, account layout and numeric bounds must be independently designed, benchmarked and reviewed before implementation is considered final. A stricter local mathematical admission limit is permissible only if accepted rights remain settleable and common inputs produce identical economic results. Solana transactions and state are independent of all EVM deployments. No Solana v0.7 implementation or deployment is claimed.

**Unrestricted execution. Incremental settlement. Only executable liquidity.** Do not copy obsolete EVM cell, fill, leg, candidate or batch count caps. Actual Solana account, message, compute and storage bounds still apply. Design storage and instructions so accepted positions can be managed incrementally without requiring all their accounts in one settlement transaction.

---

# 2. Immutable economics

| Parameter | Canonical value |
| --- | --- |
| Price grid | 100 ticks, price `1.0001^tick` in raw units |
| Boundaries | -690800 to +690800, 13,816 cells |
| Time grid / term | 86400 seconds / 604800 seconds exactly; global constants |
| Distance scale | 1000 raw ticks (10 grid steps) |
| Rent marginal daily Yield | 1–100 bps, cubic utilization; integrated over actual fills, discounted by distance |
| Accounting | X36 (`UNIT=INDEX_SCALE=1e36`), `SHARE_UNIT=1e18`, max shares 1e48 per cell |
| EVM admission reference | `liabilityX36 + 2*workingX36 <= 1e30*UNIT` per token |
| Fees | Swap taker 10 bps; Active conversion 1 bp; Exit conversion 10 bps; funded Yield 100 bps; Flash 1 bp; no upfront Rent or extra Renew fee |

Use exact integer rounding described in the canonical specification. Native SPL raw amounts are u64; the X36 accounting and cumulative coordinates must use checked wide arithmetic. Do not lower internal precision to fit u128/u256 without proof of equivalent results. Establish static bounds for signed Clock time, exposure, accumulators, tree sums, index/checkpoint deltas, share multiplication, fees and vault liabilities. Compare against exact-rational vectors and the v0.7 EVM implementation at extreme common inputs. Keep exact TERM even if slot/block time varies; use program-validated Unix seconds, not an assumed slot cadence. Fail invalid time before admission rather than compromise existing settlement.

The canonical symmetric price domain makes both boundaries of every cell mathematically executable for one raw unit under the EVM cap. SPL amount representation is narrower; the Solana design must prove its admitted price domain and amounts are executable in both directions, including proceeds produced by internal Swap and maturity. If a stricter symmetric domain or other numeric admission restriction is necessary, specify its exact derivation and obtain parity review before enabling it. No permanently unexecutable inventory should be admitted merely to influence utilization. Actual whole-unit depth and current numeric headroom still constrain individual fills; do not confuse price-domain validity with a guarantee of a fill.

---

# 3. Market, cells and accounts

Design canonical mint ordering by deterministic public-key bytes. One Market per unordered pair of distinct admitted mints, independent of user/display orientation. Direction 0 delivers mint0, direction 1 delivers mint1. A cell represents `[lower, lower+100]` with two-sided principal and one ownership supply. Direction 0 executes at the upper ask, direction 1 at the reciprocal of the lower bid. REF has an explicit initialized bit; initialize at the first successful Swap fill. On subsequent fills direction 0 takes `max(refTick, executionTick)` and direction 1 takes `min(refTick, executionTick)`. Opposite-side price improvement is executable but cannot move REF against the trade direction. No other operation changes REF. Rent/Renew require initialized REF. Use materialized bitmap discovery in global best-price order for Swap and inward traversal from caller absolute target toward REF for Rent. Rent at REF or on the wrong side has zero capacity; the first aligned positive distance is one GRID. No explicit user duration/spacing configuration or dynamic price segment graph.

Required logical state (PDA separation, account sizing and seeds to be finalized in a Solana implementation spec):

| State | Required content |
| --- | --- |
| Program configuration | Immutable version, fixed fee destination and program identity; no mutable economics or trusted executor |
| Market | Ordered mints, reference tick/flag, directional Available and Active Working totals, finite discovery bitmap |
| Cell | Both directional inventories, shares, gain indexes, pending Exit, due-maturity index references, FIFO funding totals |
| Provider-cell | Owner, shares, checkpoints, remainder, funded/vested credits, timestamp, principal credits, Exit recipient |
| Rent order header | Owner, market, direction, exact start/end, cursor, total remaining Asset/Quote, leg count; liveness derived from time and remaining principal |
| Rent legs | Ordered addressable records with cell, original and remaining principal, locked Quote, fixed full-term Yield and cumulative exposure/charge; independently loadable by index or validated page |
| Exit ticket | Owner, cell, direction, FIFO start/end/processed coordinates, frozen age and cumulative vesting processing |
| Time index | Sparse exact-second aggregate Asset/Quote maturity sums with bounded updates and reusable epochs |
| FIFO records | Cumulative principal, Quote and net Yield endpoints, searchable without caller-trusted record hints |
| Vault liability | Exact backing of Available, Locked Quote, funded Yield and funded Exit; per-mint working admission bound |

PDA derivation, account type, owner program, mint, vault authority, direction, cell, rent/ticket owner and writable/signing privileges MUST be validated. Never trust arbitrary remaining accounts, client-computed settlement values, missing due accounts or caller-provided FIFO search results. The owner may be a supported wallet or explicitly authorized program account; no forced custody in a strategy program. Range is a set of provider-cell accounts, not transferable liquidity receipt tokens. Funding records and funded claims remain reachable after full Exit. Optional closure of resolved order or empty accounts must preserve monotonic identity and every remaining entitlement. Account rent deposits and their refund policy are not protocol Yield/fees; specify and disclose who pays and who receives any reclaimed lamports. Never require an unrelated user's signature, account close or payment for accepted principal settlement.

---

# 4. Custody and tokens

Use program-controlled SPL vaults with explicit mint and token program identity. Choose a custody granularity that preserves the canonical token-local backing and native Flash semantics; do not double-count Quote locked in orders as Available. No unilateral rescue or arbitrary sweep of liabilities. Verify real pre/post token balance deltas for economic transfers, reject incompatible mint or transfer behavior, and ensure healthy-token claims can progress without touching an unrelated failing token. Token-2022 support requires explicit analysis of extensions, transfer hooks, transfer fees, freeze/close authorities, delegates, rebasing or other behavior; do not automatically enable an extension based solely on mint existence. Any restrictions needed for the Solana token model must be documented as compatibility requirements, not an arbitrary governance allowlist. Exact checks cannot make every token safe.

Permissionless fee collection transfers only backed whole-unit surplus to the immutable fee destination. Direct donations do not create shares. `fund` equivalent, if needed, is a caller-authorized transfer to an explicit recipient, with no economic ownership credit. Wrapped SOL represents native SOL where token semantics are required. No cross-chain vault or bridging assumption.

---

# 5. Instruction semantics

Instruction names below are logical targets; final signatures and account bundles require a dedicated implementation design.

| Instruction | Required semantics |
| --- | --- |
| Create Market | Canonical unordered mint identity; no liquidity or REF initialization |
| Provide | Consecutive explicit cell allocations within the executable domain, minimum shares, deterministic mint ordering, shared ownership and vesting reset |
| Swap | Global best materialized price first; exact-input/exact-net-output protection, explicit partial authorization, fees and directional REF; no REF cutoff or skip over better materialized prices outside the authorized interval |
| Rent | Far-to-near within absolute limits, capacity and integrated Yield; transfer full Asset and physically lock full Quote; no fixed economic leg/candidate cap |
| Repay | Before exact end, explicit partial/full amount in stored leg order from cursor; cumulative elapsed Yield, action-level fee and proportional Quote release; update header totals without a full-order scan |
| Renew | Atomically settle an explicit amount of old remaining principal and rent exactly that amount with fresh limits; net transfers, new order ID and exact new term; old remainder retains original term; no partial replacement fill |
| Exit | Owner share burn in one cell; immediate funded credit plus FIFO pending tickets; frozen age; minimum share balance and same-timestamp guard |
| Withdraw | Owner or cell-designated recipient only under canonical payout rules; funded principal independent of vesting, token-selective and incrementally executable claims |
| Collect | Owner-authorized funded/eligible Yield; optional Active and principal; shared clock behavior and token-selective claims |
| Sync | Permissionless local maturity aggregation; Exit first, then Active opposite inventory; no global cursor |
| Set Exit recipient | Owner sets/revokes cell-scoped delegate; delegate may only withdraw to itself |
| Flash | Atomic access to physical custody, exact repayment and fee, authenticated composition, strict backing; no persistent credit |
| Collect fees | Permissionless transfer of backed surplus to fixed fee destination |

All relevant instructions enforce absolute price/output/input/Yield limits and deadlines. Exact semantics, floor scopes (including intermediate exact-output full-depth consumption and action-level Yield fees), first mint, minimum shares, same-timestamp Exit protection, vesting reset and forfeiture, cumulative FIFO prefix allocation and stale order behavior are defined in `protocol.md`. No individual renter Close is required: order liveness ends at exact maturity and aggregate settlement allocates locked Quote. Expired retained balances are historical; no redeemable Quote remains. No one-shot Limit, Regular/Linked mode or per-Range transfer receipt. Exit funding deadline is request + TERM, independent of other owners. Keep Active and pending Exit accounting separate, and never allow new rents on exited shares. Guarantee requires materializable funding, not an unsolicited payout or guaranteed transfer of a frozen token.

Repay must accept a positive amount touching only the first outstanding leg or a bounded prefix. Do not deserialize/copy/delete all leg accounts or iterate over previously repaid legs. Maintain constant-size remaining balances and cursor, with validated forward progress. Full repayment releases exact residual Quote; cumulative per-leg exposure and fee-floor scope match the canonical rules. Renew requires `now > oldStart` and `now < oldEnd`; it processes only the selected amount, actually settles old FIFO/time-tree entries, opens a new order with fresh limits and new ID, and atomically nets transfers. Insufficient replacement depth must revert the entire selected renewal. No in-place maturity extension, or mandatory whole-order Renew. Link old and new IDs in lifecycle events. Partial Renew is not a partial replacement fill.

---

# 6. Execution, atomic composition and discovery

Solana account limits, writable contention, compute units and transaction size may require account paging, smaller requested transaction amounts or a different sparse index layout. The program validates the actual traversal path and due prefix against authoritative state; a stale/incomplete account bundle must fail safely and be rebuilt, not skip mandatory accounting. Caller-provided records are untrusted; if account-based binary search is used, prove membership and endpoints or provide another authoritative bounded lookup with the same allocation. Do not impose a protocol-wide crank or external service as a prerequisite for settlement.

Distinguish immutable numeric/account-layout bounds from arbitrary application batching constants. Use SDK-selected account bundles and explicit limits; no hidden fill-count truncation. For atomic Swap/Rent, fail insufficient transaction resources rather than falsely reporting a complete fill or silently changing priority; exact output must complete, exact-input/Rent partial execution must be explicitly authorized and satisfy economic limits. A multi-transaction strategy is a series of independent actions with fresh state and bounds, not a guaranteed atomic fill at the original price. Prove an accepted cell/ticket/leg can settle under worst permitted account and compute bounds; support a single-cell/ticket/leg (or partial leg) fallback. Admission must not create persistent positions whose settlement requires assembling the entire order or deleting all prior accounts. TimeGrid maturity synchronization remains independent of the number of matured orders and other cells.

Use native transaction composition for multiple authorized actions. Flash is only supported after a design proves temporary principal credit, authenticated repayment and final backing under Solana transaction/CPI restrictions. If equivalent Flash cannot be implemented safely, mark it unavailable and keep Flash-dependent strategies disabled until approved parity is achieved; do not weaken backing or silently change fee/economic semantics. Safe/YieldFlash and EVM return-data policies are EVM-specific. Multiply/Resolver may use audited Solana-native authorized composition only after parity validation. Validate downstream CPI success and required token/balance outcomes, including final post-repayment checks, rather than treating invocation success alone as economic completion. No product-specific custody contract is required for direct Provide/Swap/Rent/claims.

The adapter provides onchain Market/cell/provider/order/ticket reads, constant-size order header and paginated legs, caller-sized materialized previews with explicit due flags, and separate requested-limit and numeric-admission status. A preview may be Unknown if due settlement/account projections are incomplete. Simulate the exact instruction set with the actual signers and account list. Expose required account creation/closure costs, fees, changed account bundles and explicit limits. Discovery can use RPC account scans or optional indexer, but settlement does not depend on either a proprietary service or market listing. Maintain deployment-local IDs, balances and state.

---

# 7. Required evidence and release

Before a Solana implementation can be released, publish the exact program ABI/IDL, account schemas/seeds, token compatibility, authority model, deployment/version evidence and numeric/account/compute bounds. Differential-test both directions against v0.7 reference vectors, including ticks at supported extremes, one-unit Quote admission and opposite conversion, raw-unit rounding, first mint and share caps, integrated Rent Yield exact fallback equivalence, partial/full incremental Repay across fragmented orders, partial/full Renew atomicity and ID linkage, fee scopes, directional REF and residual thin-market manipulation, dust and price-bound behavior, unavailable capacity, FIFO order and frozen vesting, same-second operations, prior claims after zero shares, lazy maturity and long history, healthy-token isolation and adversarial account substitution. Verify Flash and strategy security only if implemented. Measure common and worst-case transactions under actual target runtime limits, including single-leg settlement with a long order history. Independent security and economic approval are required before immutable deployment. The canonical economic release gate remains open, including JIT Yield dilution, late entry into Working, Rent-vs-Swap substitution and residual REF manipulation; this document does not approve economic changes or certify implementation parity.
