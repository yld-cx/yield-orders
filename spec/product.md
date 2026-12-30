# yld.cx — Yield Orders

**Product Specification**  
**Version:** 0.7  
**Targets:** Ethereum / EVM + Solana  
**Depends on:** [protocol.md](protocol.md)

> **Trade tokens, earn rental Yield and multiply without liquidations.**

yld.cx is a platform for Liquidity Rental Markets powered by the Yield Orders protocol.

---

# 1. Product and terminology

Yield Orders unifies limit liquidity, active grid liquidity, immediate token conversion and fixed-term token Rent in one Market. Users interact with prices, token amounts, time and funded claims, not accounting internals. No external oracle, LTV, health factor or price-triggered liquidation is used by the core. These properties do not remove market, token, smart-contract or strategy risk.

| Product  | Intent | Protocol operation |
| --- | --- | --- |
| Limit | Provide at one price cell, earn while waiting | Provide one cell; Exit to stop reinvesting |
| Range | Generate Yield across a managed price range | Provide multiple cells from an isolated Safe; reinvest and manage liquidity |
| Swap | Convert tokens now | Swap |
| Rent | Receive tokens now and lock full Quote for seven days | Rent, Repay, Renew |
| Multiply | Compose directional exposure without core liquidation | Safe + YieldFlash + Rent/Repay + external execution |

**Provide · Swap · Rent** are the primary economic actions. Limit and Range are UI presentations of the same shared two-sided cell ownership. Limit is not a one-shot order in the protocol: conversions reinvest in the opposite direction in its cell. Do not promise auto-exit or a fixed final payout after a Limit fill. Withdraw and Collect are claims, not new orders. Use Rent rather than legacy Use; do not present a manual Close at maturity. Use Repay for returning Asset and Yield. Avoid lending terminology in the primary UX.

**Unrestricted execution. Incremental settlement.** There are no arbitrary protocol-wide cell, fill, Rent-leg, candidate or batch caps. The SDK sizes transactions for the actual chain, user limits and available liquidity; the UI exposes incomplete multi-transaction workflows and remaining amounts. Neither a large atomic transaction nor its inclusion is guaranteed.

---

# 2. Market and navigation

Preserve the existing main navigation, with network and wallet selectors:

```text
Yield · Orders · × Multiply · Range
```

| Navigation | Purpose |
| --- | --- |
| Yield | Discover and open Markets |
| Orders | Manage direct-wallet Limit and Rent positions and claims |
| Multiply | Open and manage isolated Pump / Dump positions |
| Range | Open and manage isolated grid liquidity positions |

The Market page retains the Yield Order panel with exactly three primary tabs:

```text
Limit · Swap · Rent
```

Limit uses Provide at a single cell. Swap and Rent remain direct-wallet actions. Range is a separate managed product, not an additional Market tab. Preserve existing routes where practical (`/`, `/market/open`, `/market/:market`, `/orders`, and the existing Multiply and Range routes); resolve canonical IDs and deployment versions explicitly.

## Position ownership

| Product | Owner in the official UI |
| --- | --- |
| Limit | Connected wallet |
| Swap | Connected wallet |
| Rent | Connected wallet |
| Range | Dedicated Safe per managed position |
| Multiply | Dedicated Safe per managed position |

Each managed position uses an isolated Safe account, with verified Safe v1.5.0 for new accounts. Range and Multiply share SDK and YieldFlash execution infrastructure, not balances, approvals or position ownership. Safe creation, initialization, funding and authorization must be explicit and secure. The per-position account policy is a product convention, not a core restriction. Direct protocol integrations may still provide multiple cells from an ordinary wallet or any compatible account. Existing positions remain accessible without forced account upgrades or migration.

| Network | v0.7 routing |
| --- | --- |
| Base (8453) | Enable after verified deployment and release approval |
| Ethereum (1) | Same requirement, independent state |
| Robinhood Chain (4663) | Same requirement, independent state |
| Solana | Future parity target; no executable v0.7 routing yet |

A common address across EVM chains is not shared liquidity. Market identity is `(chainId, coreAddress, marketId)`; order identity also includes `orderId`. Wallet and Safe accounts are distinct owners. Version-specific positions must remain accessible for existing supported deployments; never send a legacy action to a v0.7 contract.

## Discovery and market creation

Show token pair, chain, Available liquidity by side, initialized reference price (or uninitialized state), executable best bid/ask and indicative Rent Yield only when the data supports it. Optional volume, TVL, recent activity and historical yield need source/time labels; do not conflate active Working with physical custody or imply realized yield from current quoted rate.

Open Market accepts two distinct ERC-20 addresses with deployed code. Look up the canonical unordered pair via `marketState`; an absent Market reverts with `InvalidInput`, rather than returning an empty Market. Distinguish this from RPC/ABI failures. Existing pair opens its Market; missing pair offers `createMarket`. Creation is permissionless and has no duration or spacing input. It creates no liquidity and does not initialize REF. A token listing is optional discovery, not authorization. Flag unknown or incompatible tokens and explain risks; do not claim that successful creation establishes ERC-20 safety. Do not block protocol discovery merely because a token is absent from `yieldlist.json`.

---

# 3. Price grid and displayed balances

Display one symmetric order book for the Market. Token display orientation may be inverted without creating another Market. Canonical direction 0 delivers token0 and receives token1; direction 1 delivers token1 and receives token0. A cell `[lower, upper]` has width 100 raw ticks; the ask is at `upper` and the bid at `lower` in raw token1/token0 units. Adjacent boundaries differ by about 1.005%. Convert for token decimals and display inversion; round selected prices onto the grid and show the actual contractual price before signing. Supported boundaries are -690800 to +690800 inclusive (13,816 cells); reject invalid selections, including a cell whose upper boundary exceeds the maximum. All supported cells are mathematically executable on both sides under the accounting envelope. Dust or insufficient current token admission headroom can still prevent a requested trade.

The first successful Swap initializes REF at its first executed boundary. Subsequent fills update REF only in the trade direction: direction 0 takes the maximum of REF and executed ask, direction 1 takes the minimum of REF and executed bid. Better-priced execution on the opposite side of REF does not move REF against the trade direction. Provide, Rent, Repay, Renew, Exit and maturity do not change REF. Label it **Reference price**, with a tooltip explaining directional Swap updates; it is not the last fill price in every case, an oracle price, guaranteed mid, external spot or necessarily best executable price. If REF is uninitialized, disable Rent/Renew but permit Provide and Swap. External token prices, if shown, are optional informational data only. Thin or one-sided books can still move REF cheaply.

Present liquidity in user terms:

| State | Meaning |
| --- | --- |
| Available | Active inventory currently accessible to Swap, subject to execution bounds and raw-unit rounding |
| Rent available | Additional Asset eligible for Rent at the selected boundary and current REF; not all Available |
| Working | Active principal already rented; can return as Asset or settle in Quote |
| Locked Quote | Renter's Quote held until Repay or maturity; not available inventory |
| Pending Exit | Reserved principal awaiting funding, with a deadline at request + 7 days |
| Claimable principal | Funded Exit principal that can be withdrawn, subject to token behavior |
| Yield | Funded Yield, with eligible/vested portion and vesting progress |

Keep raw shares, X36 principal, gain indexes, FIFO coordinates, time-tree internals and rounding dust out of ordinary UI. Technical details may be shown in advanced diagnostics. Show both tokens in Range/Limit ownership; not a single deposit balance. Separate estimated value from contractual token amounts. Distinguish materialized liquidity from projected availability after known maturity; a projection is not an executable quote.

---

# 4. Provide — Limit and Range

## Inputs and preview

In the Market Limit tab, select token(s), a single price cell and amounts. In the dedicated Range product, select a Market, contiguous cells, token amounts, range/price limits and allocation. Keep one primary action and sensible defaults, with explicit advanced allocation. A single `provide` accepts a nonempty consecutive allocation array within the executable grid and actual transaction/numeric limits; no fixed 16-cell cap. The SDK chooses transaction sizes by simulation and gas estimation, with clear grouping and progress for wider positions. Do not create a separate onchain Range ID. The SDK may distribute amounts evenly across chosen eligible cells; place raw integer residuals deterministically and expose actual allocations before signing. Existing inventory valuation affects minted shares. Do not promise equal ownership or a fixed distribution after trading.

Show before confirmation:

- actual grid boundaries and both execution prices, token amounts and allocation per cell;
- total deposited tokens, existing position impact, approximate post-deposit principal and ownership protection;
- whether the cell is eligible for Rent, projected capacity and illustrative Yield, not guaranteed profit;
- vesting reset for each affected cell and the absence of a minimum seven-day principal lock;
- gas, allowances and deadline.

Use `provide(market, lower, allocations, deadline)` with direction-specific minimum shares derived from exact simulation/valuation. Token0 then token1 mint order is contractual. Do not bypass minimum nonzero provider-cell share balance. Repeated Provide to the same owner/Market/cell adds to one account and resets its vesting clock. Range grouping is a presentation layer and cannot duplicate the same shared ownership. The official Range product isolates each managed position using its own Safe. Direct-wallet Provide/Exit/claims remain available at protocol level without Safe or YieldFlash.

## Behavior after Provide

Swap and matured Rent allocate the Active net Quote into opposite-direction principal in the same cell; the position remains Active until Exit. Repay returns Asset and funds Yield. A completed grid round trip can earn a contractual spread but is not a guarantee of net strategy profit. Rent makes some inventory temporarily unavailable to Swap and may convert at the original boundary at maturity. Both Limit and Range can participate in Rent; near-REF capacity limits protect some available grid inventory without fully excluding it from Rent. Do not present a per-position Rent toggle, legacy Regular/Linked selector, fixed APR, or automatic Limit settlement-to-wallet as a current v0.7 feature.

## Managed Range position

Create a Range from its dedicated navigation page. Fund the isolated Safe and Provide across the selected cells through authorized core calls. YieldFlash is used only when an atomic strategy requires it; ordinary Safe actions remain available independently of the module. No dedicated Range contract is required.

Display Market, lower/upper price, current REF, initial contributions, current token inventory, Available/Working liquidity, funded and eligible Yield, pending/funded Exit and estimated position value. Show PnL with an explicit valuation basis, net external contributions and withdrawals, and separate realized versus estimated results. Do not equate quoted Rent Yield with realized returns.

Support adding liquidity, Collect, partial/full Exit, Withdraw and Rerange. Rerange exits selected old cells and provides new liquidity using actual funded/available Safe balances. Pending Exit remains tracked under the same position until funded and claimed; never assume immediate recovery of Working principal or atomic completion across transactions. Reuse the position Safe when reranging; do not merge unrelated positions. Any automated rerange or execution requires explicit owner authorization and limits. Retain authorized direct Safe/core recovery if YieldFlash is disabled.

---

# 5. Swap

Select token in/out and amount; derive direction. Exact input is Quote input and exact output is **net** Asset output. Expose price bounds, maximum Quote and minimum net Asset. Exact output must be filled completely with `partialFill=false`; exact-input full mode must spend the specified amount. Partial execution is an explicit opt-in with residual displayed and safe minimum output, not a silent fallback. The SDK may propose a new quote after a full-mode failure due to rounding or depth.

Swap traverses global best materialized price first, without a fixed fill limit: asks ascending, bids descending, including better prices on the opposite side of REF. Strict global best-price priority means a better materialized price outside the authorized interval can cause a revert; do not silently skip it or loosen price bounds. Swap at REF is allowed. Show actual average execution price, worst contractual price, fee, amount spent/received, residual, and expected directional REF movement where useful. Intermediate full-depth fills can consume a fee-floor plateau unit to preserve price priority; only the completing exact-output fill minimizes gross for the remaining net amount. Use `previewMaterializedSwap` as a read preview and simulate `swap` for post-sync execution. If gas or RPC resources are insufficient, offer an explicitly authorized smaller amount or multiple independently quoted transactions. Fragmented/dust liquidity can still increase costs and cause resource or price-bound failures. Do not automatically route a Swap into Rent to obtain a better apparent price. No offchain price or route is mandatory for execution.

---

# 6. Rent — seven days

Rent receives gross Asset without upfront Rent fee, locking full contractual Quote. The position has an exact start/end and fixed full-term gross Asset Yield. TERM is a global immutable protocol constant of exactly 604800 seconds, not a Market parameter, selectable maturity, calendar week or rollover at midnight. The user can repay part or all before maturity; if not repaid, the remaining Asset is retained and remaining Quote is allocated to providers. No price-triggered liquidation or margin top-up. The locked Quote can be forfeited at maturity; token prices and availability can move in the meantime.

## Inputs and pricing

Select Asset/Quote direction, Asset amount, and an absolute target boundary (the SDK may derive this from a maximum maker-favorable distance from the current REF). Show the selected boundary, REF snapshot, maximum distance/price, and absolute bounds in the user's displayed denomination. Rent walks from the far target inward toward REF: direction 0 descends ticks above REF; direction 1 ascends ticks below REF. There is no fixed candidate or leg count limit. It does not choose nearest-first or widen outside the user's bounds. At REF or on the wrong side, capacity is zero. At one GRID (the first positive aligned distance) the capacity target is 10% of local Active principal less existing Active Working; at ten or more GRID it saturates at 100%, still capped by Available. Rate is based on integrated directional utilization and a distance discount; the currently displayed marginal rate is not the fixed full-term order quote. Do not show the 1%/day mathematical maximum as a guaranteed rate.

Show concrete `RentLimits`: absolute min/max ticks, target, `maxQuote`, full-term `maxYield`, `minAsset`, and explicit `partialFill`. Preview gross Asset receipt, locked Quote, actual fill boundaries, weighted contractual price, full-term Yield, exact maturity, fee (zero upfront), estimated accrued repayment for chosen times and both terminal outcomes. Quote bounds and Yield bounds are separate. Require user authorization for partial execution and show remaining requested amount. Expired quotes are refreshed; do not widen price bounds without user approval.

Rent action uses `rent`. Use Lens `previewMaterializedRent` and then actual Core simulation. Uninitialized REF, saturated candidates, prior commitments or insufficient depth within the user's bounds can prevent a quote even when the Market has headline liquidity. If materialized preview has due maturities, communicate that actual simulation may differ. Never claim a preview is a guaranteed fill. When a Rent requires many cells, disclose gas and offer smaller independently managed Rent orders where appropriate; no single-transaction repayment requirement follows from a large order.

---

# 7. Repay, Renew and maturity

## Repay

The owner returns some or all remaining Asset plus accrued gross Yield, recovering the proportional locked Quote. A partial repayment follows stored leg order and retains order identity and original end; full repayment releases exact remaining Quote and ends liveness. Display Asset principal returned, accrued Yield in Asset, total approval/payment, Quote unlocked, remaining balances and time. Read the constant-size `orderState(id)` or Lens `order(id)` header: `remainingAsset`, `remainingQuote`, `redeemableQuote`, `live`, `cursor` and `legCount`. A full repayment uses the actual `remainingAsset`; do not assume a sentinel value. Use `orderLegs(id,offset,count)` only for paginated detail or sizing the next batch; start at the current cursor when planning settlement.

Repay uses `repay(id, amount, maxYield, deadline)`. It processes only the affected outstanding legs, skipping prior repaid legs by cursor; a large fragmented Rent can be repaid in independent smaller amounts without scanning its entire history. Use simulation to select a positive affordable amount, including a single leg or part of one when necessary. Re-read the header and quote between transactions; show progress, remaining locked Quote and the unchanged original deadline. Do not assume one transaction or an aggregate multi-transaction fee/rounding estimate is guaranteed. Splitting actions can change raw-unit fee floors and intermediate Quote refunds. Yield rounding is cumulative per leg; minimum billable elapsed time is one second. A user can repay before the exact end, never at or after maturity. A pending transaction can cross maturity; do not promise last-second success or guaranteed recovery irrespective of gas and deadline.

## Renew

Optional action before maturity, at a later timestamp than start: select a positive amount no greater than the old order's remaining Asset, settle that portion and accrued Yield, then rent exactly the same Asset amount anew for seven days. Use `renew(id, amount, limits, maxAdditionalQuote, maxAccruedYield, deadline)`; `limits.partialFill=false` for the replacement. The Core returns a **new order ID**, including for a full renewal. The old order keeps its unrenewed remainder, original end and repayment cursor; if fully renewed it is no longer live. Track the `Renewed(oldId,newId,amount,newEnd)` event plus Repaid/RentOpened, without counting the replacement principal twice. A managed position can group multiple orders under its own Safe. Do not imply that renewing one portion extends other portions' maturities.

The Core nets matching Asset principal and the two Quote transfers; the owner pays old accrued Yield and any additional Quote or receives excess Quote. Fresh limits and liquidity are required, not grandfathered. A partial renewal of the old order is supported, but a partial fill of the selected replacement amount is not: insufficient replacement capacity reverts that transaction atomically and leaves old rights unchanged. Display amount selected, old accrued Yield, new full-term Yield, new end, max additional Quote, amount of Quote returned or needed, and new leg prices. Present full and partial Renew with clear independent deadlines. Large orders can be renewed in separately authorized batches with fresh quotes and IDs. Do not schedule or promise automatic renewal by default. Any automation requires explicit separate authorization, user limits and failure handling.

## Maturity

At exact end, a Rent becomes non-live regardless of whether a cell has been synchronized. Remaining Quote is used for maker settlement; no unpaid Asset Yield is invented and renter has no residual repayment or Quote-unlock right. Retained header balances can represent historical unpaid amounts; `redeemableQuote=0` when non-live. No manual renter Close or liquidation action. Materialization is cell-local through `sync` and normal actions; show “Matured” rather than “still open” while storage remains. History may be event-derived; do not treat aggregate `Matured` as per-order closure logs. No keeper or global Close index is required; payout requires an actual claim transaction.

---

# 8. Orders — ownership and claims

Orders contains separate direct-wallet Limit (Provide) and Rent views. Managed positions are listed and managed in their respective Range and Multiply sections. Show the chain, version, Market and owner. Never double-count the same Safe-owned or wallet-owned cell in portfolio totals. Include cells with zero shares and remaining principal, pending tickets, fractional amounts or funded Yield. For Rent show only live orders as active, with a separate historical view if available. A resolved retained record is not a live claim. Distinguish fully repaid, fully renewed and matured using actual state and events; group related IDs without obscuring distinct maturities.

For every provider cell show actual token principal, Available vs Working share, funded/eligible Yield, pending/funded Exit, time since vesting reset and actionable claims. For a multi-cell grouping, preview per-cell effects and chain-sized transaction batches; avoid promises of atomic multi-transaction execution. Chart/price movement and portfolio history are optional; onchain token amounts are authoritative.

## Exit

The owner requests a share burn, expressed as a percentage or token-economic estimate. Available principal becomes immediately funded credit; the Working part becomes a FIFO pending entitlement (up to one ticket per direction per cell). Funding is due no later than request + TERM, assuming ordinary chain execution and compatible token behavior. This is a funding guarantee, not a guaranteed wall-clock transfer or market value. No new Rent uses the exited shares; other Active liquidity remains eligible. No new price trigger or admin approval. Show immediate funded principal, pending exposure, possible token outcomes, latest funding time, forfeiture and gas. Use per-cell `minImmediateX36`, explicit share burn and deadline. Same-timestamp guard applies; full burn is allowed, partial burn cannot leave invalid dust shares. Combine Exit then Withdraw where useful and simulate; the user need not exit other cells to claim a specific cell.

## Yield and vesting

Funded Yield is earned when Rent Repays/Renews, not when it merely opens or matures. The 1% Yield fee is already removed before provider distribution. Active age is measured from the last successful Provide or early Active Collect on that cell, capped at seven days. A fully vested Active Collect preserves age. Early Active Collect on a nonzero-share account resets both legs' shared clock, even if payout is zero; preview this consequence. A Provide resets age. Exit preserves remaining Active age, crystallizes the exited vested amount, forfeits its unvested amount and freezes the applicable age on new FIFO tickets for future funded Yield. Principal is independent of vesting. Once fully vested, future funding is fully eligible until next reset. Show eligible vs unvested funded Yield, not unrealized promised future interest. Claim-only actions that do not select Active Yield must not be presented as resetting the Active clock. If planning early Active Collect and Exit together, Exit first to respect the same-timestamp guard. Vesting does not guarantee protection from JIT Yield dilution or late-entry principal conversion risk; these remain economic release considerations.

## Withdraw and Collect

Withdraw claims funded principal, independently of Yield vesting. Collect claims funded/eligible Yield, optionally Active and funded principal. Claims synchronize their own cell, accept caller-selected local FIFO tickets without a fixed count cap, and may select token0, token1 or both. Unselected minimums must be zero. Support healthy-token-only payout when the other token fails. A combined payout may fail atomically. Show token-specific minimum payouts, recipient and any remaining credits. Batch by actual gas; preserve single-cell/single-ticket recovery. When batching Collect, account for the shared Active clock and token-specific credits; do not repeat Active Collect unintentionally. Owner may designate/revoke an Exit recipient for a cell; a delegate may only withdraw to itself and may not Collect for the owner. Never request third-party claims to an arbitrary address. The owner may direct its own claims to an explicit recipient. No indexer or Safe module must be required for these direct core actions.

---

# 9. Multiply

Multiply is an SDK-composed strategy, not a separate economic primitive or product-specific protocol contract. Each new Multiply position uses its own verified Safe v1.5.0 with the correct YieldFlash enabled by the owner when needed. The Safe owns its Rent positions and balances; its owner authorizes a plan for each action. UI may show Pump (long-like) and Dump (short-like) directions and estimated exposure multiple, but leverage amount depends on actual liquidity, costs and execution. Do not promise fixed multiples or automatic stop loss. No core price liquidation; strategy loss, expired Rent and forfeited Quote remain possible.

For a Pump (long-like) strategy, a candidate flow is Flash Quote → buy the desired Asset on an external venue → use that Asset as locked Quote in a Rent of the original Quote token → repay Flash. For a Dump (short-like) strategy, a candidate flow is Flash Asset → sell it for the other token → lock the sale proceeds as Quote in a Rent of Asset → repay Flash. User contribution, relative execution prices, fees and capacity determine whether either flow is feasible. **The SDK must construct and validate actual asset flows:** no fixed leverage formula or hardcoded route is specified here. Opening flows must be independently simulated and validated against real liquidity; do not display a route until valid. Closing can use Flash to source repayment principal and Yield, recover locked Quote and execute external conversions as needed. A close of a strategy is distinct from a core maturity/Close operation. Retain direct Safe Repay/Withdraw access if the module is disabled. A managed Multiply position may compose multiple core operations and Rent IDs within its dedicated Safe; isolation from other managed positions is a product requirement, not protocol enforcement. A fragmented strategy may require independently solvent, explicitly authorized partial closing transactions; do not split an atomic Flash obligation across transactions.

Safe-based YieldFlash execution requires chain-, Core-, Safe- and deadline-bound plans with caller-sized action/assertion arrays and metadata; module execution is ordinary CALL and respects Module Guards. Validate targets, calldata, recipient, allowances, chain and complete balance effects; use Safe transaction authorization. Each action declares its return policy: `CallSuccess` (0) for ordinary calls with arbitrary return data; `ERC20Bool` (1) for strict true; `ERC20BoolOrEmpty` (2) only for explicitly supported no-return tokens. False or malformed ERC-20 results fail under the token policies. Choose the correct policy for known token operations rather than treating EVM success alone as proof of success. Require strategy-specific final balance assertions for critical outcomes, checked after Flash repayment. No arbitrary module installation or spender approval as a hidden prerequisite. If verified Safe infrastructure is unavailable, disable new Safe-based Range and Multiply flows, not direct Core/Lens actions or compatible existing-position recovery.

---

# 10. Fees, previews and execution

| Operation | Fee displayed |
| --- | --- |
| Swap | 0.1% gross Asset taker; 0.01% gross Quote Active conversion |
| Matured Rent | Active conversion 0.01% / Exit conversion 0.1% of allocated gross Quote |
| Repay/Renew | 1% of funded gross Yield deducted from maker proceeds; renter pays gross accrued Yield |
| Flash | 0.01% of accessed token |
| Rent / Provide / Exit / Withdraw / Collect / sync / fund | No protocol fee (gas separate) |

Use raw integer floor scope per protocol, not displayed percentages rounded into execution values. Show expected user-paid token amount separately from maker/protocol allocations and external venue/gas costs. A Renew has no additional fee beyond normal funded Yield. Maturity pays no Asset Yield. No implied fixed APR or annualized return guarantee. Batch partitioning may affect fees and rounding; quote each transaction under actual scope.

## SDK and adapter contract

Expose typed Market, cell, provider, order and ticket reads; caller-sized book/range/order-leg pages; exact price and decimal conversion; materialized previews; Core simulation; operation construction, allowance planning, receipt decoding, and strategy composition. Map product intents to actual ABI, not hypothetical legacy calls:

```text
createMarket
provide / exit / withdraw / collect / setExitRecipient
swap / rent / repay / renew / sync
fund / flash / multicall
```

Lens reads: `market`, `cell`, `range`, `book`, `provider`, `materializedExit`, `order`, `orderLegs`, `admissionHeadroomX36`, `fundingRecord`, `previewMaterializedSwap`, `previewMaterializedRent`. Core `orderState` returns the header only. Book pagination uses returned `hasMore` and inclusive `nextLower` when true; use caller-selected page sizes within RPC limits. Leg pagination uses explicit offset/count, ending at the stored leg count. No fixed protocol page size. Supply/Exit/Collect/Repay/Renew previews use fixed-block reads and actual Core simulation; no invented `previewProvide` contract selector. A preview should include request, simulation state/block, fee/amounts, limits, due-maturity flags, expected effects, deadline and errors. `meetsLimits` checks user trade limits only. Separate `admission` status (`Unknown=0`, `Pass=1`, `Fail=2`) concerns token-wide accounting headroom, not transfer compatibility or successful execution. Due maturities can make admission Unknown. Simulate the intended actual call even when both checks pass. Use `bigint` and explicit raw/X36 units. Construct transactions from the actual deployment ABI, preserve caller identity for multicall, decode ordered returned bytes against each selector and executed events from receipts. Revalidate quotes before signing and after any material state change. Never pass an EOA as simulation sender for a Safe-owned position.

YieldOrders is the canonical protocol-facing ERC-20 spender per deployment. `fund` moves the authenticated caller's tokens to a recipient without Market accounting; it is not a deposit. Approvals for external venues and Safe-owned funds remain separate. Use minimal/appropriate allowances, make scope visible and avoid legacy approval reuse across versions. Use wrapped native tokens for ERC-20 core actions. Page reads at a common block, bound requests, invalidate stale data after receipts, stream only changes, avoid unnecessary rerenders and cancel stale requests on account/network changes. Use actual gas estimation and caller-approved transaction sizing; do not substitute historical protocol caps or assume an out-of-gas transaction will return partial progress. For settlement prefer independently executable amounts/tickets/cells when atomic composition is unnecessary.

---

# 11. Infrastructure

The protocol and product must remain usable without an indexer or centralized execution service. YieldLens and onchain state are the source of truth. No background tick synchronization or maturity settlement worker is required; normal protocol actions perform cell-local lazy synchronization, and explicit `sync` remains available when needed.

| Component | Responsibility |
| --- | --- |
| Data | Optional market discovery, token metadata, caching, history and analytics. Never authoritative for executable liquidity, ownership or claims. |
| Resolver | Optional market-making infrastructure that discovers and executes profitable atomic price differences using the SDK and YieldFlash. Simulate actual execution, including fees and costs, and enforce authorized balance assertions. |
| MCP & Skills | Expose SDK reads, previews and authorized actions to AI agents; provide protocol documentation and execution guidance. Use the same execution limits and permissions as other integrations. |

Infrastructure implementation is specified separately. No infrastructure service is required for direct protocol execution or settlement. Update ABI consumers, event decoding, versioned registry/manifest, SDK, CLI, MCP, Data and frontend together; do not claim compatibility based on a Solidity-only build. Preserve version-specific access to older positions.

---

# 12. Errors, token compatibility and release

Use economic errors: “Reference price is not initialized”, “Price outside the supported grid”, “Not enough Rent capacity within your price limits”, “Liquidity or Yield changed”, “Better-priced liquidity outside your price bounds”, “Token accounting capacity exceeded”, “Repay deadline passed”, “This Rent has matured”, “Renew could not fill the selected amount”, “Withdrawal partly pending”, “This action resets vesting”, “Selected token transfer failed”, “Safe infrastructure not verified”. Distinguish resource/estimate failures from actual depth and economic limits. Offer a revised quote, smaller authorized batch or independent healthy-token claim where appropriate; do not silently loosen limits, increase allowances or reroute. Explain wallet rejections, wrong version/network, RPC faults and simulation failures separately.

Permissionless token creation does not make arbitrary ERC-20s safe. Transfer taxes, blacklists, rebases, deceptive balance behavior, privileged burns and external token side effects can cause losses or block actions. Exact-transfer checks and token-local accounting reduce some failure modes, not all. No admin rescue or guaranteed recovery. Show risk without claiming that every unusual token is necessarily unusable.

**Release criteria:** Before enabling a deployment, verify chain manifest and runtime identities, published ABI and SDK version; test both directions, decimals and grid rounding, every action/limit, directional REF and better-price handling, fragmented Rent and bounded repayment progress, partial/full Renew with new IDs, maturity/expiry, vesting reset/frozen tickets, independent claims, admission vs user limits, stale RPC/indexer failure, Safe authorization and return policies, and actual strategy balance flows. Preserve legacy access. Complete protocol economic and security gates; verify existing navigation, direct-wallet Market actions and isolation of managed Range and Multiply accounts, including Rerange with pending Exit. JIT Yield dilution, late entry, Rent-vs-Swap economics and residual REF risk remain open release evidence, not silently changed policies. Default allocation presets, detailed visual layouts and strategy exposure caps remain product implementation choices, not changes to protocol economics. This specification describes target behavior; it does not assert that the product or all integrations have already been updated or tested.
