# yld.cx — Yield Orders

**Product Specification**  
**Version:** 0.7  
**Targets:** Ethereum / EVM + Solana  
**Depends on:** [protocol.md](protocol.md)

> **Trade tokens, earn rental Yield and multiply without liquidations.**

yld.cx is a platform for Liquidity Rental Markets powered by the Yield Orders protocol. This specification defines user intent, product behavior and UX requirements. The protocol defines economics and rights; versioned SDK/ABI documentation defines concrete integration. Do not copy financial accounting into the UI or promise capabilities that the selected deployment does not support.

---

# 1. Product and terminology

Users interact with token amounts, prices, time, positions and funded claims, not accounting internals. No external oracle, LTV, health factor or price-triggered liquidation is used by Core. These properties do not remove market, token, contract or strategy risk.

| Product | Intent | Protocol operation |
| --- | --- | --- |
| Limit | Convert tokens at a selected price and earn rental Yield while waiting | Provide with Limit intention and claim converted proceeds as fills settle |
| Range | Provide liquidity across a price range for automatic grid trading and rental Yield | Provide with Range intention and reinvest conversions |
| Swap | Convert tokens now | Swap |
| Rent | Receive tokens now and lock full Quote for seven days | Rent, Repay, Renew |
| Multiply | Multiply token exposure using provided liquidity | Authorized account + Flash + Rent/Repay + external execution |

**Provide · Swap · Rent** are the primary economic actions. Limit and Range share executable liquidity. Limit proceeds accrue as withdrawable principal; Range reinvests in the opposite direction within the same cell. The user can claim Limit proceeds while the unconverted portion remains open for Swap and Rent. Use Rent for fixed-term rental and Repay for returning Asset and Yield. At maturity the renter’s remaining position settles through the cell.

**Two user-facing ownership types: Provide and Rent.** Exit is part of the original Provide position. Internal FIFO tickets never appear as independent portfolio positions. Range/Multiply are managed product groupings, not separate Core financial primitives.

**Unrestricted execution. Incremental settlement.** No arbitrary protocol-wide cell, fill, Rent-leg, candidate or batch caps. Size transactions according to actual chain resources, available liquidity and explicit user limits. Multi-transaction progress and unexecuted amounts must be visible. No promise of arbitrary atomic transaction size or inclusion.

---

# 2. Market and navigation

Preserve the main navigation, network and wallet selectors:

```text
Yield · Orders · × Multiply · Range
```

| Navigation | Purpose |
| --- | --- |
| Yield | Discover and open Markets |
| Orders | Manage direct-wallet Limit (Provide) and Rent positions and claims |
| Multiply | Open and manage isolated Pump / Dump positions |
| Range | Open and manage isolated grid liquidity positions |

A Market retains three primary tabs: **Limit · Swap · Rent**. Limit provides one cell. Direct-wallet Swap and Rent remain available. Range is a separate managed product, not another Market tab. Preserve existing routes where practical, including `/`, `/market/open`, `/market/:market`, `/orders` and managed strategy routes. Resolve canonical identity and deployment version explicitly.

## Position ownership

| Product | Owner in official UI |
| --- | --- |
| Limit, Swap, Rent | Connected wallet |
| Range | Dedicated Safe per managed position |
| Multiply | Dedicated Safe per managed position |

Managed account isolation is a product convention, not a Core constraint. New EVM accounts use verified Safe v1.5.0. Range and Multiply share SDK and generic execution infrastructure, not balances, approvals or ownership. Account creation, initialization, funding and authorization are explicit. Direct integrations may provide multiple cells from an ordinary wallet or compatible account. Existing positions remain accessible without forced account upgrades or migration.

| Network | v0.7 routing |
| --- | --- |
| Base (8453) | Enable after verified deployment and release approval |
| Ethereum (1) | Same requirement, independent state |
| Robinhood Chain (4663) | Same requirement, independent state |
| Solana | Future parity target; no executable v0.7 routing yet |

Market identity is `(chainId, deployment, marketId)`; Provide adds owner, canonical lower cell boundary, domain and generation; Rent adds order ID. Equal addresses across chains do not imply shared state. Wallet and Safe are distinct owners. Version-specific positions must remain discoverable/manageable on their original deployment. Do not send legacy actions to v0.7 contracts or merge unrelated positions.

Managed account discovery must be recoverable on-chain without an event indexer or browser-local history. Preserve deterministic account identity where practical; address prediction for a known index is not by itself proof of complete enumeration. Verify actual account owners, configuration and deployment. The SDK/periphery must establish a complete recovery path for official Range/Multiply accounts before enabling those routes; no new financial registry in Core is prescribed. Direct authorized account recovery must remain possible if YieldFlash is disabled.

## Discovery and market creation

Discover tokens through optional lists, external metadata and manual addresses. Known token addresses deterministically identify the canonical Market; use authoritative onchain state to check existence. No protocol-wide Market registry or event indexer required. An optional Market listing is not authorization, and an unlisted token must remain usable by address. Distinguish absent Market from RPC, ABI or deployment errors.

Show pair, chain, Available by side, initialized/uninitialized reference price, executable best bid/ask and indicative Rent Yield only when supported by data. Volume, TVL estimates, token prices, recent activity and historical Yield are optional, with source/time labels. Active Working is not custody; current quoted rate is not realized Yield.

Open Market accepts two distinct ERC-20 addresses with deployed code. Existing canonical pair opens its Market; missing pair offers permissionless creation. No duration or spacing input. Creation supplies no liquidity or REF, and does not establish token safety. Flag unknown/incompatible tokens and explain risk without requiring a centralized allowlist.

---

# 3. Price grid and displayed balances

One symmetric order book per Market. Invert display orientation without creating another Market. Canonical direction 0 delivers token0 and receives token1; direction 1 delivers token1 and receives token0. A cell `[lower, upper]` has width 100 raw ticks; ask at upper, bid at lower in raw token1/token0 units. Adjacent boundaries differ by about 1.005%. Convert for both token decimals and inversion, snap selected price to valid grid and display actual contractual boundary before signing. Supported EVM boundaries -690800 to +690800, 13,816 cells; reject invalid selections and out-of-domain upper boundary. Mathematical executability does not imply immediate liquidity or admission headroom.

Label **Reference price** with explanation: first successful Swap initializes it; direction 0 can only move it upward, direction 1 downward, even if an actual fill receives better price on the other side. Other actions do not move it. Not external spot, oracle, guaranteed midpoint or necessarily last executed price. Thin books can move REF cheaply. Before initialization disable Rent/Renew, permit Provide/Swap. External prices are optional informational data only.

| Display state | Meaning |
| --- | --- |
| Available | Active inventory currently accessible to Swap, subject to execution bounds and raw-unit rounding. |
| Rent available | Additional Asset eligible for Rent at the selected boundary and current REF; not all Available. |
| Working | Active principal already rented; can return as Asset or settle in Quote. |
| Locked Quote | Renter's Quote held until Repay or maturity; not available inventory. |
| Pending Exit | Reserved original Asset principal awaiting funding; not a promised final token amount. |
| Withdrawable principal | Funded Exit principal and converted Limit proceeds, subject to actual synchronization, rounding and token behavior. |
| Yield | Funded Yield, with eligible/vested portion and vesting progress. |

Keep raw shares, X36 accounting, gain indexes, FIFO coordinates, time-tree internals and rounding dust out of ordinary UI. Technical diagnostics may expose them. Show both tokens in Provide ownership, not a single deposit balance. Contractual token quantities and estimated valuation must be separate. Materialized liquidity is distinct from projected availability after known maturity; a projection is not an executable quote. No assumption of exact globally synchronized book.

---

# 4. Provide — Limit and Range

## Inputs and preview

Market Limit selects the Asset token, one price cell and an amount, then supplies with `exit=true`. Range selects Market, contiguous cells, token amounts, boundaries and allocation, then supplies with `exit=false`. Keep one primary action, sensible defaults and explicit advanced allocation. A wide Range may require several transactions; expose actual allocations, confirmed cells and progress. SDK may distribute amounts evenly among selected eligible cells with deterministic integer residuals. Existing inventory valuation affects minted shares; no promise of equal share ownership or constant token distribution after trading.

Show before confirmation actual grid boundaries and both execution prices, token amounts/allocations, total contribution and minimum ownership protection, Rent eligibility/capacity and illustrative Yield, vesting reset for affected accounts, gas, allowance and deadline. Principal has no minimum seven-day lock; same-timestamp guard and pending Working settlement still apply. Use exact simulation and canonical mint ordering (token0 then token1) with directional minimum ownership in Range shares or Limit X36 principal. Apply the Range share minimum to the final atomic balance. Preserve explicitly selected burn and allocation sizes. Repeated Provide in the same ownership reference resets its vesting clock while retaining one position. A new Limit after completion has a new generation with an independent vesting clock and claims.

## Behavior after Provide

Swap and matured Rent credit net Quote to Limit proceeds or Range reinvestment, according to the original Provide intention. Repay restores Asset and funds Yield. For Limit, show unconverted Available principal, rented Working principal, converted claimable proceeds and funded rental Yield separately. Payout goes to the authorized recipient when the user claims. A completed Limit can still hold proceeds and vesting Yield. Range continues grid trading until the user exits its shares. Both modes use the same Rent pricing and capacity. Rent can temporarily reduce Swap depth and may convert at the original boundary at maturity.

## Managed Range position

Create a Range from dedicated navigation. Fund isolated account and Provide through authorized Core actions; use YieldFlash only if atomic strategy requires it. Ordinary authorized account calls remain available independently. No dedicated financial Range contract or new Core Range ID.

Display Market, lower/upper price, REF, current token inventory, Available/Working liquidity, funded/eligible Yield, pending/funded Exit and estimated position value. Show initial contributions and PnL when reliably available from authorized on-chain strategy metadata or optional history, with valuation basis, net external contributions/withdrawals and separate realized versus estimated results. Do not invent lifetime PnL from current balances; unavailable historical data must not prevent position management.

Support adding liquidity, Collect, partial/full Exit, Withdraw and Rerange. Rerange exits selected old cells, claims actual funded/available account balances and provides new liquidity. Pending Exits remain tracked under the same managed position until funded and claimed. Reuse its isolated account; do not merge unrelated positions. No assumption of immediate Working recovery or atomicity across transactions. Automated strategies require explicit separate authorization, limits and failure handling. Retain direct account/Core recovery with optional module disabled.

---

# 5. Swap

Select token in/out and amount; derive direction. Exact input specifies the gross Quote budget. Exact output specifies **net** Asset received. Show price bounds, maximum Quote and minimum net Asset. Exact output must fill completely. Full exact input can stop with unspent Quote when the remaining budget cannot buy a whole raw Asset unit at an authorized price reached during execution. Exhaustion of authorized depth can leave a trade incomplete. Show the actual spend and residual. Partial fill is an explicit opt-in with minimum output.

Traverse best materialized price first, without fixed fill limit; include better prices on the opposite side of REF. A better price outside authorized interval can cause revert; do not silently skip or loosen bounds. Swap at REF allowed. Show average execution price, worst contractual price, fee, actual spent/received, residual and directional REF effect where useful. Intermediate full-depth fills can consume a fee-floor plateau unit to preserve price priority; completing exact-output fill minimizes gross for its net residual.

Use materialized read preview and actual Core simulation. If transaction/RPC resources are insufficient, offer explicitly authorized smaller amounts or independently quoted transactions. Fragmented/dust liquidity can increase cost or cause bounds/resource failure. Do not silently route Swap into Rent. No offchain price or route required for direct Swap.

---

# 6. Rent — seven days

Receive gross Asset, lock full contractual Quote; no upfront Rent fee. Exact start/end and fixed full-term gross Asset Yield. TERM is immutable 604800 seconds, not selectable duration/calendar week. Repay part or all before maturity; if not repaid, retain remaining Asset and forfeit remaining Quote to maker settlement. No price-triggered liquidation or margin top-up. Token price, available liquidity and value can move.

## Inputs and pricing

Select Asset/Quote direction, Asset amount and absolute target boundary (UI may derive from maximum maker-favorable distance). Show actual target, REF snapshot, absolute bounds and user's denomination. Rent walks from far target inward to REF: direction 0 descends ticks above REF; direction 1 ascends ticks below REF. No nearest-first, arbitrary candidate cap or outward widening. At REF/wrong side capacity zero; at first aligned positive distance 10% Active Working target less existing Active Working; at ten or more GRID 100%, still capped by Available. Rate is integrated directional utilization with distance discount, not currently displayed marginal APR or guaranteed 1%/day.

Preview gross Asset received, full locked Quote, actual fill boundaries, weighted contractual price, fixed full-term Yield, exact maturity, fee (zero upfront), estimated elapsed repayment costs and both terminal outcomes. Separate max Quote and full-term max Yield bounds, min Asset, absolute bounds and deadline. Partial execution requires explicit approval and residual shown. Refresh expired/stale quote, never silently widen limits.

Use Lens materialized preview and actual Core simulation. Uninitialized REF, saturated candidates, prior commitments or insufficient eligible depth can prevent a quote despite headline liquidity. Due maturities may change simulation. Disclose gas for many-cell Rent and offer smaller independently managed orders where appropriate; no single-transaction repayment requirement follows from a fragmented Rent.

---

# 7. Repay, Renew and maturity

## Repay

Owner returns part or all remaining Asset plus accrued gross Yield, recovers proportional locked Quote. Partial Repay retains order identity and original end; full clears remaining principal and Quote. Display principal returned, accrued Yield in Asset, total approval/payment, Quote unlocked, remaining balances and time. Read constant-size order header for remaining balances, liveness, redemption and cursor. Paginate outstanding legs from cursor for detailed estimates. Use exact cumulative per-leg exposure/charge and Quote formula; do not quote a simple APR × current principal approximation as exact cost. Simulate selected amount with actual owner and max accrued Yield. Full Repay uses actual remaining principal, not an invented sentinel.

A large order is independently repayable in smaller amounts (one leg or part of one). Re-read header and quote between actions; show progress, remaining locked Quote and unchanged deadline. Partitioning affects raw fee floors and intermediate refunds. Minimum billable elapsed one second; no daily rounding. Repay is permitted before exact end, never at/after. Pending transaction may cross maturity; do not promise last-second recovery or atomic whole-order settlement.

## Renew

Optional action before maturity, later than original start. Select positive old remaining amount, settle it and accrued Yield, then rent exactly same amount anew for seven days. Core returns a **new order ID** for partial/full Renew. Old unrenewed remainder keeps original deadline/cursor. Fully renewed old order non-live. Discover both from owner state, not lifecycle events. Optional receipt/history may show relationship between IDs; absence of event history must not hide either live position or double-count principal.

Preview selected amount, old accrued Yield, new full-term Yield, new end, max additional Quote, refund/top-up and new fill prices. Asset principal and Quote transfers net; fresh limits and capacity required. Replacement must fill completely; insufficient capacity reverts atomically and old rights remain. Partial renewal of selected old amount is supported but partial replacement fill is not. Independent batches have independent IDs and deadlines. No automatic renewal by default; separate authorization and failure handling if automation is offered.

## Maturity

At exact end, order becomes non-live regardless of cell sync. Remaining Quote funds maker settlement; no unpaid Asset Yield invented and no renter repayment/redemption right. Historical remaining balances may persist; show matured, not still open. No manual renter Close, liquidation or keeper. Sync and normal actions materialize due funding locally. Maker payout still requires actual claim transaction. Do not infer individual closure from aggregate maturity logs.

---

# 8. Orders — ownership and claims

## Position discovery

Orders contains separate direct-wallet Limit (Provide) and Rent views. Managed positions are grouped under Range and Multiply. Show chain, deployment version, Market and owner. Direct protocol integrations may create multiple Provide cells under one wallet; they must remain manageable. **All current positions and outstanding claims must be discoverable directly through RPC, without an event indexer.** A new device with wallet connection, selected supported deployments and no cached event history must recover them.

Use owner-scoped paginated Provide references and Rent IDs; do not scan all Markets, global order IDs or every cell. Each Provide reference identifies the Market, cell, owner, domain and generation. Keep completed Limit generations and claims at zero shares or principal accessible. FIFO ticket pages are shared at owner-cell scope; discover them internally for pending claims and never display them as separate positions. Reads may include resolved historical references: filter by actual onchain entitlement/liveness, not presence of reference. Use coherent fixed-block reads, bounded pages and incremental UI loading. Do not call a partial page the complete portfolio or show an empty state while discovery is incomplete or RPC failed.

Include accounts with Active Range shares, Active Limit principal, principal credit, pending or unprocessed funded tickets, funded Yield or fractional claims. Treat valid resolved IDs as historical records. An unknown ID returns `InvalidInput` and should not render as a resolved position. Rent active list uses on-chain liveness; optional history can identify completed/matured records and event-derived details. Distinguish repaid vs renewed only when supported by actual state/history; otherwise report resolved without inventing closure cause. Never double-count the same wallet/Safe account in grouped portfolio totals.

## Provide position view

For each cell display both tokens, with canonical price, actual materialized Available and Active Working principal, pending Exit, funded/withdrawable principal, funded and eligible Yield, vesting progress and next outstanding Exit funding deadline if applicable. Available/Working principal uses separate contractual floors; no pending Exit included in Active.

Aggregate pooled principal and vested Yield once per owner-cell, then add selected ownership proceeds and eligible Yield, plus unprocessed ticket-funded principal and newly vested Yield deltas in their actual payout token denominations. Ticket forfeiture is not payable Yield. Pending principal is the unfunded FIFO coordinate remainder in original Asset denomination. Ticket-processed funding is already pooled credit, not evidence of payment; do not add it again. Sum X36 before applicable whole-token payout rounding; separately show fractions when economically relevant. Materialized due flags distinguish already funded credit from future/due but unsynchronized amounts. Simulate the intended claim for actual payout. Do not imply a pending principal amount guarantees same token or current market value.

For grouped Range, preserve per-cell details and independent settlement; show batched progress. No unbounded mandatory all-history read or one-shot settlement. Historical PnL/price chart optional; current onchain entitlements authoritative.

## Exit

The provider requests a Range share burn or a Limit X36 principal amount, expressed as a percentage or token-economic estimate. The full Exit sentinel resolves against synchronized ownership. Available principal becomes immediately funded credit; Working becomes pending FIFO entitlement (at most one new internal ticket per direction per cell). The selected principal leaves Active, stops funding new Rents and preserves each request's priority and frozen Yield age. Multiple partial withdrawals can accumulate under the same position; user need not manage individual FIFO tickets. No global flag, admin approval or price trigger.

Show actual selected ownership amount, immediate funded principal, pending amount, possible payout tokens, latest funding time per request, forfeiture and gas. Earliest outstanding deadline may be summarized; do not replace distinct deadlines with one renewed clock. Funding due no later than request+TERM under ordinary execution and compatible token behavior. Not an automatic transfer, fixed final payout or guaranteed wall-clock inclusion. Same-timestamp guard applies; full Exit is permitted, and partial Range Exit must leave the required share minimum. Protect immediate principal with actual minimums and explicit limits. Combine Exit and Withdraw where useful and simulate; the UX may present one **Withdraw** intent with a clear pending portion. User need not exit other cells to claim a specific cell.

Position lifecycle: Active → partially/fully exiting → funded/claimable → resolved after no outstanding rights. Zero Active shares or principal with pending or funded claims remain visible. With no Working, full Exit and claim may complete immediately. Re-entry adds ownership under same account; old pending/funded rights do not disappear.

## Yield and vesting

Funded Yield exists only on Rent Repay/Renew; the 1% Yield fee already deducted from provider distribution. Display funded total and eligible/unvested part within the same scope, not unrealized promised term Yield. Active age from last successful Provide or early Active Collect, capped at TERM. A fully vested Active Collect preserves age; early Active Collect resets age for a positive Range share balance or positive synchronized Limit principal, even if payout is zero. Provide always resets age. Exit preserves remaining Active age, crystallizes exited vested amount, forfeits unvested amount and freezes future allocated ticket Yield fraction. Natural Limit completion preserves funded Yield and its original vesting clock. Collect crystallizes newly vested completed Yield into owner-cell credit, including when the raw payout is zero. Show this pooled credit once alongside ownership balances. Principal is independent of vesting. If planning early Active Collect and Exit in same transaction, Exit first. Do not imply vesting prevents JIT dilution or late-entry conversion risk.

## Withdraw and Collect

Withdraw pays funded principal, including converted Limit proceeds. Collect pays vested Yield, optional selected ownership Yield and optional principal. The SDK sizes ticket and ownership selections to execution resources and sorts unique ownership references by domain and then generation before previewing or constructing claims. Show aggregate claimable balances and remaining pending rights. Support empty ticket and ownership selections for existing pooled credits. Show actual token-specific minimum payouts, recipient, fees, gas and remaining credit. Support token0, token1 or both. Unselected minimums are zero. Preserve Active timestamp semantics when batching.

Owner can designate/revoke cell Exit recipient; delegate may only Withdraw to itself, never Collect for owner. Owner can direct authorized payout. No arbitrary third-party claim recipient. No indexer or Safe module required for direct claims. After receipt, refresh account/ticket pages and balances from state; do not mark position closed before all outstanding rights resolve.

---

# 9. Multiply

SDK-composed strategy, not separate economic primitive or product-specific financial contract. Each managed Multiply position uses its own verified account, with YieldFlash enabled by owner only when needed. Account owns Rent IDs and balances. UI may show Pump (long-like) and Dump (short-like) directions and estimated multiple, dependent on actual liquidity, costs and execution; no fixed leverage, automatic stop-loss or guarantee. Core has no price-triggered liquidation; strategy loss, expired Rent and forfeited Quote remain possible.

Candidate Pump flow: Flash Quote → buy desired Asset externally → use Asset as locked Quote in a Rent of original Quote token → repay Flash. Candidate Dump flow: Flash Asset → sell for other token → lock proceeds as Quote in Rent of Asset → repay Flash. User contribution, rates, fees and capacity determine feasible flows. Construct and simulate actual token flows, final balances and approval scopes; do not display unvalidated route. Closing may use Flash to repay principal/Yield, recover Quote and convert externally as needed. Strategy Close is not a Core maturity action. Managed position can group multiple Rent IDs with distinct deadlines. Fragmented strategies may need independently solvent partial closes; never split an atomic Flash obligation across transactions.

Each plan is authorized for the exact account, chain, deployment, deadline, targets, calldata, recipient, approvals, return policies and balance effects. Ordinary account calls and relevant final assertions after repayment required. Do not treat ERC-20 false/malformed return as success. Metadata does not grant authorization. No hidden module installation, spender or administrative action. Verify Safe infrastructure before enabling new flows; if unavailable disable new managed strategy execution, not direct Core/Lens actions or compatible existing-position recovery. Managed account discovery and on-chain metadata/recovery must be tested without event indexing; absent analytics cannot block exit/repayment.

---

# 10. Fees, previews and execution

| Operation | Fee displayed |
| --- | --- |
| Swap | 0.1% gross Asset taker and conversion on allocated gross Quote at 0.1% Limit or 0.01% Range |
| Matured Rent | 0.1% Limit and FIFO Exit or 0.01% Range on allocated gross Quote |
| Repay/Renew | 1% of funded gross Yield deducted from maker proceeds; renter pays gross accrued Yield |
| Flash | 0.01% of accessed token |
| Rent, Provide, Exit, Withdraw, Collect, sync, Fund | No protocol fee (gas separate) |

Use actual raw integer floor scope per protocol. Show user-paid amounts separately from maker/protocol allocations and external venue/gas costs. Renew has no additional fee. Maturity pays no Asset Yield. Batch partitioning may affect rounding; quote each action under actual scope. No guaranteed APR or annualized return.

## SDK and adapter contract

Expose typed deterministic Market lookup, domain and generation state, Limit proceeds and selected claims, cell/provider/order/ticket reads, owner position and local ticket enumeration, caller-sized book/range/order-leg pages, exact price/decimal conversion, materialized previews, actual simulation, execution construction, allowance planning, receipt decoding and authorized strategy composition. Map intents to the actual versioned ABI; no invented legacy selectors. The ABI and runnable examples belong in the implementation README/package.

Read at common block when combining pages and balances; use big integers and explicit raw/X36 units. Show request, preview state/block, due flags, exact fees and amounts, limits, admission and errors. Requested trade limits and token-wide admission status are separate; due maturity can make admission Unknown, and a passing estimate is not execution or token compatibility guarantee. Simulate intended action with actual account (Safe, not its EOA owner). Use the mode-aware materialized Exit preview plus simulation for post-sync effects. Sort and deduplicate selected ticket IDs before preview and submission. Expose shared per-token headroom across markets. Derive accrued Repay from outstanding leg data or actual simulation. No invented aggregate historical accounting or contract preview. Construct Core Multicall preserving authenticated caller and ordered decoding. Refresh before signing and after changes/receipts.

Core is canonical protocol-facing ERC-20 spender per deployment. Fund is authenticated transfer to recipient, not deposit. Separate Safe and external venue approvals. Scope allowances visibly and avoid legacy approval reuse across versions. Use wrapped native tokens. Bound page/transaction resources; choose smaller independent claims/leg amounts/cells rather than impose artificial protocol caps. Out-of-gas reverts, not partial progress. Invalidate stale data, cancel superseded reads on account/network changes, stream only changes and avoid unnecessary rendering. Preserve usable error/retry and partial discovery states.

---

# 11. Infrastructure

**The product must remain usable without an event indexer or centralized execution service.** With only RPC, the correct deployment, SDK and user authorization, users can resolve a known token-pair Market, create it, read executable materialized depth, provide, swap, rent, discover positions, repay, renew, request Exit, withdraw and collect. Supported managed Range/Multiply workflows must likewise have verified indexer-free account discovery and direct recovery; external market execution uses independently authorized venues where relevant. No mandatory maturity keeper or global settlement worker. Token metadata/listing and history can enhance experience but not gate financial recovery.

| Component | Responsibility |
| --- | --- |
| Data | Optional token/Market discovery, caching, charts, activity and analytics; never authoritative for executable liquidity, ownership or claims. |
| Resolver | Optional market-making infrastructure discovering profitable authorized atomic price differences; actual simulation and balance assertions. |
| MCP & Skills | SDK-backed reads, previews and authorized actions with same permissions, limits and protocol documentation. |

Update versioned SDK, frontend, CLI, MCP, Data and manifest consumers together; Solidity-only build does not prove compatibility. Preserve access to older deployments. Optional history (including exact renew lineage, realized PnL or volume) may use events; never require it to list or settle current positions. Direct calls remain accessible even if optional services disappear.

---

# 12. Errors, token compatibility and release

Use clear economic messages: REF not initialized; price outside supported grid; not enough Rent capacity within bounds; liquidity/Yield changed; better price outside authorized interval; token accounting capacity exceeded; Repay deadline passed or matured; Renew replacement insufficient; withdrawal partly pending; action resets vesting; selected token transfer failed; Safe infrastructure unverified. Distinguish RPC faults, wallet rejection, wrong chain/version, resource/estimate failure and actual economic limits. Offer revised quote, smaller authorized batch or independent healthy-token claim where appropriate; never silently relax limits, approvals or routing. Unknown/incompatible tokens may block their own claims; no admin rescue or guaranteed recovery.

**Release criteria:** verify actual deployment/ABI/SDK and both directions, decimals and grid rounding, all limits and directional REF, materialized/due distinctions, partial/full Rent repayment and Renew, exact expiry, frozen vesting, independent claims, rounding/admission extremes, Safe authorization and actual strategy flows. Test partial Limit conversion and independent proceeds claims, continued Rent, natural completion with vesting Yield and generation isolation, first/repeated Provide, full Exit with zero ownership and residual claims, re-entry, multiple partial Exit and both token payouts, processed tickets with remaining pooled credits, failed actions and Renew replacement, pages at late offsets and partial RPC failure. Disable event indexing, Data Worker and centralized execution; reconnect on a clean client and demonstrate the complete supported position lifecycle. Verify managed account discovery, isolated Range/Multiply, Rerange with pending Exit, module-disabled recovery and legacy deployment access. Economic/security gates in protocol remain open until approved, including JIT dilution, late entry, Rent-vs-Swap economics and residual REF risk. Default allocations, layouts and product-level risk caps are implementation choices, not changes to protocol economics. This specification describes target behavior, not a claim that UI/SDK integrations are already completed.
