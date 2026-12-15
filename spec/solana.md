# yld.cx — Yield Orders Protocol

**Solana / Anchor Implementation Specification**  
**Version:** 0.5
**Depends on:** `spec/protocol.md`

---

# 1. Goal

Implement the canonical YLD Product-Sum and Linked shared-pool economics on Solana using Solana-native accounts, PDAs, token vaults, instruction composition, and bounded account bundles.

No Solana-specific feature may alter Yield pricing, the canonical fee schedule, share valuation, Product-Sum accounting, Exit-first resolution, maturity semantics, rounding, or provider economics.

The Solana implementation is architecturally independent from the EVM implementation. Cross-chain parity applies to canonical economic results and invariants, not storage layout, instruction internals, custody granularity, account lifecycle, or arithmetic library choice. This is the normative Solana target specification, not a deployed-program ABI description.

TermPosition PDAs are active-only, with protocol-enforced one-sequence settlement. Resolved TermPosition PDAs are closed rather than retained as historical state.

---

# 2. Runtime

Reference:

```text
Rust
Anchor
SPL Token
Token-2022 under frozen safe-extension allowlist
```

Production has no upgrade authority, writable GlobalConfig, or mutable economics.

---

# 3. Constants

Program constants follow `spec/protocol.md`:

```text
BPS = 10_000
Q128 = 2^128
UNIT = 10^36
MAX_ACCOUNTING_AMOUNT = 10^30
MAX_PRINCIPAL = 10^66
P_PRECISION = 10^66
SCALE_FACTOR = 10^9
P_MIN = 10^57
MAX_SCALE_SPAN = 18
MAX_SCALE_JUMP = 8
SHARE_UNIT = 10^18
MAX_TOTAL_SHARES = 10^48
SPACING = 100
YIELD_FEE_DIVISOR = 100
TRADE_FEE_DIVISOR = 1000
LINKED_FEE_DIVISOR = 10000
FLASH_FEE_DIVISOR = 10000
MIN_DAILY_BPS = 1
MAX_DAILY_BPS = 100
CURVE_EXPONENT = 3
MIN_BILLABLE_SECONDS = 1
FEE_TO = immutable production Pubkey
```

All wide math MUST match the canonical EVM economic formulas on mutually supported inputs. SPL token transfers use native `u64` amounts; internal X36 principal, shares, Product, Sums and claims require checked wider integers. Do not narrow cumulatively funded amounts to raw transaction bounds.

Canonical time domain:

```text
SECONDS_PER_DAY = 86_400
MAX_TIMESTAMP = 9_223_372_036_854_775_807
MAX_DURATION_DAYS = 106_751_991_167_300
```

Compute `duration_days * SECONDS_PER_DAY` and `opened_at + duration_seconds` in checked wide arithmetic before converting to Solana `i64` timestamps. Require non-negative `opened_at` and `maturity <= MAX_TIMESTAMP`.

---

# 4. Pair PDA

Canonical sorted mints:

```text
mint0 < mint1
```

Pair includes immutable grid spacing and duration. Seeds:

```text
["pair", mint0, mint1, step_ticks_le, duration_days_le]
```

Stores:

```text
mint0
mint1
step_ticks: u16
duration_days: u64
bitmap summary
bump
```

Validate distinct valid mints, supported spacing and duration. Creation grants no economic privilege. Direction 0 uses mint0 as Asset; direction 1 uses mint1.

---

# 5. Tick PDA

Seeds:

```text
["tick", pair, direction, price_tick_le]
```

Stores at least:

```text
pair, direction, price_tick, price_x128
available_x36
working_supply
exit_working_x36
linked_principal_x36
total_shares              // canonical direction 0 only
linked_yield_sum          // directional
active_domain            // Regular scalar Product-Sum
exit_domain              // shared scalar Product-Sum
asset_reserve_x36
quote_reserve_x36
quote_escrow              // raw
swaps, next_position_seq, settle_cursor
bump
```

Derived:

```text
active_working_x36 = working_supply * UNIT - exit_working_x36
active_principal_x36 = available_x36 + active_working_x36
regular_principal_x36 = active_principal_x36 - linked_principal_x36
available_supply = floor(available_x36 / UNIT)
```

Asset, Quote and duration derive from Pair/direction. Price Tick is signed i32, aligned to grid and within canonical bounds. Counterpart is the Tick PDA for `(pair, 1-direction, step_ticks-price_tick)`. Both Ticks must exist before Linked actions. Direction 0 is the canonical Linked pool key; no separate persistent pool account is needed.

Store availability leaf words in bounded Pair/word accounts or an equivalent canonical onchain layout; a leaf bit is set iff executable Available is positive. Use the same signed word/bit and summary semantics as the canonical protocol. Validate expected leaf addresses and update source/destination summary atomically.

---

# 6. ProviderPosition PDA

Regular seeds:

```text
["provider", tick, supplier]
```

Linked seeds use a distinct ownership namespace and the canonical Tick:

```text
["linked_provider", canonical_tick, supplier]
```

Reference storage:

```text
Regular:
  supplier, tick
  active_account, exit_account
  vested_credit_x36
  timestamp, bump

Linked:
  supplier, canonical_tick
  shares
  timestamp
  legs[2]:
    yield_checkpoint
    owed_yield_x36
    vested_credit_x36
    sum_remainder
    exit_account
  bump

Account = scalar snapshot + exact funded claims (Asset, Yield, Quote)
```

The same scalar Account representation and synchronization apply to Regular and both Linked-origin Exit snapshots. All funded economic claims use X36; higher precision remains internal to sums and Products. Linked `sum_remainder` and vested fractional credit are less than UNIT and fit u128. Carry share remainder between checkpoints, clear it on full provider burn with dust remaining backed. Shares are nontransferable internal accounting units.

ProviderPosition remains persistent while it may contain principal, shares, claims, historical entitlement, fractional carry or vested credit. Each ownership mode has one non-negative `timestamp`; the two Linked legs share their clock. Supply and Collect reset the applicable timestamp from `Clock.unix_timestamp`; Withdraw requires the current Unix timestamp to be strictly greater. Do not reset unrelated Regular/Linked clocks.

---

# 7. Historical ScaleState PDAs

Scale/generation history must remain available to stale providers.

Active scale:

```text
["active_scale", tick, generation_le, scale_le]
```

Exit scale:

```text
["exit_scale", tick, generation_le, scale_le]
```

ActiveScaleState stores Tick, generation, scale, final Yield and Quote sums, bump. ExitScaleState additionally stores final Asset sum. Use canonical wide sums and sufficiently wide generation/scale counters (reference u128). Persist the leaving scale when P re-denominates or when a generation ends. Skipped scales canonically contain zero sums. Linked Active has no historical scale or generation accounts.

---

# 8. Generation metadata PDA

Active:

```text
["active_generation", tick, generation_le]
```

Exit:

```text
["exit_generation", tick, generation_le]
```

Stores at least Tick, generation, final scale, bump. Created only when the corresponding domain principal reaches zero. A Regular Active generation depends on Regular principal only, not Linked. A stale provider resolves its own historical generation directly without walking later generations.

---

# 9. TermPosition PDA

Seeds:

```text
["position", tick, position_seq_le]
```

A TermPosition PDA exists **only while the Use is ACTIVE**.

Stores:

```text
position_seq
tick
user
rent_payer
asset_amount           // remaining Asset
quote_principal       // remaining locked Quote
original_asset_amount
full_term_yield_asset // original full-term Yield
opened_at
maturity
bump
```

No frozen Close fee or terminal history is retained. Existence of a valid program-owned TermPosition at the canonical PDA means the position is ACTIVE.

`rent_payer` funds creation of this TermPosition PDA and receives reclaimed lamports on full Repay. The payer may be the user.

```text
Full Repay before maturity
→ TermPosition lamports → stored rent_payer

Close at/after maturity
→ TermPosition lamports → transaction caller / settlement signer
```

This reclaimed SOL is storage rent recovery, **not** a protocol fee, provider deduction, or fee split. Position sequences are monotonically increasing and never reused. History is reconstructed from program events / transaction history.

---

# 10. Vaults

Track logical per-Tick reserves and escrow exactly as in the canonical protocol:

```text
Asset liability X36 = available_x36 + asset_reserve_x36
Quote liability X36 = quote_escrow * UNIT + quote_reserve_x36
```

Internal Linked redirection and mixed-domain allocations may be fractional raw units. Therefore physical custody must allow exact internal liability reclassification without a fractional SPL token transfer. Use shared program-controlled physical custody per mint, with a canonical per-mint vault and exact aggregate liability PDA (or an equivalent layout that proves the same backing and transfer semantics). The original logical Asset/Quote escrow/proceeds distinctions remain separate in Tick accounting. Do not independently round each Tick's backing or create a synthetic token balance for an untransferable fraction.

Vault authority is a deterministic program PDA; validate vault address, mint, owner/authority and token program for every affected account. No external authority can withdraw user liabilities. A recommended account derivation is `['vault', mint]` for the program-controlled mint vault and `['liability', mint]` for exact aggregate liability; the concrete account schema must be fixed in the program ABI.

### 10.1 Surplus and exact vault flows

Aggregate exact X36 liabilities per mint across all Ticks. Required physical backing is `ceil(liability_x36 / UNIT)`. Before/after affected Tick changes reconcile both mint liabilities atomically. Use, Repay, Swap and Withdraw transfer whole raw tokens; Close and Linked redirection reclassify exact internal reserves. Preserve per-mint backing and canonical fee allocations. Working Asset outside custody is not a funded liability. Fees, unvested forfeitures and excess token receipts remain surplus, not provider liabilities.

### 10.2 Permissionless surplus collection

`collect_protocol_fees` operates on the specified mint's custody surplus. Anyone may invoke it; the recipient MUST be immutable `FEE_TO`'s validated associated token account for the correct mint/token program. Transfer only collectible surplus while preserving required backing. Reject collection during active Flash credit. No accrued-fee counters. Failure to create or pay the treasury ATA must not prevent ordinary economic actions. ATA creation, if supported, occurs during collection only.

---

# 11. Token compatibility

SPL Token is the baseline. Token-2022 is restricted to extensions that preserve deterministic accounting under a frozen safe-extension allowlist. Transfer fees that reduce the recipient's raw amount, incompatible callbacks/hooks, dishonest balances and negative rebases that cause a deficit are unsupported. Interest-bearing and scaled-UI extensions do not change raw accounting; support requires separate compatibility review. Validate mint, token program, PDA derivation and authority. Every successful action MUST leave relevant vaults fully backed, except precisely scoped atomic Flash credit. No rescue/admin bypass.

---

# 12. Accounting bounds

Apply canonical §12: `available_x36 + (working_supply + counterpart.quote_escrow)*UNIT <= MAX_PRINCIPAL`; require bounded Quote and Yield, valid maturity, share cap and monotonic counters. Reserve destination capacity when admitting Use, regardless of current ownership mode, and release it on Repay/Close. Additionally enforce SPL `u64` transfer and vault capacity bounds, including future Repay and Close obligations. Admission must not create an unresolvable Term Position. Use checked wide math for exact X36 claims, 512-bit sums/liabilities and transient products; no unchecked truncation.

---

# 13. supply instruction

Inputs: Tick, raw Asset amount, `linked`, minimum ownership output, deadline, optional referrer metadata. Validate signer, canonical accounts and timestamp; perform mandatory settlement step(s). For Regular synchronize directional Active account, add X36 principal. For Linked validate both Ticks and their canonical prices, synchronize both Yield checkpoints, mint directional shares by canonical formula, increase source Linked principal and canonical total shares. Transfer raw Asset to mint vault and increase Available, update Bitmap, reserves/liabilities and provider account. Reset applicable timestamp. Return/event ownership output in raw principal or shares.

---

# 14. withdraw instruction

Inputs: Tick, ownership amount (raw principal or shares), `linked`, minimum immediate Asset/Quote principal outputs, deadline; define a full-withdrawal sentinel that does not truncate shares or fractional Regular principal. Validate ownership, strict timestamp cooldown and canonical settlement accounts. Synchronize and redeem exact principal or proportional basket; use canonical §19 X36 Available/Working split, move Working into shared directional Exit, preserve sub-raw funded Exit Asset claim. Use common attributable Yield vesting/forfeiture, preserving credit and unrelated Exit claims. Min outputs exclude vested Yield. Withdraw preserves timestamp. Transfer actual raw payouts in input Tick orientation; update reserves, liabilities, Bitmap and discovery. Clear checkpoint remainder on full provider share burn, not vested/funded claims.

---

# 15. use instruction

Validate signer, deadline, positive amount, available liquidity, Quote Principal, full-term Yield cap, maturity and destination capacity. Perform one source settlement step. Transfer full Quote to mint vault and raw Asset to user; move Available to Working, increase Quote escrow, preserve active ownership. Create canonical TermPosition PDA using next sequence, record `rent_payer` and fund required lamports. Yield fixed at opening; no stored Close fee. Reject if future principal plus gross Yield or Quote release would exceed supported raw transfer bounds.

---

# 16. repay instruction

Only the ACTIVE user before maturity. Accept a positive raw Asset amount and a maximum gross Yield. Cap the request at remaining Asset and use `u64::MAX` for full repayment. Process required cursor accounts. Use the canonical partial Repay amounts in `protocol.md` §14 with original principal and full-term Yield. Transfer actual Asset principal plus gross elapsed Yield. Floor the 1% fee on each action and leave it in surplus. Resolve Exit first, fund its Asset/Yield and deplete Exit Product. Fund Regular and Linked net Yield using canonical X36 allocation. Return the Active portion to Available, transfer the unlocked Quote from the mint vault, decrease escrow and Working, and update liabilities.

Emit the settled amounts and remaining Asset principal. Partial Repay updates the two remaining principals, keeps the PDA live and preserves the sequence and cursor entry. Full Repay releases all remaining Quote and closes the target PDA, returning lamports to `rent_payer`. A non-cursor Repay can also close at most one cursor PDA through the usual settlement step.

---

# 17. close instruction

At/after maturity, permissionless signer. Process cursor accounts as required. Compute canonical Exit-first X36 allocation using remaining Asset principal and locked Quote, then fees on actual Regular/Exit (0.1%) and Linked (0.01%) gross Quote. Fund scalar Quote before depletion; redirect net Linked Quote into counterpart Available and Linked principal without changing shares or physically transferring fractions. Release source escrow and consume destination reservation. Decrease Working/Exit, update Bitmap and exact liabilities atomically. No recursive destination settlement, Asset Yield, taker fee or treasury transfer. Emit terminal allocation and close target TermPosition PDA; reclaimed lamports go to closing signer. A non-cursor Close can close at most one cursor PDA plus target PDA.

---

# 18. swap instruction

Inputs: Tick, gross raw Asset, max Quote in, min net Asset out, deadline, optional referrer. Perform one source settlement step. Quote is ceiled; taker receives gross Asset minus 0.1% raw fee. Allocate exact Regular/Linked principal and Quote using canonical §18, apply respective Maker fees, fund/deplete Regular, redirect net Linked Quote to counterpart and check capacity. Pull full raw Quote, transfer net raw Asset, decrease source Available, update both bitmaps and liabilities. No TermPosition PDA, share mint or recursive counterpart settlement.

---

# 19. collect instruction

Perform mandatory settlement step(s), synchronize the applicable accounts, calculate eligible Yield using the shared vesting clock and unconditional credits. Regular collects directional claims; Linked collects both legs, combining eligible same-token claims, including opposite-leg Exit Quote. Floor whole raw outputs, deduct exactly from corresponding reserves/claims, retain remaining fractional and unvested claims. Reset applicable timestamp, even if payout is zero. No Collect fee. Return actual outputs in input Tick orientation and retain discoverable positions until all ownership and economic claims resolve.

---

# 20. Scale transition mechanics

Use canonical Product-Sum recurrence, P range, exact scale normalization, full-depletion generation reset and bounded Horner historical gain evaluation (`protocol.md` §§5, 8–11). Persist leaving scale accounts, finalize historical generation metadata only on actual full depletion. Skipped scales have zero sums. The payer of ScaleState/Generation metadata accounts receives no protocol rights. Linked Yield uses constant-Product Sum with share checkpoint and remainder, no scale history. Use the same wide funding primitive for both ownership models.

---

# 21. Provider synchronization account bundle

The program derives every expected PDA, validates owner, discriminator, Tick, domain, generation, scale and uniqueness, and rejects omitted or substituted required accounts. Current-scale sums come from Tick; finalized historical scales come from the respective ScaleState PDAs. Skipped scales are zero only after validating their canonical account keys/state.

| State | Historical ScaleState PDAs per scalar account | Generation metadata |
| --- | ---: | ---: |
| Current generation | up to 19 (up to 18 if the current scale is within the window) | 0 |
| Finalized historical generation | up to 19 | 1 |

Regular has two scalar accounts (Active and Exit); Linked has two directional Exit scalar accounts and two current Yield checkpoints. A stale provider can therefore require up to 38 historical ScaleState accounts and two generation metadata accounts, in addition to provider, Tick, counterpart, vault and settlement accounts. The program MUST remain bounded and the SDK derive the exact bundle. Preview rent/account creation, transaction size and compute budget; use versioned transactions/ALTs where necessary. Do not truncate mandatory history to fit account limits. Worst-case account/compute feasibility is an implementation acceptance requirement.

---

# 22. Protocol-level settlement account bundle

`settle` requires the caller/settlement signer and canonical cursor candidate accounts. For every Regular provider action, Use and Swap, validate the expected source cursor PDA; for Linked provider actions validate both cursors in direction-0 then direction-1 order. Include all required counterpart, historical-scale creation, vault/authority, liability and Bitmap accounts for any mature cursor Close and its possible redirection.

```text
cursor == next_position_seq → no-op
expected cursor PDA already closed → cursor++ and stop
valid ACTIVE cursor PDA not mature → no-op
valid ACTIVE cursor PDA mature → Close + close PDA + cursor++
```

Wrong or omitted canonical cursor/account bundles fail rather than bypass settlement. Direct Repay/Close targeting the cursor resolves it directly; otherwise attempt one cursor step then resolve target. If a changed cursor makes the supplied bundle stale, rebuild and retry with user bounds intact. No recursive settlement of a redirection destination. Every cursor step remains bounded O(1); account derivation and settlement are enforced by program rather than relying on client goodwill.

---

# 23. Fixed fees and Flash

Use the canonical fee table and raw-unit downward rounding:

| Activity | Fee |
| --- | ---: |
| Repay Yield | 1% |
| Swap taker (Asset) | 0.1% |
| Regular Swap/Close and Exit Close (Quote) | 0.1% |
| Linked Swap/Close (Quote) | 0.01% |
| Flash | 0.01% |

No frozen Close fee, fee split or keeper token reward. Collect is fee-free; surplus remains outside user reserves and is collectible only to immutable FEE_TO. Storage rent recovery is separate.

Flash target semantics: borrow whole raw tokens from backed custody and repay exact amount plus floored fee within one atomic transaction. Use a Solana-native atomic instruction/composition design with authenticated start/finish and guaranteed end-of-transaction repayment; reject unsupported invocation paths, omitted finish, mismatched token/borrower, nested Flash and fee collection while credit is active. Only the borrowed mint receives temporary credit up to borrowed amount; all other custody remains backed and final repayment restores strict backing. No persistent debt. EVM callbacks are not a Solana ABI requirement; prove the actual instruction/account composition and runtime reentrancy rules before exposing Flash.

---

# 24. Cross-chain parity

Canonical integer results MUST match for mutually supported amounts and states: Pair configuration/directional pricing (identity encoding is chain-native), utilization and Yield, Quote rounding, ownership and share mint/burn, scalar P/sums, Linked checkpoints, X36 principal and claim allocation, fees, Exit priority, vesting, custody and settlement timing. No provider iteration or indexer dependency. Account rent, PDA encoding, storage limits and physical layout are chain-native; they do not alter token economics. Expose active provider references and active Use accounts without requiring resolved history retention. Emit events sufficient for canonical history, including ownership mode and detailed settlement allocation.

---

# 25. Required Solana tests

In addition to the canonical reference vectors and protocol adversarial tests:

- PDA canonicalization, sorted Pair configuration and aligned/counterpart Tick identity; invalid account substitution/ownership/mint/token program rejection.
- Bitmap leaf/summary updates, fractional redirection and aggregate per-mint vault solvency.
- Regular and Linked single/mixed ownership, directional minting, full/partial burn, checkpoint remainder, empty-pool reopening, and shared Exit snapshots with independent clocks.
- Wide arithmetic parity, scale jumps, stale scale/generation account bundles, skipped scales, funded dust, compute/account limits and transaction size.
- Use admission bounds, escrow reservation, zero Yield rejection, maturity, Swap/Repay/Close allocation, actual domain fees and exact token transfers.
- TermPosition stays ACTIVE after partial Repay. Full Repay refunds the stored rent payer. Close and automatic Close recover lamports to the caller. Rent recovery is independent of token settlement.
- Wrong/omitted cursor PDA rejected; removed cursor advances once; canonical two-Tick order; no recursive destination settlement.
- SPL/Token-2022 rejection matrix, immutable treasury validation, fee collection isolated from ordinary actions, vault deficits and underpayment rejection.
- Fractional Max withdrawal, funded claims with zero Active ownership, vesting reset, cooldown, exact combined payouts.
- Flash atomic repayment, mint-scoped temporary credit, nesting, unsupported invocation paths, failure rollback, strict final backing.

Run independent economic differential and invariant tests. Verify worst-case program resource limits and immutable deployment configuration before production acceptance.
