# yld.cx — Yield Orders Protocol

**Solana / Anchor Implementation Specification**  
**Version:** 0.7  
**Depends on:** [protocol.md](protocol.md)

---

# 1. Scope and parity

Implement immutable, permissionless Liquidity Rental Markets using Rust, Anchor, native Solana programs, SPL token vaults, PDAs and atomic instruction composition. Cross-chain parity means equivalent economic outcomes, fees, precision, timing, ownership, authorization and settlement rights for mutually admitted inputs. It does not mean identical EVM storage, CREATE3, Solidity ABI, Safe or compute limits. No chain-specific economic policy without explicit review. No oracle, mutable fee governance, LTV, health factor, price-triggered liquidation, mandatory indexer or global settlement cursor. Production requires verified program identity, immutable configuration and removal of upgrade authority under the approved release process.

The EVM implementation is the economic parity reference. Solana account layout, seeds, IDL, token compatibility and numeric/account/compute bounds require their own design, proof and review. Stricter mathematical admission may be needed for native representations; accepted rights must remain settleable and common inputs must agree economically. State and liquidity are independent of EVM. This is a target specification, not a claim that Solana v0.7 is implemented or deployed.

**Unrestricted execution. Incremental settlement. Only executable liquidity.** No arbitrary protocol-wide cell, fill, leg or batch cap copied from EVM. Actual transaction message, account, compute and storage bounds apply; no accepted position may require all historical accounts for settlement.

---

# 2. Immutable economics

Inherit canonical constants, exact rounding and formulas from [protocol.md](protocol.md). For parity: GRID=100 ticks at `1.0001^tick` in raw units; EVM reference boundaries ±690800; TIME_GRID=86400 seconds and TERM=604800 seconds exactly; distance scale 1000 raw ticks; cubic utilization integrated per leg with distance discount and 1–100 bps/day marginal rate. Use X36 with INDEX_SCALE=UNIT=10^36, SHARE_UNIT=10^18 and a Range-only share cap of 10^48 per cell. Fee and vesting scopes are identical to the canonical protocol. Use canonical Limit, Range and pending Exit conversion fees and the same fixed term and distance curve.

Native SPL raw amounts are u64. Use checked wide X36 arithmetic for Range shares and Yield indices, scalar Limit Product-Sum and cumulative funding; do not lower precision for convenience. Prove signed Clock time, exposure, tree sums, fees, share multiplication, vault liabilities, and every accepted principal/Yield settlement. Use program-validated Unix seconds, not assumed slot cadence. Fail invalid time before admission. EVM reference admission is `liabilityX36 + 2*grossWorkingX36 <= 10^30*UNIT` per token; specify the native equivalent reservation with exact capacity for all prior obligations.

The Solana design must prove the admitted price domain is executable for one raw unit in both directions, including proceeds produced by internal Swap/maturity. Native SPL representation may require a narrower symmetric domain or accounting envelope. Derive and document exact restrictions and obtain parity review before enabling them. Do not admit permanently unexecutable inventory to influence utilization. Actual whole-unit depth and numeric headroom still constrain individual fills. Compare price/Yield/mint/claim rounding to exact rational reference vectors and EVM at extreme common inputs.

---

# 3. Market, cells and accounts

Canonical mint order is deterministic public-key byte order. One Market per unordered pair of distinct admitted mints, independent of display orientation; deterministic Market PDA/address from the known pair is sufficient, no global Market registry. Direction 0 delivers mint0 at upper ask; direction 1 delivers mint1 at reciprocal lower bid. Each cell has one two-sided Range supply and one scalar Limit principal domain per direction, with one shared book and Rent capacity. REF uses explicit initialized bit and canonical directional updates only on actual Swap fills. Swap uses global best materialized price first, Rent inward from absolute caller target. REF and wrong side have zero Rent capacity. Existing settlement is REF-independent.

Required logical state (PDA separation, account layout and seeds are design choices to be finalized independently):

| State | Required content |
| --- | --- |
| Program configuration | Immutable version, fixed fee destination and program identity. |
| Market | Ordered mints, REF/flag, directional Available/Active Working totals, materialized discovery. |
| Cell | Aggregate and Limit Available/Working balances, Range and directional Limit ownership domains, pending Exit and shared time/funding indices. |
| Provide ownership | Owner, cell, domain and generation, Range shares and Yield checkpoints and remainders, or Limit principal snapshots and scaled Yield and Proceeds checkpoints, vesting timestamp and completed status where applicable. |
| Cell claim account | Owner, pooled funded principal and vested Yield, and Exit recipient. |
| Rent header | Owner, Market, direction, exact start/end, cursor, aggregate remaining Asset/Quote and leg count. |
| Rent legs | Ordered addressable cell records, original and remaining principal, locked Quote, fixed term Yield and cumulative exposure/charge. |
| FIFO ticket | Owner, original ownership reference, direction, interval and processed coordinates, frozen age and cumulative vesting processing. |
| Time index | Bounded exact-second aggregate Asset/Quote sums. |
| Funding records | Authoritative cumulative principal, Quote and net Yield endpoints. |
| Vault liability | Exact backing and per-mint settlement admission reservation. |

## Ownership discovery

Provide and Rent positions and their outstanding claims must be discoverable directly by authenticated account identity via standard RPC state reads, including completed Limit generations, providers with zero shares or principal, expired/retained Rents and provider-scoped FIFO tickets. Exit is a state of Provide, not another user-facing position. Use owner-filterable program accounts or bounded owner-scoped pages/PDAs; exact layout is not prescribed. A complete discovery path must avoid unrelated protocol-wide scans and mandatory event indexing. Choose a method with demonstrated bounded reads/continuation under actual RPC and account limits; do not rely on unsupported provider-specific index services. Retain every outstanding entitlement through re-entry and account lifecycle. Avoid duplicate provider references and ensure replacement Rent IDs become discoverable atomically. Resolved account closure is allowed only if no remaining entitlement is lost, monotonic identity and recovery preserved; no other user's closure/signature/payment can be a prerequisite for funding or claims. Financial settlement never traverses owner history.

Validate PDA derivation, account type/owner program, mint, vault authority, direction, cell, Rent/ticket owner, membership and writable/signer privileges. No untrusted remaining account substitution, client-calculated settlement, missing due-prefix account or trusted FIFO hint. Provider may be a wallet or authorized program account. Range is a set of provider-cell accounts, not transferable liquidity receipt. Account rent deposits and refunds are not protocol Yield or fees; disclose payer and reclaimed lamports recipient.

---

# 4. Custody and tokens

Use program-controlled SPL vaults with explicit mint and token-program identity. Choose custody granularity that preserves token-local backing and, if enabled, Flash constraints. Locked Quote is not Available. Validate actual pre/post balance deltas and reject incompatible observable token behavior. Independent healthy-token claims must not require touching unrelated failing token. Token-2022 extensions, fees, transfer hooks, freeze/close authority, delegates, rebasing and other external balance effects need explicit compatibility analysis; mint existence alone proves nothing. Document required compatibility rather than introduce arbitrary governance allowlists. No arbitrary rescue/sweep of user liability.

Permissionless fee collection transfers only backed whole-unit surplus to immutable destination. Donations do not mint shares. Fund equivalent is authenticated transfer to explicit recipient, not a position. Wrapped SOL represents native SOL where token semantics are needed. No cross-chain backing or bridging assumption.

---

# 5. Instruction semantics

Logical operations follow the canonical specification; concrete signatures/account bundles belong to the Solana implementation IDL.

| Instruction | Required behavior |
| --- | --- |
| Create Market | Canonical mint pair, no liquidity or REF initialization. |
| Provide | Consecutive explicit cell allocations with immutable Limit/Range intention, directional minimum ownership in Range shares or Limit X36 principal, unique domain/generation discovery and vesting reset. |
| Swap | Global best materialized price, explicit limits/fill mode, exact net output semantics, fees and directional REF. Allocate each fill proportionally. Limit Quote is claimable proceeds and Range Quote reinvests. |
| Rent | Far-to-near capacity and integrated Yield; full Asset and physically locked full Quote with exact maturity. One aggregate leg per filled cell across modes. |
| Repay | Explicit positive amount before end, touched outstanding leg prefix, cumulative Yield, fee and exact proportional Quote release. |
| Renew | Atomic settlement of selected old amount and complete new Rent for same amount, net transfers, new ID and TERM; original remainder unchanged. |
| Exit | One-cell, one-ownership Range share burn or Limit principal removal, immediate pooled credit and pending FIFO entitlement, frozen age and canonical exit guards. |
| Withdraw | Owner or cell-designated recipient under canonical authorization; funded principal independent of vesting, including selected Limit proceeds. |
| Collect | Owner-only claim for vested and selected ownership Yield, optional principal. Preserve completed Limit vesting. |
| Sync | Permissionless local maturity aggregation; FIFO Exit first, then proportional Limit and Range allocation from current Working balances. |
| Set Exit recipient | Owner sets/revokes delegate; delegate may only Withdraw to itself. |
| Flash | Only if separately proven atomic custody credit, exact authenticated repayment and final backing. |
| Collect fees | Permissionless transfer of backed surplus to fixed destination. |

Enforce explicit price, input/output, Yield and deadline limits; preserve separate Available/Working burn floors and canonical fee scopes including intermediate exact-output full-depth consumption. Maturity economically ends at exact second; no manual Close or post-expiry Quote recovery. Exit deadline is request+TERM for funding, not guaranteed cash transfer or inclusion. Ticket processing advances FIFO coordinate, not cash paid; it credits the original provider account. Keep pooled principal and vested credits payable independently after ticket processing, including one-token claims. Multiple partial requests preserve FIFO order without iterating unrelated tickets at funding.

A Limit generation completes in constant time when its unconverted principal reaches zero. Preserve recoverable Yield and principal even after later deposits open a new generation. Validate each selected ownership and ticket against the actual owner and cell. Check adjacent references for strict ascending domain and generation order. Use caller-sized selections with single-reference recovery and allow empty selections for pooled credits. Collect crystallizes newly eligible completed Yield for the selected tokens into pooled vested credit without changing the generation's vesting clock. Apply one raw-unit floor per token after combining selected credits and retain backed fractions.

Repay must load/process only the touched outstanding leg prefix, with constant-size aggregate state and validated forward progress. Never deserialize or delete all legs for a small repayment. Renew must settle old FIFO/time sums before replacement, with oldStart<now<oldEnd, exact selected amount, new ID and rollback if replacement fails. Replacement partial fill prohibited. No in-place maturity extension, forced whole-order renewal or new settlement policy.

---

# 6. Execution, atomic composition and discovery

Solana account limits, writable contention, compute units and transaction size may require account paging, smaller actions or a different sparse index. Validate actual ordered traversal and due prefix against authoritative program state. Stale or incomplete bundles must fail safely and be rebuilt, not skip mandatory accounting. If FIFO binary search uses supplied accounts, prove membership and endpoints or provide equivalent authoritative bounded search. TimeGrid exact-second aggregation must be independent of total matured Rents and unrelated cells. No global crank or centralized service required.

SDK chooses account bundles and explicit limits. For atomic Swap/Rent, fail insufficient resources rather than misreport full fill or silently relax bounds. Exact-output Swap is full-only; other partial execution is explicit. Multi-transaction strategy is a series of independently authorized fresh actions, not guaranteed atomic completion. Prove each accepted cell/ticket/partial leg settleable within worst permitted account/compute envelope. Maintain single-cell/ticket/leg fallback; no whole-history cleanup prerequisite.

Use native transaction composition. Flash remains disabled until design proves temporary principal credit, authenticated repayment and strict final backing under CPI/transaction rules. If parity cannot be met, disable dependent Multiply/Resolver flows rather than weaken backing or silently change economics. Safe and EVM return-data policies are EVM-specific; equivalent authorized Solana strategy composition must validate CPI and actual balance outcomes. No product-specific custody contract for direct economic actions.

Adapter exposes deterministic Market lookup, owner-scoped discovery, cell/provider/claim reads, constant-size Rent header and bounded legs, materialized domain-specific Available/Working principal, proceeds and vesting, generation state and selected Exit/claim previews, due maturity flags, separate requested-limit and numeric-admission status. A preview may be Unknown when due/account projections are incomplete. Aggregate pending/funded Exit without double-counting processed pooled credits. Use exact integer wide values. Simulate actual instruction set with actual signers and account list. Expose account creation/closure costs, fees, changed account bundles and explicit limits. Optional indexers assist history/analytics, never required for current ownership discovery or recovery. Maintain deployment-local identities and balances.

---

# 7. Required evidence and release

Publish independently reviewed IDL, account seeds/layout, token compatibility, authority model, deployment and immutable configuration, numeric/account/compute proofs. Differential-test both directions against v0.7 reference vectors, including partial Limit fills, independent proceeds claims, mixed FIFO funding, generation isolation and natural vesting, extreme admitted prices, first mint and share caps, exact integral fallback, cumulative repayment, partial/full Renew and new IDs, fee scopes, directional REF and residual manipulation, dust/price bounds, capacity, FIFO order and frozen vesting, same-timestamp guards, zero-share/re-entry claims, token-local backing, lazy maturity and long history, healthy-token isolation and adversarial account substitution. Verify bounded indexer-free owner/ticket discovery, uniqueness and rollback, pooled claims and incremental settlement. Benchmark actual target runtime including long history single-leg/ticket settlement. Test Flash and authorized strategy security only if implemented and separately approved. Independent security and canonical economic gate §14.1 remain open before immutable production deployment. This specification neither certifies implementation parity nor authorizes economic changes.
