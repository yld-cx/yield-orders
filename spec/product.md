# yld.cx — Yield Orders

**Product Specification**  
**Version:** 0.5
**Targets:** Ethereum / EVM + Solana
**Depends on:** `spec/protocol.md`

---

# 1. Product summary

> **yld.cx — liquidity rental markets.**  
> **trade or rent tokens at your price.**

The product presents Yield Orders as its own trading/liquidity primitive, not conventional lending.

Yield Orders unlocks OTC-style trading for more tokens: limit orders that can earn Yield while waiting, liquidity rentals for long or short positions, and Linked positions that automatically reinvest trading proceeds across two corresponding Ticks.

Supplier:

```text
Regular → posts Asset at a price
Linked  → supplies Asset to a two-sided yield position
```

Taker:

```text
Use  → receive Asset temporarily and lock Quote
Swap → accept the price immediately
```

Use outcomes:

```text
Repay → Asset + Asset Yield
Close → Quote at posted price
```

Regular providers collect Quote proceeds; Linked providers automatically reinvest net conversion proceeds into the corresponding opposite Tick.

Core protocol framing:

> **Asset moves. Quote locks.**

---

# 2. Internal accounting is invisible

Yield Orders retains Product-Sum pooled accounting internally, with shared shares for Linked ownership.

Users MUST NOT see:

```text
P
scale
generation
gain sums
snapshots
fixed-point principal remainder
historical scale state
raw share units
```

The product deals only with economic amounts:

```text
Active liquidity
Available
In Use
Resolving
Claimable
```

Show a Linked position as one position with two underlying token balances. Shares are internal ownership units, not a separately transferable token. The SDK uses them for Linked Supply and Withdraw; the user selects token amounts and withdrawal percentages.

---

# 3. Supplier mental model

Supplier liquidity has:

```text
Active
├── Available
└── In Use

Resolving
└── withdrawn In Use principal

Claimable
├── Exit Asset
├── currently collectible Asset Yield
└── Quote proceeds
```

Uncollected Yield may continue vesting over the Tick duration.

Withdraw:

```text
selected Active ownership
├── proportional Available → Asset now
└── proportional In Use    → Resolving
```

Regular positions have one directional Active balance. Linked positions have a proportional basket of both tokens; both legs participate in withdrawal. Linked conversion proceeds stay Active in the opposite Tick, rather than becoming collectible Quote.

Collect:

```text
resolved Exit Asset
+ currently collectible net Asset Yield
+ Regular active Swap/Close Quote
+ Exit Close Quote
```

Linked Collect can return both tokens. Regular and Linked vesting clocks are independent. No raw share terminology in normal UX.

---

# 4. Ask / Bid

For:

```text
TOKEN | USDC
```

Ask:

```text
Asset = TOKEN
Quote = USDC
```

Bid:

```text
Asset = USDC
Quote = TOKEN
```

Canonical rule:

> **Yield denomination = Asset. Swap settlement denomination = Quote.**

Pair inversion changes display orientation, not underlying Pair identity. Price selection aligns to the Pair grid (100 ticks). For Linked ownership the corresponding opposite Tick uses `stepTicks - priceTick` in the opposite direction. Display both prices in the selected human-readable denomination, respecting token decimals.

---

# 5. Duration

The official UI uses `7D` markets for Supply, Use and Yield Book discovery.

Protocol supports positive whole-number day durations. Duration and grid spacing are immutable Pair configuration; both Linked legs share them.

Use freezes the original full-term Asset Yield quote. Partial Repay preserves the opening rate and maturity.

Actual Repay Yield:

```text
grows with elapsed time
minimum billable interval = 1 second
```

Close pays no Asset Yield.

---

# 6. Navigation

```text
yld.cx | Yield | Orders
```

Right:

```text
Network | Wallet
```

Routes:

```text
/                 → Yield / recent markets
/market/open      → Open Market form
/market/:pair     → symmetric market
/orders           → connected-wallet Provide and ACTIVE Use positions
```

---

# 7. Networks

Target selector:

```text
Ethereum
Base
Robinhood
Solana
More...
```

Liquidity is deployment-local.

No implicit cross-chain aggregation.

---

# 8. Yield page

Show **Open Market** next to market search; it navigates to `/market/open`.

Recommended:

```text
Market
Ask Liquidity
Ask Yield*
Bid Liquidity
Bid Yield*
Active Uses†
Network
```

Footnote:

> **\* Yield is earned when Used liquidity Repays. Close/Swap settles Quote instead.**

`Active Uses†` is optional market analytics. If shown, its source MUST be explicit (for example, an optional indexer / event-derived activity view or a future dedicated O(1) counter). The product MUST NOT imply that the protocol scans Term Positions or `tickPositionId` to calculate it, and execution never depends on this metric.

Yield is the marginal current Asset Yield reference.

A concrete Use preview is authoritative for its entered amount, subject to execution state and limits.

## Open Market

`/market/open` is a dedicated, simple form page (not a modal):

```text
Token A
Token B
```

Look up the unordered token pair and configuration on the selected network using canonical onchain state (default spacing 100, duration 7 days):

```text
Market exists     → [View Market]   → /market/:pair
Market not found  → [Create Market] → create the pair, then /market/:pair
```

Creation is permissionless; `yieldlist.json` listing is not required. Reject identical tokens and invalid or unsupported token inputs. Show **⚠ Unlisted** for tokens outside the registry, without blocking permissionless creation.

A newly created market may have an empty Yield Book. The first provider chooses Ask/Bid, aligned price, and amount on the market page; create the required Tick if absent before Supply. For Linked Supply create its valid counterpart if absent. Market creation alone does not provide liquidity or create a Tick.

---

# 9. Market page

Layout:

```text
[Post Ask / Post Bid]   [Yield Book]   [Use / Swap]
```

**Pair orientation:** The UI SHOULD select a sensible default Quote token and allow users to invert the displayed pair and price denomination. Inversion MUST NOT change the underlying onchain market identity.

Yield Book:

```text
Price
Available Liquidity
In Use
Current Yield
```

`Available Liquidity` means executable active Available. `In Use` means active Working only. Regular and Linked share this depth; do not sum overlapping ownership and execution liquidity.

Resolving Exit Working is not executable depth.

Pending Resolving does not pause the market.

Discover occupied levels through the Pair Bitmap and bounded Lens reads. Normalize the best Bid and Ask to one price orientation. If either side is absent or the book is crossed, do not imply that a valid midpoint exists. Reference prices are informational, not protocol oracles.

---

# 10. Supply

Supplier chooses:

```text
side
price
amount
Regular / Linked
```

Duration: `7D` by default.

Preview:

```text
You supply
Price
Active available liquidity
Active in-use liquidity
Current Yield
```

For Linked show the corresponding opposite price and resulting proportional underlying balances; explain that one-token Supply can join a basket that already holds both tokens. The adapter protects minted ownership with minimum output and deadline. Avoid raw share display.

Preferred wording:

```text
Yield when used and returned
```

No guaranteed APY. Every Supply (including a top-up) restarts Yield vesting for that ownership position's outstanding uncollected Yield. Show currently collectible Yield and the time to full vesting; Collect before additional Supply is optional. Do not reset unrelated Regular/Linked clocks.

---

# 11. Use

Panel:

```text
Receive Asset
Lock Quote
Duration
Current Yield
Max {Duration} Yield
Maturity
Solana account deposit (when applicable)
```

Example:

```text
Receive              1,000 TOKEN
Lock                12,000 USDC
Duration                [7D ▾]
Current Yield          0.20% / day
Max 7D Yield             14 TOKEN
Yield paid now              0
```

Exit / Resolving never disables Use when sufficient active Available exists, subject to protocol admission and capacity bounds. Ownership mode does not change the taker's Use action.

On Solana, opening a Use creates a temporary TermPosition PDA and therefore locks a small SOL account deposit. The preview MUST surface that deposit separately from Quote Principal and protocol fees. It is returned to the stored rent payer on full Repay; if the position expires and is Closed, the reclaimed SOL goes to the caller who performs settlement.

---

# 12. Repay

Before maturity, choose an Asset amount to repay (partial or Max):

```text
Return Asset
Current Yield Due
Total Asset to Return
Unlock Quote
Remaining Asset
Remaining locked Quote
```

The taker transfers:

```text
Selected Asset principal
+ gross accrued Asset Yield for that amount
```

The protocol fee is 1% of gross Yield per Repay, rounded down to raw units.

Quote unlocks proportionally to the current remaining Asset and locked Quote, rounded down to raw units. Small partial repayments may unlock zero Quote; full Repay unlocks all remaining Quote. Gross Yield uses the original Asset principal and full-term Yield, prorated by the repaid amount and elapsed time as defined in `spec/protocol.md` §14. Max selects the entire remaining Asset using the native full-repayment sentinel.

Product wording:

> **Return earlier, pay less Yield.**

Principal itself is never charged a protocol fee.

Partial Repay keeps the ACTIVE Use position in Orders with the same identity and maturity and reduced Asset and locked Quote. Full Repay removes it. Historical Repay activity is event / transaction history.

On Solana, partial Repay retains the TermPosition PDA and its deposit. Full Repay closes the PDA and returns its SOL account deposit to the stored rent payer.

---

# 13. Close

At/after maturity:

```text
Expired / Closeable
```

Preview:

```text
Remaining Asset stays with Use user
Remaining locked Quote settles
Asset Yield due      0
Maker fee            0.1% Regular / Exit, 0.01% Linked
Provider Net
position removed from active state
```

Close fee is calculated from actual settlement allocation, not frozen when Use opens. Exit and Regular receive collectible net Quote; Linked net Quote becomes opposite-Tick principal. No Close taker fee.

After successful Close the Use position disappears from current Orders state. Historical Close activity is event / transaction history.

On Solana, the closed TermPosition PDA's reclaimed SOL goes to the caller that performs Close, including an automatic Close triggered by another economic action. This is storage recovery, not a protocol fee.

---

# 14. Immediate Swap

Show:

```text
Receive (net Asset)
Pay (Quote Principal)
Price
Execution: Immediate
Taker fee · 0.1% Asset
Maker fee · 0.1% Regular / 0.01% Linked Quote
```

Also:

```text
No term
No locked principal
No Repay
No Term Position
No Asset Yield
```

Taker pays full Quote Principal and receives gross Asset less its raw-unit taker fee. Maker fees are deducted from the corresponding gross Quote allocations. Linked net proceeds are reinvested; Regular net proceeds are collectible. Show the actual preview/simulation for the entered amount; raw-unit rounding affects effective fees.

---

# 15. Unified fee UX

Canonical fee schedule:

| Action | Fee |
| --- | --- |
| Repay | 1% of gross Asset Yield |
| Swap taker | 0.1% of gross Asset |
| Regular Swap / Close maker | 0.1% of allocated Quote |
| Linked Swap / Close maker | 0.01% of allocated Quote |
| Exit Close | 0.1% of allocated Quote |
| Flash | 0.01% of borrowed amount |

No fee on:

```text
Repay Asset principal
Repay Quote refund
Collect
Withdraw principal
```

Withdraw forfeits attributable unvested funded Yield. Fees are immutable, rounded down to raw units, and separate from gas / storage deposits. Flash is an integration primitive, not an additional required product panel.

---

# 16. Orders — Provide

Example:

```text
TOKEN | USDC · Ask · 7D
Price                12.00 USDC

Active
Available              700 TOKEN
In Use                  300 TOKEN

Your Active Liquidity 1,000 TOKEN

[Withdraw]

Resolving
In Use                  120 TOKEN-equivalent

Claimable
Exit Asset               40 TOKEN
Allocated Yield (net)     5.94 TOKEN
Collectible Yield now      [preview] TOKEN
Yield fully collectible    [time remaining]
Exit Quote              960 USDC
Swapped               6,000 USDC

[Collect]
```

Regular `Your Active Liquidity` is the current compounded directional principal. Linked shows one position with both prices and both underlying balances, Available / In Use per leg, Resolving, and claimable amounts in both tokens. Linked Active conversion proceeds appear in Active balances, not in `Swapped` collectible Quote. Completed profitable trading cycles can grow the underlying principal without Collect or additional Supply. Rental Yield remains separately collectible; principal growth and profit are not guaranteed. Optional range P&L uses current holdings and claims, historical deposits and payouts, and reference prices; current balances alone do not establish profit.

Hide internal sub-raw principal and mathematical remainder; retain positions with fractional ownership or funded claims even when whole-raw display is zero. Show ownership mode where it matters; use one Provide list.

---

# 17. Withdraw UX

Controls:

```text
25%   50%   75%   Max
```

Adapter converts percentage to raw principal for Regular or shares for Linked using current synchronized ownership. Linked withdraws the proportional basket, not an arbitrary one-token amount. Both modes use a deadline and minimum immediate principal outputs in the input Tick's Asset/Quote orientation; minimums exclude vested Yield paid in the same Withdraw.

Preview:

```text
Withdraw                 50%

Receive principal now   [amount(s)]
Collectible Yield out   [preview]
Unvested Yield          [preview]
Move to Resolving       [amount(s)]
```

Explanation:

> Available liquidity and vested Yield attributable to withdrawn principal are received now. Unvested Yield attributable to the withdrawal becomes an Asset protocol fee. In Use principal moves to Resolving; Repay resolves it as Asset + Yield and Close as Quote.

Max selects the entire synchronized Active ownership (including fractional Regular principal, or all Linked shares). Use the chain's full-withdrawal sentinel (`uint256.max` on EVM), not a whole-raw rounded preview. Any sub-raw Available payout becomes a funded claim, not remaining Active ownership merely due to raw-unit truncation. Preserve limits when refreshing changed previews. No raw share or dust-burn UX.

---

# 18. Collect

Collect everything currently claimable. Net Asset Yield becomes collectible linearly from the last Supply or Collect over the Tick duration; principal and Quote proceeds do not vest. Previously vested fractional credits remain unconditional.

```text
Regular Asset: Exit Asset + eligible Active/Exit Yield and credits
Regular Quote: Active Swap/Close proceeds + Exit Close proceeds
Linked: eligible claims from both directional legs, grouped by token
```

All Yield is already net of the 1% Repay fee; Quote proceeds are net of applicable Maker fees. Linked Active principal is not collectible Quote. Collect charges no fee.

Collect may occur before Resolving is complete. Each Collect resets the position timestamp and restarts vesting of remaining uncollected Yield. Multiple Collects at the same timestamp release no additional newly vested Yield. Collect before a new Supply is optional; Supply always resets the applicable timestamp.

---

# 19. Withdraw before Collect

Supported:

```text
Withdraw first
Collect later
```

Withdraw releases currently collectible Yield attributable to withdrawn Active ownership and reclassifies its unvested remainder as an Asset protocol fee. Previously settled principal/Quote proceeds and outstanding Yield not attributable to withdrawn ownership remain claimable according to the existing rules.

After Max Withdraw:

```text
Active ownership = 0
Resolving       >= 0
Claimable       >= 0
```

A sub-raw funded claim MAY exist internally and remains hidden from normal UX.

---

# 20. Withdraw & Collect

Optional convenience:

```text
Withdraw & Collect
```

EVM:

```text
Multicall (Withdraw first, then Collect)
```

Solana:

```text
atomic instruction composition where limits permit
```

Semantics remain two canonical actions. Collect resets the timestamp; collecting first and then withdrawing the same ownership at the same blockchain timestamp will fail the withdrawal time check. Adapters MUST preserve the `Withdraw → Collect` ordering and surface a dedicated timestamp/cooldown error rather than silently retrying or reversing the calls.

---

# 21. Orders — Use

ACTIVE Use:

```text
Market
Side
Remaining Asset
Remaining locked Quote

Current Yield
Current Yield Due
Max Yield (opening rate, remaining Asset)

Opened
Maturity
Status
```

Before maturity:

```text
[Repay]
```

At/after maturity:

```text
[Close]
```

Close is permissionless.

Orders — Use is current-state only. Partial Repay updates the current balances without removing the position. Once full Repay or Close succeeds, the resolved position is removed rather than displayed with a terminal status. Historical activity may be shown by an optional event / transaction-history surface.

---

# 22. Orders

Orders is a **current position** view for the connected wallet, not a permanent historical ledger.

Tabs: `Provide | Use`.

Provide shows Regular and Linked positions with Active liquidity, Resolving liquidity, or uncollected claims. Use shows ACTIVE Uses only.

Filters:

```text
All
Active
Ask
Bid
Market
Network
Wallet
```

ACTIVE Use identity:

```text
EVM     → numeric positionId
Solana  → TermPosition PDA / sequence
```

Provider identity includes directional/canonical Tick and ownership mode. Linked is a single two-leg position, not two duplicate Orders entries.

The product MAY group Linked positions across multiple canonical Ticks by network, owner, Pair and shared timestamp to display a single range. Regular positions remain individual. Grouping is presentation only, not a permanent position identity; Supply and Collect reset timestamps, so group membership can change or merge. Group-wide actions MAY be composed atomically where supported; preserve Withdraw before Collect and the identity of each underlying position.

Position IDs / sequences are never reused, but resolved Term Position state is removed:

```text
Partial Repay → remains in Orders with reduced balances
Full Repay    → disappears from Orders
Close         → disappears from Orders
```

Historical Repaid / Closed activity belongs to optional transaction / event history, not canonical Orders state.

Always show network context.

---

# 23. Product previews and SDK interface

The SDK uses canonical protocol calls and shared mathematical previews. Automatic settlement is protocol-enforced: the official client does not prepend `settle()` merely to make an economic action valid.

EVM Lens exposes current-state `previewSupply`, `previewWithdraw`, `previewCollect`, `previewUse`, `previewSwap` and a pending-settlement indicator. These are estimates, not complete execution admission checks. Use `eth_call` simulations of actual economic calls, optionally with OpenZeppelin `multicall(bytes[])` and post-action reads, using the intended caller and sufficient balances/allowances. Explicit additional `settle()` calls are optional.

| SDK preview | Result |
| --- | --- |
| `previewSupply` | Ownership output (raw principal or shares), resulting ownership/market state |
| `previewWithdraw` | Immediate principal outputs, Working moved to Exit, vested Yield, remaining claims; both tokens for Linked |
| `previewCollect` | Actual/estimated Asset and Quote payouts and remaining claims |
| `previewUse` | Quote Principal, full-term Yield, maturity and resulting ACTIVE position |
| `previewRepay` | Repaid Asset, gross Yield, Asset fee, total Asset in, Quote unlocked and remaining Asset/Quote |
| `previewSwap` | Quote required, gross/net Asset, Taker fee and domain proceeds |
| `previewClose` | Exit/Regular/Linked allocations and expected net proceeds |

Core actions have compact returns: Supply returns ownership output; Withdraw/Collect return actual Asset/Quote; Use returns ID; Repay returns Asset paid and Quote unlocked; Swap returns Quote in and net Asset out; Close has no return value. Use shared read math for estimates and canonical receipt logs for executed allocations; ordinary `eth_call` returns are not receipt logs. After partial Repay, read the remaining Term Position; do not read a resolved Term Position after full Repay/Close. For Use read the new ID or use `nextPositionId` before a fixed-block simulation.

Use `quoteUse(tickId, assetAmount)` before approval for current-state Quote and Yield. Quote, simulation and inclusion may differ. Preserve `minOwnershipOut`, both Withdraw minimum principal outputs, `maxFullTermYieldAsset`, `maxYieldAsset`, `maxQuoteIn`, `minAssetOut` and applicable deadlines. Decode each multicall result with its actual ABI. Decode wide X36 integers exactly; do not use JS floating point for economic arithmetic.

The Solana adapter simulates canonical program instructions and required PDA/account bundles, including settlement and possible counterpart accounts. It MUST surface:

```text
TermPosition PDA creation deposit on Use
deposit refund destination on full Repay
deposit recovery by caller on mature Close / automatic settlement
required ScaleState account creation cost
changed settlement-account bundle / rebuild requirement
```

Both adapters expose the same token-economic preview fields, minimum-output protection and deadlines where relevant. Storage deposits are not YLD fees. Internal Product-Sum state, shares and sub-raw precision remain hidden from normal UX.

---

# 24. Adapter model

Common chain-neutral operations:

```text
getMarkets
getPair
getTick
getEarnPosition
getEarnPositions
getUsePosition

createPair
createTick

previewSupply
previewWithdraw
previewUse
previewRepay
previewSwap
previewCollect
previewClose

supply
withdraw
collect
use
repay
swap
close
settleTick
```

Repay and its preview accept a positive Asset amount capped at the remaining principal, with the native maximum selecting full Repay. Supply, Withdraw, Collect and provider reads accept the ownership mode. Adapters resolve the canonical Linked pool automatically and keep token ordering consistent with the requested Tick.

Adapters hide:

```text
EVM ABI
Solana PDAs/accounts
Product-Sum scale state
generation state
fixed-point sub-raw provider principal
internal shares and mathematical remainders
settlement cursor account bundles
```

`getUsePosition` and position enumeration are current-state only. Resolved Term Positions are absent. Adapters MAY expose separate event/history helpers, but canonical economic execution and current Orders state never depend on an indexer.

---

# 25. Discovery

`yieldlist.json` remains optional discovery only.

Never source-of-truth for:

```text
liquidity
Yield
provider principal
claims
fees
positions
settlement
execution
```

Canonical state is onchain.

Indexer remains optional for:

```text
search
recent activity
analytics
resolved Use history
global history
```

Settlement never depends on indexer/yieldlist. Use Bitmap and bounded Lens queries for executable levels and typed provider references for connected-wallet Orders. Read pages at a common block/slot. Keep provider positions with Active ownership, resolving principal, funded/fractional claims, vested credit or unsynchronized entitlements even if displayed whole-raw liquidity is `0`. Current ACTIVE Uses MUST remain discoverable without retaining historical Term Position state.

---

# 26. Token compatibility risk

The product MUST not imply that immutable YLD can rescue incompatible token behavior. Negative rebases, blacklists, transfer taxes or other incompatible behavior may block affected actions. There is no mutable admin rescue path.

This is product risk disclosure only; it does not change protocol economics or add governance. Linked positions hold exposure to both tokens and their fixed grid prices; no liquidation does not mean no market risk or guaranteed positive return.

---

# 27. Errors

User-facing messages explain economics:

```text
Yield changed. Review and try again.

Yield due increased while pending.
Review the updated Repay amount.

Liquidity changed.
Review the updated amount.

Part of your withdrawal is Resolving
because that liquidity is currently In Use.

Supply or Collect restarts your timestamp.
Withdraw requires blockchain time to advance.

This position has matured and can no longer be Repaid.

This position is not mature yet.

Settlement state changed.
Refresh and try again.
```

For invalid Link counterpart, grid, capacity or ownership output, explain the affected market/amount and ask the user to refresh or adjust. Never expose P mismatch, scale state, generation snapshot or sum accumulator as primary product copy.

---

# 28. Product principles

## Simple, self-explanatory UI/UX

The official yld.cx UI MUST be as simple and self-explanatory as possible.

Users should understand the economic action without understanding protocol internals.

Prefer clear terminology, sensible defaults, minimal required inputs, one primary action per panel, and progressive disclosure for secondary details.

Information that does not materially affect the user's decision or transaction SHOULD NOT appear in the primary UI.

Avoid framing as:

```text
borrow/lend
health factor
liquidation
variable-rate lending
```

Preferred:

```text
Yield Order
Ask
Bid
Regular / Linked
Supply
Use
Swap
Repay
Close
Withdraw
Collect
Available
In Use
Resolving
Yield
Claimable
```

---

# 29. Final supplier flow

```text
1. Post Asset at a chosen grid price; choose Regular or Linked.
2. Asset appears as Available.
3. Use may move some Available → In Use.
4. Repay returns Asset + elapsed Asset Yield.
5. Close converts In Use into Quote at posted price.
6. Immediate Swap converts Available into Quote immediately.
7. Regular collects net Quote; Linked reinvests it into the opposite Tick.
8. Withdraw a percentage of Active ownership (both legs for Linked).
9. Available portion is received immediately; In Use becomes Resolving.
10. Repay/Close resolves Resolving first.
11. Collect resolved Asset/Quote plus currently collectible net Yield.
    Collect restarts remaining Yield vesting.
```

---

# 30. Final taker flow

```text
Use:
receive Asset
lock Quote
freeze full-term Yield
Partial Repay before maturity (optional, repeatable)
→ remaining Asset and locked Quote reduced
Full Repay before maturity
→ active position removed
or
Close at/after maturity
→ remaining position settled and removed

Swap:
pay Quote
receive net Asset immediately
```

---

# 31. Canonical product model

> **Return → Asset + Asset Yield. Swap → Quote.**

> **Regular collects. Linked reinvests.**

> **Withdraw liquidity. Collect proceeds.**

The Product-Sum and shared-share accounting that powers pooled ownership remains entirely internal.
