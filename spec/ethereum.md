# yld.cx — Yield Orders Protocol

**Ethereum / EVM Implementation Specification**  
**Version:** 0.5
**Depends on:** `spec/protocol.md`

---

# 1. Target

Ethereum and EVM-compatible chains with Cancun EVM support. ERC-20 tokens only; use WETH for native ETH. Canonical economics, accounting and rounding are defined in [protocol.md](protocol.md).

The immutable deployment consists of `YieldOrders`, its statically linked `YieldOrdersAccounts` library, and independent read-only `YieldOrdersLens`. Core alone owns economic state and custody. No proxy, admin, mutable fee, rescue function or upgrade mechanism.

---

# 2. Compiler

```ts
{
  version: "0.8.38",
  settings: {
    evmVersion: "cancun",
    optimizer: { enabled: true, runs: 200 },
    viaIR: true,
  },
}
```

Use the same settings for default and production builds. Validate EIP-170 runtime and EIP-3860 initcode limits for each deployed component, including constructor arguments for initcode. The target runtime must support transient storage (`TLOAD`/`TSTORE`) used by Flash.

```text
contracts/
  YieldOrders.sol
  interfaces/IYieldOrdersFlashCallback.sol
  libraries/
    Constants.sol
    YieldMath.sol
    ProductSumMath.sol
    Uint512.sol
    TickMath.sol
    YieldOrdersAccounts.sol
  periphery/YieldOrdersLens.sol
```

`YieldMath` holds pure economics; `ProductSumMath` holds scalar and constant-Product share math; `Uint512` provides checked wide arithmetic; `TickMath` provides price, identity, grid and Bitmap; `Constants` owns shared precision/fee/bound constants. `YieldOrdersAccounts` owns shared storage types and reusable provider/scalar accounting. Its four external entry points execute against Core's typed storage through immutable Solidity library linkage; they are not independent custody or authority. Core wraps mutating calls with its economic guards. Settlement domain helpers are internal. Lens consumes Core and the pure libraries; Core never depends on Lens.

---

# 3. Immutable constants

See `Constants.sol`, `YieldMath.sol`, `ProductSumMath.sol`, `TickMath.sol` and canonical protocol §§3, 5, 12–15:

```text
UNIT = 1e36
Q128 = 2^128
BPS = 10_000
MAX_ACCOUNTING_AMOUNT = 1e30
MAX_PRINCIPAL = 1e66
P_PRECISION = 1e66
P_MIN = 1e57
SCALE_FACTOR = 1e9
MAX_SCALE_SPAN = 18
MAX_SCALE_JUMP = 8
SHARE_UNIT = 1e18
MAX_TOTAL_SHARES = 1e48
SPACING = 100
YIELD_FEE_DIVISOR = 100
TRADE_FEE_DIVISOR = 1000
LINKED_FEE_DIVISOR = 10000
FLASH_FEE_DIVISOR = 10000
SECONDS_PER_DAY = 86400
MAX_TIMESTAMP = 9223372036854775807
MAX_DURATION_DAYS = floor(MAX_TIMESTAMP / SECONDS_PER_DAY)
```

`FEE_TO` is an immutable nonzero address distinct from Core. Internal constants need not have public ABI getters.

---

# 4. Pair and Tick identity

```solidity
pairId = uint256(keccak256(abi.encode(token0, token1, stepTicks, durationDays)));
tickId = uint256(keccak256(abi.encode(pairId, direction, priceTick)));
```

Types in encoding: sorted `address` tokens, `uint16 stepTicks`, `uint64 durationDays`, `uint256 pairId`, `uint8 direction`, `int32 priceTick`. Pair creation is permissionless and requires spacing 100 and positive supported duration. Tick creation requires existing Pair, valid aligned directional price and uniqueness. Price uses canonical TickMath Q96-to-Q128 rounding. Link counterpart is `(pairId, 1-direction, stepTicks-priceTick)` and both Ticks must exist for Linked provider actions. The direction-0 Tick is the canonical Linked key.

Bitmap: `mapping(pairId => mapping(direction => mapping(int16 word => uint256)))`; compressed Tick uses signed floor word and nonnegative bit. Pair's uint256 summary contains 70 bits per direction, word indices -35..34. Only `availableX36 >= UNIT` sets a bit. Update summary when leaf emptiness changes. Asset/Quote derive from Pair and direction, not duplicated Tick storage.

---

# 5. Reference storage

`YieldOrdersState` in `libraries/YieldOrdersAccounts.sol` defines the canonical storage types. Core holds one typed `State`.

```text
Pair { token0, token1, stepTicks, durationDays, exists, bitmap }
```

## 5.1 Tick

```text
pairId, direction, priceTick, exists, priceX128
availableX36, workingSupply, exitWorkingX36, linkedPrincipalX36
totalShares               // canonical direction 0 only
linkedYieldSum            // directional
active: Domain            // Regular only
exit: Domain              // shared Exit
assetReserve, quoteReserve // exact wide X36 funded claims
quoteEscrow               // raw
swaps, nextPositionSeq, settleCursor // uint64
```

Derived: `T = availableX36 + workingSupply*UNIT - exitWorkingX36`, `R = T-linkedPrincipalX36`, executable `availableSupply = availableX36/UNIT`. No separate persistent LinkedPool or per-Tick liability cache.

## 5.2 Domain

```text
Sums { asset, yield, quote: Uint512.Value }
Domain { P: uint256, scale: uint128, generation: uint128, sums: Sums }
Snapshot { principalX36, P, scale, generation, sums }
Account { snapshot: Snapshot, claims: Sums }
```

`Uint512.Value` is `{hi:uint256, lo:uint256}` representing `hi*2^256+lo`. Economic claims/reserves use X36; accumulators may use higher mathematical scaling. Active Asset sum is unused. Use bounded wide intermediates for historical gain calculation.

---

# 6. Historical scale state

```text
scaleSums[tickId][domainKind][generation][scale] = Sums
generationMeta[tickId][domainKind][generation] = { finalScale, finalized }
```

`domainKind`: Active=0, Exit=1. Persist the leaving scale before denomination change or finalization; skipped scales have zero sums. Old-generation claims read their own finalized scale directly. Current-scale sums live in Tick. Never loop over generations.

---

# 7. ProviderPosition

```text
ProviderPosition { active: Account, exit: Account, creditX36: uint128, timestamp }
LinkedPosition   { shares, timestamp, legs: LinkedLeg[2] }
LinkedLeg        { checkpoint: Uint512.Value, owedX36: Uint512.Value,
                   creditX36: uint128, sumRemainder: uint128, exit: Account }
ProviderRef      { tickId, linked }
```

Regular storage is keyed by directional Tick and owner; Linked by canonical Tick and owner. Each Linked leg corresponds to direction 0 or 1. The global Exit domain is shared; provider snapshots remain separate by mode. Credit and remainder are less than UNIT. All owed amounts and claims use X36. Maintain one typed provider registry and index for both modes; active Use positions have their own indexed list.

---

# 8. Provider synchronization

Use `ProductSumMath.principalX36`, `accruedGainX36`, `fundingDelta` and `accruedShares`. Scalar synchronization reads at most 19 historical scale records once for applicable streams, subtracts snapshot sums at the first scale, evaluates canonical Horner recurrence from `protocol.md` §9, then refreshes snapshot. Principal scale distance >8 yields zero canonical X36 principal. Keep old funded gains on generation rollover.

Linked synchronization uses constant Product `UNIT` with share denominator. The per-leg checkpoint remainder carries sub-X36 gain between synchronizations. Full provider share burn clears only this mathematical remainder; dust stays backed. Zero-share accounts still retain economic claims and Exit state.

---

# 9. Accounting bounds

Apply the canonical funding and omitted-history bounds in `protocol.md` §12, including `availableX36 + (workingSupply + counterpart.quoteEscrow)*UNIT <= MAX_PRINCIPAL` for valid counterpart (zero if nonexistent), positive Quote and full-term Yield, share mint cap, uint64 sequence/Swap admission, and maturity bounds. Do not narrow cumulative sums, funded reserves, claims or liabilities to single-transaction amount bounds. Counter exhaustion must not prevent existing position resolution. Use `uint128` generation/scale and appropriate checked two-/three-limb arithmetic.

The principal-based bound on Repay count can exceed `2^128`. For the EVM chain envelope with uint64 block numbering and gas limits, lifetime block-accounted gas is less than `2^128`. Every scalar generation change or scale jump emits a log that costs at least 375 gas before refunds. The 20% refund cap leaves at least 300 block-accounted gas per transition, and a scale jump adds at most 8. Therefore both counters fit uint128 even with repeated Repay in the same block or Multicall. This bound uses the [execution header limits](https://github.com/ethereum/go-ethereum/blob/master/core/types/block.go), [EVM log cost](https://ethereum.github.io/yellowpaper/paper.pdf) and [refund rules](https://eips.ethereum.org/EIPS/eip-3529).

---

# 10. Product update

Use `ProductSumMath.depletedProduct` with the smallest scale jump 0..8 that preserves `P >= P_MIN`; floor only after applying the selected scale multiplier. On actual domain exhaustion persist sums/final scale, increment generation, reset Product, scale and sums. A Regular Active generation depends on Regular principal, not total Active including Linked.

---

# 11. Gain update

Use `fundingDelta(gainX36, P, domainPrincipalX36)` before scalar depletion. Linked directional Repay funding uses `fundingDelta(gainX36, UNIT, canonical.totalShares)`; no Product update or conversion history for shares. Funding/reserve attribution must exactly match settlement allocations.

---

# 12. Economic ABI

The published JSON ABI is authoritative for Solidity types, tuple layouts and event signatures. Economic interfaces:

```solidity
function supply(uint256 id, uint256 amount, bool linked, uint256 minOwnershipOut,
                uint256 deadline, address referrer) external returns (uint256 ownershipOut);
function withdraw(uint256 id, uint256 amount, bool linked, uint256 minAssetOut,
                  uint256 minQuoteOut, uint256 deadline) external returns (uint256 assetOut, uint256 quoteOut);
function collect(uint256 id, bool linked) external returns (uint256 assetOut, uint256 quoteOut);
function use(uint256 id, uint256 assetAmount, uint256 maxFullTermYieldAsset,
             uint256 deadline, address referrer) external returns (uint256 positionId);
function repay(uint256 positionId, uint256 assetAmount, uint256 maxYieldAsset) external returns (uint256 assetPaid, uint256 quoteUnlocked);
function swap(uint256 id, uint256 assetAmount, uint256 maxQuoteIn, uint256 minAssetOut,
              uint256 deadline, address referrer) external returns (uint256 quoteIn, uint256 assetOut);
function close(uint256 positionId) external;
function flash(address token, uint256 amount, bytes calldata data) external;
```

Supply amount is raw Asset in both modes; ownership output is raw principal (Regular) or shares (Linked). Withdraw amount is raw principal (Regular) or shares (Linked); `type(uint256).max` selects all. Withdraw minimums refer to immediate principal only, before adding vested Yield. Asset/Quote outputs follow the input Tick direction, even for Linked actions. `repay` requires a positive raw Asset amount and caps it at the remaining principal. Use `type(uint256).max` for full Repay. The Yield cap applies to gross Yield. Swap amount is gross Asset consumed; minimum protects actual net Asset output. Close has no return value.

Infrastructure:

```solidity
getPair(address a, address b, uint16 stepTicks, uint64 durationDays)
createPair(address a, address b, uint16 stepTicks, uint64 durationDays)
createTick(uint256 pairId, uint8 direction, int32 priceTick)
settle(uint256 id)
collectProtocolFees(address token, uint256 amount)
multicall(bytes[] data)
```

---

# 13. Supply

Core validates deadline and prepares one settlement step for Regular, or one per Linked leg in canonical order. Accounts checks amount/capacity, resolves minimum ownership output, pulls Asset, and updates provider ownership and Available. Regular uses synchronized principal; Linked uses directional minting and refreshes both Yield checkpoints. Update registry and exact liabilities, check backing and emit `Supplied`. Reset only applicable timestamp.

---

# 14. Withdraw

Accounts synchronizes applicable ownership and Exit accounts, enforces cooldown, calculates exact X36 principal split using `YieldMath.proportional`, moves Working into Exit, retains fractional Available as funded Exit Asset claim. Max Regular redeems full synchronized X36 principal; Linked redeems proportional basket. Use common vesting/forfeiture math and preserve vested credits. Check both raw minimum principal outputs. Reconcile all affected Ticks, transfer actual amounts, check backing, emit `Withdrawn`. Timestamp unchanged.

---

# 15. Use

One source settlement step, then validate deadline, available raw amount, Quote, full-term Yield, user cap, maturity and counterpart capacity reservation. Pull Quote, create ACTIVE Term Position and sequence, move Available to Working, update escrow and liabilities, push Asset, emit `UseOpened`. No frozen Close fee. Term state stores `tickId`, `tickSeq`, `user`, status, remaining raw Asset and Quote, original Asset and full-term Yield, and opening and maturity timestamps. The original Asset fits in uint128 and shares a slot with the timestamps.

---

# 16. Repay

Only the ACTIVE position owner before maturity. Resolve the cursor as §23. Apply the capped amount, proportional Quote unlock, single-ceiling gross Yield and floored 1% fee from `protocol.md` §14. Compute the Yield using the original principal and Yield across all repayments. Allocate net Yield on the repaid portion using X36 Exit/Active/Regular/Linked proportions. Fund Exit Asset/Yield before depletion and fund Regular Yield and the Linked directional Sum. Return the Active portion to Available, reduce Working/Exit and release the calculated Quote escrow. Update exact liabilities, push unlocked Quote and verify backing. Partial Repay keeps the position live with reduced principal and escrow. Full Repay removes the Term and active index. Emit `TermRepaid` and return actual Asset paid and Quote unlocked.

---

# 17. Swap

One source settlement step. Quote is ceiled raw; taker fee `floor(assetAmount/1000)` reduces actual Asset out. Enforce maximum Quote, minimum Asset and deadline. `YieldMath.quoteConversion` allocates gross fill/Quote and per-domain fees, with Exit zero. `_convertActive` funds Regular Quote before depletion and redirects Linked net Quote to counterpart Available, checking capacity. Reduce source Available, update Bitmap, reconcile both affected Ticks, transfer net Asset and check backing. Return `(quoteIn, assetOut)`, emit `Swapped` with full conversion details.

---

# 18. Close

At/after maturity, permissionless. Settle the remaining Asset and Quote. Allocate Exit first using the same `quoteConversion`, with actual domain fees (Regular/Exit 0.1%, Linked 0.01%). Reuse `_convertActive`; fund Exit Quote before Exit depletion. Decrease Working/Exit and escrow, delete Term state. Consume incoming reservation; no recursive destination settlement, share mint or fee transfer. Reconcile both affected Ticks and check backing. Emit `Closed`; no return data required.

---

# 19. Collect

Synchronize claims and apply one common vesting calculation. Regular collects eligible same-token Asset and Quote streams. Linked collects both legs; opposite-leg Exit Quote combines with current-leg Asset-denominated claims. Deduct exact claim/reserve debits, retain residual fractions, preserve unconditional vested credits, reset applicable timestamp. Reconcile and transfer raw payouts; emit `Collected`. No Collect fee.

---

# 20. Custody and liabilities

`State._tokenLiability` maps token to exact X36 `Uint512.Value`. Derive Tick Asset liability as `availableX36+assetReserve`, Quote liability as `quoteEscrow*UNIT+quoteReserve`. Snapshot affected Tick liabilities transaction-locally and apply exact changes to aggregate; no persisted per-Tick cache. Reconcile cross-Tick redirection once per affected Tick. `tokenLiabilityX36(token)` exposes exact wide amount; `tokenLiability(token)` exposes required raw backing, ceiled once across all Ticks. Working outside custody is not backed Asset liability; redirected Linked Quote is not counted twice.

`collectProtocolFees(token, amount)` is permissionless, rejects zero and active Flash, transfers only to immutable `FEE_TO`, verifies actual receipt and post-transfer backing. Offchain calculate positive surplus as Core balance minus required backing. No accrued-fee counter. Donations and positive rebases may contribute to surplus. Unsafe collection reverts atomically.

---

# 21. Token support

ERC-20 only. `_pull` requires at least requested receipt; credit only requested amount. `_push` requires recipient receives at least requested amount and post-action backing remains sufficient. Excess transfer receipt is surplus. Unsupported: underpaying transfers, deficits from negative rebases, dishonest balance reporting, incompatible callback behavior. No rescue/admin bypass. Fee recipient restrictions affect fee collection, not ordinary settlement. Flash uses stricter exact transfer checks, not the general at-least policy.

---

# 22. Reentrancy / Multicall

Core economic entry points are individually `nonReentrant`; Multicall does not hold a guard across the batch. Each subcall enters/exits independently. Use Withdraw before Collect because Collect resets timestamp. Internal helpers handle automatic settlement without re-entering guarded external functions.

## Flash

```solidity
interface IYieldOrdersFlashCallback {
    function onYieldOrdersFlash(address token, uint256 amount, uint256 repayAmount, bytes calldata data) external;
}
```

Core's guarded start verifies nonzero token/amount, no active Flash, initial backing and physical availability, records token/amount in shared transient storage, and verifies exact Core debit and borrower receipt. Callback executes outside the guard so the borrower may use protocol actions. Borrower authenticates Core and approves `repayAmount = amount + floor(amount/10000)`. Guarded finish pulls exact repayment, clears transient credit and verifies final backing. Only that token may temporarily be underbacked by at most amount. Nested Flash and fee collection during active Flash revert. Any failure reverts the entire transaction. No persistent Flash credit.

---

# 23. Position order and active storage

Global `nextPositionId` starts at 1; each Tick has uint64 sequence and cursor. `tickPositionId` maps live sequence to active ID. `settle` progresses at most one cursor sequence (removed entry, mature live entry, or no-op). Regular actions settle source once; Linked provider actions settle direction 0 then 1 once each. Direct Repay/Close processes the target directly if it is the cursor, or attempts one cursor step before processing a different target. Partial Repay retains the position and sequence lookup. Full Repay and Close delete both, remove the owner active-list entry by swap-and-pop and advance the cursor when resolving its original target. No loops or permanent terminal state.

---

# 24. Events

Use the generated ABI as the exact log schema. Canonical events:

| Event | Information |
| --- | --- |
| `PairCreated` | pair ID, sorted tokens, spacing, duration |
| `TickCreated` | Tick ID, Pair, direction, priceTick |
| `Supplied` | Tick, owner, linked, assetIn, ownershipOut, referrer |
| `Withdrawn` | Tick, owner, linked, sharesBurned, directional principal/Exit X36, actual outputs, forfeited X36 |
| `Collected` | Tick, owner, linked, actual outputs |
| `UseOpened` | Position ID/sequence, Tick, user, raw principals, full-term Yield, opening/maturity, referrer |
| `TermRepaid` | Position identity, repaid Asset principal, unlocked Quote, `RepayResult`, remaining Asset principal (zero on full Repay) |
| `Closed` | Position identity, caller, raw Quote, `Conversion` |
| `Swapped` | Tick, taker, gross Asset, `SwapResult`, referrer |
| `DomainScaleChanged` / `DomainGenerationFinalized` | scalar accounting metadata |
| `Flash` | borrower, token, amount, fee |
| `ProtocolFeesCollected` | token, requested amount |

`RepayResult` contains gross Yield, Yield fee, Exit fill X36, funded Yield allocation X36. `Conversion` contains fillX36, proceedsX36 and raw fees; each allocation has `regular`, `linked`, `exit`. `SwapResult` adds raw Quote in, net Asset out and taker fee. Detailed settlement data belongs to events, not duplicate compatibility return structs. Historical Use state comes from logs, not retained storage.

---

# 25. Views and product simulations

Core readers:

```text
getPair(a,b,stepTicks,durationDays), pairs(pairId), getTick(id)
getEarnPosition(owner,id,linked), getEarnPositions(owner,offset,limit)
getPosition(positionId), getUsePositions(owner,offset,limit)
getDomain(id,kind), scaleSums(...), generationMeta(...)
tickBitmap(pairId,direction,word), tickPositionId(id,seq), nextPositionId()
tokenLiability(token), tokenLiabilityX36(token), quoteUse(id,amount), pendingSettlement(id)
```

`getTick` returns raw executable Available and raw Working, X36 Available/Regular/Linked/Exit Working, configuration and canonical total shares (zero on noncanonical Tick). `getEarnPositions` returns typed `{tickId, linked}` refs; Linked refs are canonical. `getEarnPosition` returns shares, timestamp and one Regular leg or two canonical Linked legs; each leg has Tick ID, principalX36, Exit principalX36, Exit claims X36, Active Quote X36, outstanding Yield X36 and vested credit. Wide values must be decoded as `hi*2^256+lo`, not JS floating point. Keep live claims discoverable with zero whole-raw principal. `getPosition` and the Lens portfolio expose `assetAmount` and `quotePrincipal` as the remaining raw principal and locked Quote. `originalAssetAmount` and `fullTermYieldAsset` provide the opening rate. `remainingYieldAsset` is the gross Yield to repay all remaining Asset at the read timestamp, or zero at and after maturity. Resolved Term reads revert `NotFound`.

## Lens

`YieldOrdersLens` binds immutable `CORE`, has no economic authority. It exposes:

```text
getReference(pairId)
getTicks(pairId,direction,fromTick,toTick,limit)
getMarket(pairId,radius,limit)
getMarkets(pairIds,radius,limit)
getPortfolio(owner,offset,limit)
previewSupply(id,amount,linked)
previewWithdraw(owner,id,amount,linked)
previewCollect(owner,id,linked)
previewUse(id,assetAmount)
previewSwap(id,amount)
```

Bitmap discovery returns occupied levels within inclusive directional bounds and a next inclusive Tick cursor. Best Ask is the smallest direction-0 available price; normalized best Bid is negative of the smallest direction-1 price. Midpoint `referenceTickX2 = bestBidTick + bestAskTick` only when both sides exist and are not crossed. This is informational, never an oracle. Limits: 64 levels per side/query, 16 markets, 256 total levels (`count*limit*2`), 32 positions per Earn and Use list per portfolio page. Pin paginated reads to one block; increment portfolio offset by limit while `hasMore`.

Lens previews use current state, shared math and pending-settlement indicators. `pendingSettlement` reports an active mature cursor entry. Simulate actual Core calls with caller, balances, allowances and limits, optionally via Multicall with post-action reads. Each action enforces its own settlement. For Use, capture the new position ID or read `nextPositionId` before a fixed-block batch. A partial Repay can be followed by `getPosition` to read the residual. Full Repay and Close delete the target, so a subsequent `getPosition` reverts. Core `repay` returns amounts and `swap` returns actual input and output. Use transaction logs for detailed partial and terminal allocations.

---

# 26. Product-Sum tests

Run independent Scalar and Linked reference tests; cover historical Horner equality, precision and tail bounds, generations, scale jumps, share valuation/mint/burn/remainder, full withdrawals, combined same-token claims, fee and allocation rounding, mixed domains, capacity, Bitmap, discovery, Flash and token compatibility. Preserve actual simulation/transaction consistency. Measure worst-case gas, including stale history, mixed settlement and Lens query bounds. Tests and deployment limits are acceptance requirements, not inferred from documentation.

---

# 27. Deployment gate

Use deterministic deployment settings in `protocol/ethereum/deployments/config.json` (`version: "0.5"`, namespace `yld.cx-v0.5`). Manifest records Core, `libraries.YieldOrdersAccounts`, Lens, immutable fee recipient, salts, creation/runtime hashes, compiler and network IDs. Deploy/link Accounts at its committed immutable address, deploy Core with FEE_TO, deploy Lens bound to that Core; verify actual code, linkage, constructor immutables and chain support before treating manifest entries as live. Use the published ABI/configuration for integration. Validate runtime/initcode sizes, numeric bounds, regression and independent security review. No mutable external dependency or proxy.
