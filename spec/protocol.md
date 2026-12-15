# yld.cx — Yield Orders Protocol

**Canonical Cross-Chain Economic & Accounting Specification**  
**Version:** 0.5
**Targets:** Ethereum / EVM-compatible chains + Solana

---

# 1. Summary

Yield Orders is a permissionless fixed-term liquidity primitive built around:

> **Asset moves. Quote locks.**

A supplier posts Asset liquidity at an exact directional Tick. A taker can consume active Available Asset in two ways:

```text
Use  → receive Asset temporarily; lock full Quote Principal.
Swap → receive Asset immediately; pay Quote Principal.
```

A Use can be partially repaid before maturity. Its remaining balance has two terminal outcomes:

```text
Repay before maturity
→ Asset principal returns
→ elapsed Asset Yield is paid
→ Quote Principal unlocks

Close at/after maturity
→ taker keeps Asset
→ locked Quote Principal settles
→ no Asset Yield
```

Liquidity remains pooled per Tick. Providers choose Regular or Linked ownership:

- **Regular:** directional principal; Swap and Close fund collectible Quote.
- **Linked:** shares in two corresponding Ticks; net Swap and Close proceeds automatically become Available principal in the opposite Tick.

Both modes share executable liquidity, utilization, Yield pricing and Exit-first settlement. Repay funds separately claimable Asset Yield. No oracle, LTV, liquidation, health factor, mutable fee governance, provider matching loop, or indexer dependency is introduced.

Term Positions store active positions only. Partial Repay emits a settlement event and retains the position, its identity and sequence. Full Repay or Close removes the active position. Identities and per-Tick sequences are monotonically increasing and never reused.

---

# 2. Canonical action vocabulary

Economic actions:

```text
supply
withdraw
collect
use
repay
swap
close
flash
```

Infrastructure: `createPair` / `initialize_pair`, `createTick` / `initialize_tick`, `settle`, and read-only discovery. Supply, Withdraw and Collect take an ownership mode (`linked`); there are no separate Linked economic actions. Infrastructure actions confer no economic privilege.

`referrer`, where present, is metadata only: zero allowed, no fee split, no ownership, no settlement priority, no creator/referrer rights, and no effect on economics.

---

# 3. Pair, direction, Tick, and price

A Pair is the canonical unordered combination of two tokens and immutable grid/duration configuration.

```text
token0 = min(tokenA, tokenB)
token1 = max(tokenA, tokenB)
pairId = keccak256(abi.encode(token0, token1, stepTicks, durationDays))  // EVM

direction = 0 → Asset = token0, Quote = token1
direction = 1 → Asset = token1, Quote = token0

tickId = keccak256(abi.encode(pairId, direction, priceTick))             // EVM
```

`stepTicks` is uint16 and the supported spacing is 100. `durationDays` is uint64 and positive. `priceTick` is int32, within [-887272, 887272], divisible by `stepTicks` (thus aligned extrema are -887200 and 887200). Direction is uint8, 0 or 1. Identical/zero tokens are invalid.

```text
sqrtPriceX96 = TickMath.getSqrtRatioAtTick(priceTick)
priceX128 = floor(sqrtPriceX96² / 2^64)
QuotePrincipal = ceil(assetAmount * priceX128 / 2^128)
```

`priceTick` represents raw Quote units per raw Asset unit in the selected direction. Human-readable prices MUST account for both tokens' decimals. No oracle participates.

## 3.1 Canonical time domain

```text
MAX_TIMESTAMP = 9_223_372_036_854_775_807
SECONDS_PER_DAY = 86_400
MAX_DURATION_DAYS = floor(MAX_TIMESTAMP / SECONDS_PER_DAY)
                  = 106_751_991_167_300
maturity = openedAt + durationDays * SECONDS_PER_DAY
```

Compute with checked wide arithmetic before narrowing. Require nonnegative `openedAt` and positive `maturity <= MAX_TIMESTAMP`. The effective maximum duration is constrained by `openedAt`.

## 3.2 Link and Grid

```text
counterpartDirection = 1 - direction
counterpartPriceTick = stepTicks - priceTick
```

Link is an involution within supported bounds. Both Ticks must exist before Linked Supply or other Linked provider actions. The Direction 0 Tick is the canonical pool key. Edge Ticks without valid counterparts retain Regular functionality. Link does not create another Pair or execution market.

The availability Bitmap indexes only executable Available liquidity. Each direction has 70 leaf words, signed word indices -35 through 34, with 256 bits per word; Pair summary bits 0–69 and 70–139 identify nonempty words for directions 0 and 1. The compressed Tick is `priceTick / stepTicks`; its word is floor(compressed / 256), its bit the nonnegative remainder. Update leaf and summary when executable availability crosses zero. No provider or market traversal is required for economic actions.

---

# 4. Core pooled principal state

All internal economic principal and funded amounts use `UNIT = 10^36` (X36). Raw amounts are token smallest units. The following variables are X36 except `workingSupply` and Quote escrow, which are raw:

```text
A = availableX36
W = workingSupply * UNIT
E = exitWorkingX36
Wa = W - E
T = A + Wa
L = linkedPrincipalX36
R = T - L

0 <= E <= W
0 <= L <= T
R + L = T
availableSupply = floor(A / UNIT)
```

`R` is the Regular Active Product-Sum principal; `E` is the shared directional Exit Product-Sum principal. `L` is the directional Linked principal. Exit is not Active and has priority in Repay and Close. Regular and Linked do not have separate Available or Working balances. Use and Swap consume shared executable liquidity directly; no provider share calculation is required to discover liquidity.

---

# 5. Product-Sum accounting

## 5.1 Principal depletion

For a Regular Active or Exit conversion of principal `loss`, fund gains before depletion, then update Product with the ratio of remaining to prior principal. Providers are synchronized lazily; no provider loop.

## 5.2 Domain state

```text
Domain = P, scale, generation, Sums(asset, yield, quote)
UNIT = 10^36
MAX_ACCOUNTING_AMOUNT = 10^30 raw
MAX_PRINCIPAL = MAX_ACCOUNTING_AMOUNT * UNIT = 10^66
P_PRECISION = 10^66
P_MIN = 10^57
SCALE_FACTOR = 10^9
MAX_SCALE_SPAN = 18
MAX_SCALE_JUMP = 8
```

Initialize `P = P_PRECISION`, scale/generation zero. Regular Active uses Yield and Quote sums; Exit uses Asset, Yield and Quote sums. Products and principal fit uint256 under the specified bounds; cumulative sums, funded claims, reserves and liabilities use sufficient checked wide arithmetic. X36 is the common economic precision; Products and accumulator precision are mathematical implementation details.

## 5.3 Linked shares

The two corresponding Ticks form one logical pool. Each Tick stores its directional Linked principal and Yield Sum. Only the canonical Direction 0 Tick stores total shares `S`.

```text
SHARE_UNIT = 10^18
MAX_TOTAL_SHARES = 10^48
providerShares = s
providerPrincipal[i] = floor(L[i] * s / S)
```

Supply mints shares; Withdraw burns shares. Use, Repay, Swap, Close, Collect and Flash never change shares. No share transfer or separately deployed pool token. `S == 0` implies both Linked principal balances are zero. Old funded claims/Exit ownership can survive an empty pool; sums are monotonic.

Initial mint: `shares = depositRaw * SHARE_UNIT` for an empty pool with both principal balances zero.

For a nonempty pool, in the depositing Tick's Asset denomination, let `G = max(opposite.priceX128 / Q128, 1 / MAX_ACCOUNTING_AMOUNT) = n/d` (use exact rational comparisons). The canonical lower bound uses `1/MAX_ACCOUNTING_AMOUNT` when `priceX128 <= floor(Q128/MAX_ACCOUNTING_AMOUNT)`.

```text
shares = floor(depositRaw * UNIT * S * d / (Lsource * d + Lopposite * n))
```

Validate both directional rates (`G0 * G1 >= 1`), positive mint, total share cap and minimum ownership output. Deposits use accounted principal, never raw custody balances. Directional pricing preserves existing book value per share at any fixed price inside `[1/G1, G0]`; it is not an external market valuation guarantee or a guarantee against adverse settlement timing. No oracle, midpoint exchange, virtual owners or permanently locked shares.

---

# 6. Provider snapshots

Regular provider × directional Tick:

```text
Active Account = Snapshot + Claims(asset, yield, quote)
Exit Account   = Snapshot + Claims(asset, yield, quote)
vested creditX36
timestamp
Snapshot = principalX36, P, scale, generation, Sums
```

Linked provider × canonical Tick:

```text
shares
timestamp
leg[0], leg[1]: Yield checkpoint, owedYieldX36,
               vestedCreditX36, sumRemainder, Exit Account
```

Regular and Linked ownership/timestamps are independent. Linked legs share one timestamp. Both ownership modes use the same global directional Exit domains, with distinct provider snapshots. All funded economic claims use X36. Previously vested credits are unconditional; a timestamp reset must not re-vest them.

Synchronize old ownership before changing principal or shares. New ownership snapshots current sums, so it receives no previously funded gain. Preserve fractional claims, including after Active ownership is exhausted.

---

# 7. Gain sums

For funded gain `G` in X36 and pre-event domain principal `D` in X36:

```text
sumIncrement = floor(G * P / D)
```

Regular Active gain streams: Quote from Swap/Close, Asset Yield from Repay. Exit streams: returned Asset principal, Asset Yield from Repay, Quote from Close.

Linked uses the same funding primitive with constant Product `UNIT` and denominator `S`:

```text
linkedYieldSum[i] += floor(G * UNIT / S)
numerator = shares * (currentSum - checkpoint) + sumRemainder
owedYieldX36 += floor(numerator / UNIT)
sumRemainder = numerator mod UNIT
checkpoint = currentSum
```

Synchronize both legs before mint/burn; zero shares accrue nothing and checkpoint current sums. Carry the mathematical remainder while shares remain; a full provider burn clears it, leaving the sub-X36 dust backed in reserves. Linked needs no principal Product, scale or generation history. Redirected Quote is principal, not a funded Linked Quote claim.

---

# 8. Scale re-denomination

For nonzero `D_after < D_before`, choose the smallest integer `j` from 0 to `MAX_SCALE_JUMP` such that:

```text
newP = floor(oldP * D_after * SCALE_FACTOR^j / D_before) >= P_MIN
```

If `j > 0`, persist the old scale sums, increase scale by `j`, and clear current sums. Skipped scales have zero sums. Scaling changes denomination only. Full depletion follows §10.

```text
if snapshot.generation != domain.generation: principalX36 = 0
else principalX36 = floor(initialPrincipalX36 * currentP /
                           snapshotP / SCALE_FACTOR^scaleDistance)
```

The supported principal scale distance is 8; a greater distance yields zero X36 principal under the specified principal/Product bounds. Never confuse zero whole-raw principal with zero X36 ownership.

---

# 9. Gains across scales

Read the current generation or the snapshot generation's finalized end scale. Let `span = min(MAX_SCALE_SPAN, endScale - snapshotScale)`, `F = SCALE_FACTOR`, `dS[0] = sumAtSnapshotScale - snapshotSum`, and `dS[i] = sumAtScale(snapshotScale+i)` for subsequent scales.

For each applicable gain stream, the canonical bounded integer result is:

```text
gainX36 = floor(initialPrincipalX36 / snapshotP *
                 (dS[0] + dS[1]/F + ... + dS[span]/F^span))
```

Equivalent exact integer Horner evaluation:

```text
H = 0
for i = span .. 0:
    H = floor(H / F) + initialPrincipalX36 * dS[i]
gainX36 = floor(H / snapshotP)
```

All terms are nonnegative; intermediate floors in Horner preserve the final integer quotient. Use checked wide arithmetic (two-limb sums, sufficient wider transient products). Read at most 19 scale records per domain, not historical conversions or later generations. Add gainX36 to existing claims; refresh the snapshot with synchronized principal and current domain state. The omitted-tail and cumulative rounding bounds MUST be validated for the supported envelope; precision dust must remain backed. Do not separately floor each scaled provider gain.

---

# 10. Generation = epoch

On actual full depletion of a scalar domain, persist its current sums and final scale, increment generation, reset scale to zero, set `P = P_PRECISION`, clear current sums. A stale snapshot has zero remaining principal but retains historical gain entitlement. The Regular Active generation resets when `R` reaches zero, even if Linked principal remains. No Linked generation reset on conversion or empty pool.

---

# 11. Gain-before-depletion ordering

For any scalar event that funds gain and depletes principal:

```text
read D_before and P_before
fund gain using P_before / D_before
reduce domain principal
update P / scale, or finalize generation if D_after == 0
```

Applies to Regular Swap/Close and Exit Repay/Close. Supply and Withdraw change provider ownership without proportionally depleting other providers; reset a scalar generation only when that domain becomes empty. Linked conversion changes underlying principal without modifying shares or Yield checkpoints.

---

# 12. Accounting amount bounds

Bound individual raw principal, Quote Principal and full-term Yield amounts to `MAX_ACCOUNTING_AMOUNT`; enforce principal and share bounds, valid time and grid. Combined transfers and cumulative funded claims are not capped by this individual-amount bound. Flash is bounded by backed physical custody and exact repayment representability. The Tick principal-capacity invariant for any valid counterpart is:

```text
availableX36 + (workingSupply + counterpart.quoteEscrow) * UNIT <= MAX_PRINCIPAL
```

For a nonexistent valid counterpart, its stored amounts are zero. Supply and immediate incoming redirection check capacity. Use reserves destination capacity implicitly through its Quote escrow, regardless of current provider mode. Repay releases reservation; Close redirects no more than the released escrow. Existing admitted rentals MUST remain resolvable. Edge Ticks without valid counterpart retain the principal cap.

Per-Tick Term sequence and successful Swap counters are uint64. Repay consumes neither counter. Scale and generation counters are uint128 in EVM. Counter exhaustion for new Uses or Swaps cannot prevent resolution of an existing position. Solana additionally obeys native SPL amount/account capacity bounds and admission must reserve future resolution capacity.

For original principal `A0` and full-term Yield `F0`, a Use admits at most `A0` successful Repays, since each returns at least one raw unit. The sum of unrounded Yield across the repaid portions is at most `F0`. Each ceiling adds less than one raw unit, so cumulative gross Yield per Use is at most `F0 + A0 - 1`. Repaid principal per Use is at most `A0`; Quote proceeds from Close are at most the initial escrow. Thus each directional scalar gain stream has lifetime funding at most `Gmax = 2 * (2^64 - 1) * MAX_PRINCIPAL` in X36, allowing for both Swaps and Closes in the Quote stream.

For a scalar stream `sumBound = Gmax * P_PRECISION` uses the minimum nonzero domain principal of one X36 quantum. It fits two limbs. The Horner numerator with snapshot principal at most `MAX_PRINCIPAL` fits three limbs, since each preceding fold is discounted by `SCALE_FACTOR`. Omitted history from scale distance 19 contributes less than one X36 quantum because `sumBound * MAX_PRINCIPAL < P_MIN * SCALE_FACTOR^19`. For Linked, the cumulative sum is bounded by `Gmax * UNIT`. Provider shares are constant within a checkpoint interval and never exceed total shares at any funding event in that interval. Multiplying the checkpoint difference by these shares is therefore also bounded by `Gmax * UNIT` and fits two limbs even after adding the carried remainder. Global Linked funding quantization is strictly below `S / UNIT^2` raw units per funded action, at most `10^-24` at the share cap. Across all principal-admitted repayments, the conservative bound for this quantization per Tick is `(2^64 - 1) * MAX_ACCOUNTING_AMOUNT * 10^-24` raw units. This dust remains backed.

---

# 13. Yield pricing

The fixed-term Yield curve uses Active utilization, excluding Exit Working. `Q128 = 2^128`, `BPS = 10000`, minimum daily rate 1 bps and maximum daily rate 100 bps; marginal curve is cubic, integrated as a quartic.

For a positive raw Use amount `x <= floor(A/UNIT)`:

```text
u0 = floor(Wa * Q128 / T)
u1 = floor((Wa + x*UNIT) * Q128 / T)
pow4(u) = floor(floor(u*u/Q128)^2 / Q128)
pow4(Q128) = Q128
curve = 4*(u1-u0) + 99*(pow4(u1)-pow4(u0))
fullTermYieldAsset = ceil(T * durationDays * curve / (4*BPS*Q128*UNIT))
```

Require positive representable full-term Yield. Quote and full-term Yield are fixed for the opened Use. Current marginal Yield is indicative; the integral prices the entered amount.

---

# 14. Repay Yield

Before maturity, only the Use owner may Repay. Let `A` and `Q` be the remaining raw Asset principal and locked Quote, and `A0` and `F0` the original raw Asset principal and full-term Yield.

```text
x = min(requestedAssetAmount, A)
quoteUnlocked = floor(Q * x / A)
billableElapsed = max(1, now - openedAt)
termSeconds = maturity - openedAt
grossYield = ceil(F0 * x * billableElapsed / (A0 * termSeconds))
assetPaid = x + grossYield
yieldFee = floor(grossYield / 100)
netYield = grossYield - yieldFee
```

Require a positive request and support the native maximum raw integer as a full-repayment sentinel. Use full-precision multiplication and a single final ceiling for gross Yield. Compare gross Yield to the caller's maximum before applying the 1% fee, which floors on each action. Quote unlocked can round to zero on a partial Repay. A full Repay unlocks all remaining Quote. At maturity settlement uses Close.

---

# 15. Protocol fees

| Action / domain | Fee | Denomination |
| --- | ---: | --- |
| Repay | 1% | Gross Asset Yield |
| Swap taker | 0.1% | Gross Asset consumed |
| Regular Swap / Close | 0.1% | Allocated gross Quote |
| Linked Swap / Close | 0.01% | Allocated gross Quote |
| Exit Close | 0.1% | Allocated gross Quote |
| Flash | 0.01% | Raw amount borrowed |

All fees floor to whole raw units; no minimum fee. For an allocated gross X36 amount, `feeRaw = floor(grossX36 / (UNIT * divisor))`. There is no Close taker fee. Close fees use actual settlement domains, not a frozen fee at Use. Supply, Withdraw principal, Collect, Repay principal and Quote refund have no additional fee. Withdraw forfeits attributable unvested funded Yield to surplus as described in §19.

## 15.1 Fee attribution and surplus collection across chains

Fees remain outside user liabilities. Referrers receive no split. Permissionless collection sends only to immutable `FEE_TO` and must preserve backing; no fee counter or mutable treasury. Token donations and excess transfer receipts may contribute to surplus. Network gas/rent are separate from protocol fees.

---

# 16. Supply

Validate Tick, amount, deadline and capacity. Perform bounded settlement; synchronize existing provider ownership. Receive raw Asset, increase Available by `amount * UNIT`. For Regular, add principal to the directional account; return raw amount as ownership output. For Linked, validate counterpart and mint using §5.3; increase source Linked principal and canonical shares; return minted shares. Require output >= `minOwnershipOut`. Reset the applicable provider timestamp. Refresh discovery and liabilities. New ownership receives no historical funded Yield.

---

# 17. Use

Perform one source settlement step, validate executable liquidity, Quote Principal, full-term Yield, maximum Yield, deadline, maturity and destination capacity. Receive full Quote Principal, transfer raw Asset, decrease `A` by `x*UNIT`, increase raw `workingSupply` by `x`, increase Quote escrow. Active principal, provider ownership and timestamps do not change. Store the ACTIVE Term Position with original principal and full-term Yield, and assign a monotonically increasing sequence. Maintain current owner index and cursor mapping.

---

# 18. Immediate Swap

Perform one source settlement step. For gross raw Asset `x`, compute Quote Principal `q` per §3 and taker fee `floor(x/1000)`. Taker pays `q`, receives `x - takerFee`. Require maximum Quote, minimum net Asset and deadline.

Shared conversion allocation (also used in Close), with `f` gross principal consumed in X36, `e` Exit fill in X36 (zero for Swap), `g` gross Quote in X36:

```text
activeFill = f - e
l = floor(activeFill * L / T)  // zero if activeFill or L is zero
r = activeFill - l
exitGross = floor(g * e / f)
linkedGross = ceil(g * l / f)
regularGross = g - exitGross - linkedGross
```

Apply each domain's fee (§15); net X36 = grossX36 - feeRaw*UNIT. Zero-fill domains receive zero proceeds. Fund Regular Quote before depleting `R`. Decrease source `L` by `l`; increase counterpart `L` and `A` by net Linked Quote, after capacity check. Decrease source `A` by `f`. Update both bitmaps and liabilities atomically. No recursive destination settlement. No shares, Yield sums or timestamps change from conversion itself.

---

# 19. Withdraw

Require current timestamp strictly greater than the provider timestamp, positive ownership amount, deadline, and minimum immediate principal outputs. Perform bounded settlement and synchronize.

Regular amount is raw principal; burn `min(requestedRaw*UNIT, synchronizedPrincipalX36)`, with Max sentinel selecting the exact complete X36 principal. Linked amount is shares; Max selects all provider shares. For burn `b`, redeem `floor(L[i] * b / S)` in each leg; last pool share burn redeems exact remaining balances. Reject zero principal in both legs. No unrestricted single-token Linked redemption.

For each withdrawn principal `p` in a Tick:

```text
availableOutX36 = floor(p * A / T)  // zero for p == 0
workingToExitX36 = p - availableOutX36
principalOutRaw = floor(availableOutX36 / UNIT)
```

Reduce Available by exact amount and Active ownership by `p`; increase Exit Working and synchronized provider Exit principal by Working portion. The fractional Available remainder is an unconditional funded Exit Asset claim. Regular reduces its synchronized principal; Linked reduces directional principal and shares. Preserve global Working raw principal. Immediate minimum outputs apply to principal only, excluding vested Yield; output token ordering follows requested Tick Asset/Quote.

### Vested and Unvested Yield on Withdraw

For each Active Yield claim, use pre-withdraw ownership and duration:

```text
attributable = floor(owedYieldX36 * withdrawnOwnership / totalOwnership)
elapsed = min(now - timestamp, durationSeconds)
vested = floor(attributable * elapsed / durationSeconds)
unvested = attributable - vested
owedYieldX36 -= attributable
paidYieldRaw = floor((vested + priorCreditX36) / UNIT)
newCreditX36 = (vested + priorCreditX36) mod UNIT
```

Deduct actual payout and forfeited amount from funded Asset reserve. Unvested becomes protocol surplus (not redistributed). Previously vested credit never vests again. Existing Exit claims are unaffected by attribution. Withdraw preserves timestamp. Partial share redemption retains checkpoint remainder; full provider share burn clears it into backed rounding dust.

---

# 20. Repay

Validate ACTIVE, owner, pre-maturity, positive request and maximum gross Yield. Resolve the cursor as §25. Receive `assetPaid` and release `quoteUnlocked` from §14. Let `f = x*UNIT`, `e = min(f,E)`, `n = netYield*UNIT`.

```text
exitYield = floor(n * e / f)
activeYield = n - exitYield
linkedYield = floor(activeYield * L / T)  // zero if L or activeYield is zero
regularYield = activeYield - linkedYield
```

## Exit portion

Fund Exit Asset (`e`) and Exit Yield before depleting Exit Product. Decrease `E` by `e`.

## Active portion

Fund Regular Yield and directional Linked Yield Sum on pre-mutation ownership. Increase `A` by `f-e`; Regular and Linked principal remain unchanged. Decrease raw Working by `x` and Quote escrow by `quoteUnlocked`. Add `e+n` to the funded Asset reserve, reconcile liabilities, transfer unlocked Quote and check custody. Subtract the same principal amounts from the position. Keep the existing identity, owner, sequence, opening time, maturity and original Yield rate while Asset remains. On full Repay remove the position. Emit one Repay event per successful action with the repaid amounts and remaining Asset principal.

---

# 21. Close

At or after maturity anyone can Close; no Asset Yield or keeper payment. Resolve cursor as §25. Use §18 conversion with `f = remainingAssetAmount*UNIT`, `e = min(f,E)`, `g = remainingQuotePrincipal*UNIT`. Fund Exit Quote before Exit depletion. Fund Regular Quote before Regular depletion. Redirect net Linked Quote to counterpart Available and Linked principal; consume reservation released by source escrow. Decrease Working, Exit Working and Quote escrow, remove Term Position. No recursive destination settlement or share mutation. No fee transfer to treasury during settlement.

---

# 22. Collect

Perform bounded settlement and synchronize applicable accounts. Eligible Yield is `floor(owedYieldX36 * elapsed / duration)` plus unconditional vested credit. Exit Asset and all funded Quote are unconditional. Regular collects Asset from Exit Asset, Exit Yield and Active Yield/credit, and Quote from Active/Exit Quote. Linked collects both token legs, including opposite-leg Exit Quote in the same token denomination. Combine eligible same-token amounts, floor whole-raw payout, deduct paid amount from its exact underlying claims/reserves, preserve remaining fractions and uncollected Yield. Active principal is withdrawn, not collected. Reset only the applicable ownership-mode timestamp even for zero payout. No Collect fee.

---

# 23. Custody

Aggregate exact X36 user liabilities by token. For a Tick:

```text
Asset liability = availableX36 + assetReserveX36
Quote liability = quoteEscrow*UNIT + quoteReserveX36
```

Asset reserve includes funded Exit Asset and all funded Yield/credits; Quote reserve includes Regular and Exit Quote. Working principal outside custody and Linked principal already represented by Available are not additional funded liabilities. Redirected Quote must not also become a funded Quote claim. Required physical backing is `ceil(sumTokenLiabilitiesX36 / UNIT)` (round once per token). Cross-Tick reconciliation is atomic; preserve actual transfer checks and backed numerical dust. No admin rescue or sweep.

Flash lends raw tokens from custody with an atomic callback/repayment path. Initial backing must be sound; only the borrowed token may temporarily have a deficit up to the exact borrowed amount. Nested Flash and fee collection during Flash are prohibited. Require exact Flash transfer/repayment of amount plus fee and strict final backing. No persistent debt, ownership or Yield is created by Flash.

---

# 24. Provider synchronization

All provider mutations synchronize relevant snapshots first, using bounded §9 scalar history and §7 constant-Product share funding. A provider with zero ownership may retain claims. Linked actions resolve both directional Ticks in canonical order, use one shared clock, and preserve the separate Regular clock. Never iterate providers or conversions; no indexer required for accounting.

---

# 25. Settlement cursor

Maintain per-Tick `nextPositionSeq`, `settleCursor`, and active sequence-to-position lookup. A settlement step is bounded:

```text
cursor == nextPositionSeq       → no-op
cursor entry already removed   → cursor++ and stop
ACTIVE entry not mature        → no-op
ACTIVE entry mature            → Close, remove entry, cursor++ and stop
```

Regular Supply/Withdraw/Collect, Use and Swap attempt one source step. Linked Supply/Withdraw/Collect attempt one step per Tick, Direction 0 then Direction 1. Direct Repay/Close processes the target directly when it is the cursor. Otherwise attempt one cursor step before processing the target. A partial Repay keeps its sequence live and the cursor cannot advance past it. Automatic redirection never settles the destination recursively. Explicit `settle` progresses at most one sequence. Current-state previews need not project settlement. New ownership participates in subsequent funding/Close according to settlement-time ownership; historical funded gains are excluded by snapshots.

---

# 26. Portfolio/indexing

Current provider registry contains typed references `(tickId, linked)`; Linked references use canonical Direction 0 ID. Keep entries while positive principal/shares, Exit ownership, funded/fractional claims, vested credit or unsynchronized entitlements exist. Active Term Positions expose remaining Asset, locked Quote and the gross Yield to repay the balance at the read timestamp. At maturity the remaining Yield obligation is zero and Close settles the remaining escrow. Resolved Term Positions are removed with O(1) active-index maintenance. Events reconstruct historical activity; paginated reads should use a common block/slot. Discovery uses onchain Bitmap and optional event-derived metadata; indexers never determine economic validity.

---

# 27. Rounding

Internal allocation uses one X36 model, regardless of provider mode. Principal splits and proportional redemption floor, gross Quote rounds up, Linked Quote allocation ceils relative to actual allocated fill, Exit gross Quote floors, Regular receives residual. Fee and transfer boundaries floor/ceil as specified. Preserve fractional funded claims. Exact sums and wide intermediate arithmetic are mandatory; nonnegative reserves and conservative ownership are invariants. Extreme conversion ratios can amplify principal quantization; prove/test the total economic error envelope, not merely one X36 quantum per split. Retain backed numerical dust, including share-remainder dust on full burn.

---

# 28. Security invariants

- Exact principal identity `T=R+L`, `E<=W`; no negative ownership.
- Sum of shares equals canonical total shares; only Supply/Withdraw change shares; empty share pool has no Linked principal.
- Domain allocations and fees conserve principal and gross proceeds; funding precedes scalar depletion.
- No new provider inherits historical funded gains; claims never exceed funded reserves.
- Capacity reservations preserve admitted Close liveness.
- Bitmap exactly matches executable Available; no provider scan.
- Strict custody backing outside isolated Flash credit; exact final backing; no reentrancy into guarded actions.
- Immutable economics, no oracle, no liquidation, no upgrade authority, no rescue bypass.

---

# 29. Required adversarial tests

Preserve independent exact reference models for Regular/Exit Product-Sum and Linked shared shares. Cover single/mixed domains, directional minting and non-dilution, zero/multiple/final burns, pool reopening, donation independence, historical and fractional claims, repeated synchronization, scale jumps/generation rollover, long alternating conversions, extreme prices, tiny fills, fee floors, Exit-first settlement, cooldown/vesting/reset/forfeiture, partial and complete withdrawals, reservation capacity and counter boundaries, cursor gaps, adversarial settlement ordering, Bitmap, token underpayment/rebase behavior, liability conservation, Flash callbacks/rollback/nesting, and portfolio enumeration. Establish wide accumulator, omitted-tail and cumulative rounding bounds, and measure worst-case bounded execution.

### 29.1 Acceptance requirements

All relevant invariant, differential and regression tests must pass. Validate deployment limits, gas/account compute bounds, token compatibility, and deterministic artifacts on each target runtime. Canonical cross-chain parity concerns token economics, not storage rent/gas or physical layout.

---

# 30. Canonical mental model

> **Asset moves. Quote locks.**

> **Regular: Supply → Yield or collectible Quote. Linked: Supply → Yield and automatic grid reinvestment.**

> **Withdraw liquidity. Collect proceeds.**

Two Ticks · One Pool · Shares · Two Yield Sums · One Timestamp.
