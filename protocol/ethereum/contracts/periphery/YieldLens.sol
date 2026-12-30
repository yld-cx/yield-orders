// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {Uint512} from "../libraries/Uint512.sol";
import {PriceGrid} from "../libraries/PriceGrid.sol";
import {FillBuffer} from "../libraries/FillBuffer.sol";
import {YieldMath} from "../libraries/YieldMath.sol";
import {ProductSum, Provider, Credits, Ticket, Funding} from "../libraries/ProductSum.sol";
import "../Constants.sol";
import "../interfaces/YieldTypes.sol";

/// @notice Views over the materialized book. Pending maturities are reported separately.
contract YieldLens {
    using Uint512 for Uint512.Value;

    struct CellView {
        int24 lower;
        YieldOrders.CellData materialized;
        uint256[2] rentCapacity;
        uint256[2] projectedAvailable;
        uint256[2] dueLimitProceedsX36;
        uint256[2] dueExitProceedsX36;
    }

    struct ProviderView {
        Provider account;
        uint256[2] principalX36;
        uint256[2] fundedYieldX36;
        uint256[2] eligibleYieldX36;
        uint256 age;
        uint256[2] availablePrincipalX36;
        uint256[2] workingPrincipalX36;
        uint256 proceedsX36;
        uint256 proceedsRemainder;
        bool cellHasDueMaturities;
    }

    struct ClaimView {
        Ticket ticket;
        Uint512.Value fundedThrough;
        uint256 assetPrincipalX36;
        uint256 quotePrincipalX36;
        uint256 newVestedYieldX36;
        uint256 newForfeitedYieldX36;
        bool cellHasDueMaturities;
    }

    struct ClaimSelection {
        uint256[] tickets;
        OwnershipRef[] ownership;
        uint8 tokenMask;
        bool vested;
        bool active;
        bool principal;
    }

    enum Admission {
        Unknown,
        Pass,
        Fail
    }

    struct RentPreview {
        TradeResult result;
        int24 refTick;
        uint256 inspected;
        bool meetsLimits;
        Admission admission;
        bool inspectedCellsHaveDueMaturities;
    }

    struct SwapPreview {
        TradeResult result;
        bool meetsLimits;
        Admission admission;
        bool inspectedCellsHaveDueMaturities;
    }

    YieldOrders public immutable CORE;

    constructor(YieldOrders core) {
        if (address(core).code.length == 0) revert InvalidInput();
        CORE = core;
    }

    function market(bytes32 id) external view returns (MarketData memory data, uint256[2] memory utilizationQ128) {
        data = CORE.marketState(id);
        for (uint8 dir; dir < 2; ++dir) {
            uint256 total = data.available[dir] + data.activeWorking[dir];
            utilizationQ128[dir] = YieldMath.utilization(data.activeWorking[dir], total);
        }
    }

    function cell(bytes32 id, int24 lower) public view returns (CellView memory) {
        return cellView(id, lower, CORE.marketState(id));
    }

    function cellView(bytes32 id, int24 lower, MarketData memory data) private view returns (CellView memory value) {
        value.lower = lower;
        value.materialized = CORE.cellState(id, lower);
        YieldOrders.CellData memory c = value.materialized;
        value.projectedAvailable = [c.available[0], c.available[1]];
        for (uint8 dir; dir < 2; ++dir) {
            int24 tick = dir == 0 ? lower + PRICE_GRID : lower;
            if (data.refInitialized) {
                value.rentCapacity[dir] = YieldMath.capacity(
                    c.available[dir],
                    c.working[dir] - c.pending[dir],
                    tick,
                    data.refTick,
                    dir
                );
            }
            uint256 due = c.dueAsset[dir] * UNIT;
            if (due == 0) continue;
            ProductSum.Settlement memory allocation = ProductSum.split(
                due,
                c.dueQuote[dir] * UNIT,
                0,
                c.pending[dir],
                c.limitWorking[dir],
                c.working[dir] - c.pending[dir],
                true
            );
            value.projectedAvailable[1 - dir] += allocation.rangeQuote;
            value.dueLimitProceedsX36[1 - dir] = allocation.limitQuote;
            value.dueExitProceedsX36[1 - dir] = allocation.exitQuote;
        }
    }

    function range(
        bytes32 id,
        int24 lower,
        uint256 count,
        address owner
    ) external view returns (CellView[] memory cells, ProviderView[] memory providers) {
        uint16 first = PriceGrid.cellAt(lower);
        if (count == 0 || count > CELL_COUNT - first) revert InvalidInput();
        MarketData memory data = CORE.marketState(id);
        cells = new CellView[](count);
        providers = new ProviderView[](count);
        for (uint16 i; i < count; ++i) {
            int24 tick = PriceGrid.boundary(first + i, 1);
            cells[i] = cellView(id, tick, data);
            providers[i] = this.provider(id, tick, owner, OwnershipRef(0, 0));
        }
    }

    function book(
        bytes32 id,
        uint8 dir,
        int24 fromLower,
        bool ascending,
        uint256 count
    ) external view returns (CellView[] memory cells, bool hasMore, int24 nextLower) {
        if (dir > 1) revert InvalidInput();
        uint16 first = PriceGrid.cellAt(fromLower);
        MarketData memory data = CORE.marketState(id);
        cells = new CellView[](Math.min(count, ascending ? CELL_COUNT - first : uint256(first) + 1));
        uint256 foundCount;
        int24 cursor = fromLower;
        while (cursor >= MIN_BOUNDARY && cursor < MAX_BOUNDARY) {
            (bool found, int24 lower) = CORE.nextAvailable(id, dir, cursor, ascending);
            if (!found) break;
            if (foundCount == cells.length) {
                hasMore = true;
                nextLower = lower;
                break;
            }
            cells[foundCount++] = cellView(id, lower, data);
            cursor = ascending ? lower + PRICE_GRID : lower - PRICE_GRID;
        }
        assembly ("memory-safe") {
            mstore(cells, foundCount)
        }
    }

    function provider(
        bytes32 id,
        int24 lower,
        address owner,
        OwnershipRef calldata ref
    ) external view returns (ProviderView memory value) {
        YieldOrders.CellData memory c = CORE.cellState(id, lower);
        YieldOrders.ProviderData memory data = CORE.providerState(id, lower, owner, ref);
        value.account = data.account;
        value.age = ProductSum.vestingAge(value.account.timestamp, block.timestamp);
        value.cellHasDueMaturities = c.dueAsset[0] != 0 || c.dueAsset[1] != 0;
        value.availablePrincipalX36 = data.availablePrincipalX36;
        value.workingPrincipalX36 = data.workingPrincipalX36;
        value.fundedYieldX36 = data.fundedYieldX36;
        value.eligibleYieldX36 = data.eligibleYieldX36;
        value.proceedsX36 = data.proceedsX36;
        value.proceedsRemainder = data.proceedsRemainder;
        for (uint8 dir; dir < 2; ++dir) {
            value.principalX36[dir] = value.availablePrincipalX36[dir] + value.workingPrincipalX36[dir];
        }
    }

    /// @notice Materialized buckets for selected burn shares. Simulate Exit for post-sync effects.
    function previewExitPrincipal(
        bytes32 id,
        int24 lower,
        address owner,
        OwnershipRef calldata ref,
        uint256 shares
    ) external view returns (uint256[2] memory available, uint256[2] memory working) {
        YieldOrders.OwnershipData memory pool = CORE.ownershipState(id, lower, ref);
        if (pool.completed || shares > CORE.providerState(id, lower, owner, ref).account.shares) revert InvalidInput();
        if (shares == 0) return (available, working);
        for (uint8 dir; dir < 2; ++dir) {
            available[dir] = ProductSum.shareOf(pool.available[dir], shares, pool.shares);
            working[dir] = ProductSum.shareOf(pool.working[dir], shares, pool.shares);
        }
    }

    /// @notice Previews the combined payout using settled state and its current vesting age.
    function previewMaterializedClaim(
        bytes32 id,
        int24 lower,
        address owner,
        ClaimSelection calldata selection
    ) external view returns (uint256[2] memory amounts, bool cellHasDueMaturities) {
        if (selection.tokenMask == 0 || selection.tokenMask > 3) revert InvalidInput();
        if (!selection.vested && (selection.active || !selection.principal)) revert InvalidInput();
        ProductSum.validateClaimOrder(selection.ownership);
        YieldOrders.CellData memory c = CORE.cellState(id, lower);
        cellHasDueMaturities = c.dueAsset[0] != 0 || c.dueAsset[1] != 0;
        Credits memory credits = CORE.creditState(id, lower, owner);
        uint256[2] memory active;
        for (uint256 i; i < selection.ownership.length; ++i) {
            OwnershipRef calldata ref = selection.ownership[i];
            YieldOrders.ProviderData memory p = CORE.providerState(id, lower, owner, ref);
            if (!p.account.registered) revert Unauthorized();
            if (selection.active) {
                bool completed;
                if (ref.domain != 0) {
                    uint8 dir = ref.domain - 1;
                    completed =
                        ref.generation < c.latestGeneration[dir] ||
                        (c.limitAvailable[dir] == 0 && c.limitWorking[dir] == 0);
                }
                for (uint8 dir; dir < 2; ++dir) {
                    if (selection.tokenMask & (1 << dir) == 0) continue;
                    if (completed) credits.vested[dir] += p.eligibleYieldX36[dir];
                    else active[dir] += p.eligibleYieldX36[dir];
                }
            }
            if (!selection.principal || ref.domain == 0) continue;
            uint8 token = 2 - ref.domain;
            credits.principal[token] += p.proceedsX36;
            credits.proceedsRemainder[token] += p.proceedsRemainder;
        }
        for (uint256 i; i < selection.tickets.length; ++i) {
            uint256 ticketId = selection.tickets[i];
            bool duplicate;
            for (uint256 j; j < i; ++j) {
                if (selection.tickets[j] == ticketId) {
                    duplicate = true;
                    break;
                }
            }
            if (duplicate) continue;
            Ticket memory t = CORE.ticketState(ticketId);
            if (t.owner != owner || owner == address(0) || t.market != id || t.cell != PriceGrid.cellAt(lower)) {
                revert Unauthorized();
            }
            (Funding memory delta, ) = CORE.materializedTicket(ticketId);
            credits.principal[t.direction] += delta.asset.narrow();
            credits.principal[1 - t.direction] += delta.quote.narrow();
            (uint256 vested, ) = ProductSum.ticketVesting(
                t.vestedProcessed,
                t.forfeitedProcessed,
                delta.yieldAmount.narrow(),
                t.age
            );
            credits.vested[t.direction] += vested;
        }
        for (uint8 dir; dir < 2; ++dir) {
            if (selection.tokenMask & (1 << dir) == 0) continue;
            uint256 principal = credits.principal[dir] + credits.proceedsRemainder[dir] / INDEX_SCALE;
            amounts[dir] =
                ((selection.vested ? credits.vested[dir] : 0) + active[dir] + (selection.principal ? principal : 0)) /
                UNIT;
        }
    }

    function materializedExit(uint256 id) external view returns (ClaimView memory value) {
        value.ticket = CORE.ticketState(id);
        (Funding memory delta, Uint512.Value memory end) = CORE.materializedTicket(id);
        value.fundedThrough = end;
        value.assetPrincipalX36 = delta.asset.narrow();
        value.quotePrincipalX36 = delta.quote.narrow();
        (value.newVestedYieldX36, value.newForfeitedYieldX36) = ProductSum.ticketVesting(
            value.ticket.vestedProcessed,
            value.ticket.forfeitedProcessed,
            delta.yieldAmount.narrow(),
            value.ticket.age
        );
        YieldOrders.CellData memory c = CORE.cellState(value.ticket.market, PriceGrid.boundary(value.ticket.cell, 1));
        value.cellHasDueMaturities = c.dueAsset[0] != 0 || c.dueAsset[1] != 0;
    }

    function order(uint256 id) external view returns (OrderState memory) {
        return CORE.orderState(id);
    }

    function orderLegs(uint256 id, uint256 offset, uint256 count) external view returns (Leg[] memory) {
        return CORE.orderLegs(id, offset, count);
    }

    function admissionHeadroomX36(address token) external view returns (uint256) {
        uint256 used = admissionUsedX36(token);
        uint256 cap = MAX_ACCOUNTING_AMOUNT * UNIT;
        return used < cap ? cap - used : 0;
    }

    function fundingRecord(
        bytes32 id,
        int24 lower,
        uint8 dir,
        uint256 ordinal
    ) external view returns (uint256 count, Funding memory record) {
        count = CORE.fundingCount(id, lower, dir);
        record = CORE.fundingRecord(id, lower, dir, ordinal);
    }

    function previewMaterializedSwap(
        bytes32 id,
        uint8 dir,
        uint256 amount,
        SwapLimits calldata limits
    ) external view returns (SwapPreview memory preview) {
        YieldMath.validateSwap(dir, amount, limits);

        TradeResult memory result;
        result.fills = new Fill[](1);
        uint256 count;
        uint256 budget = limits.exactOutput ? limits.maxQuote : Math.min(amount, limits.maxQuote);
        int24 cursor = dir == 0 ? MIN_BOUNDARY : MAX_BOUNDARY - PRICE_GRID;
        bool outsideLimit;
        uint256 quoteLiabilityIncrease;
        while (result.quote < budget && (!limits.exactOutput || result.asset < amount)) {
            (bool found, int24 lower) = CORE.nextAvailable(id, dir, cursor, dir == 0);
            if (!found) break;
            int24 tick = dir == 0 ? lower + PRICE_GRID : lower;
            if (dir == 0 ? tick > limits.price.maxTick : tick < limits.price.minTick) break;
            if (dir == 0 ? tick < limits.price.minTick : tick > limits.price.maxTick) {
                outsideLimit = true;
                break;
            }

            YieldOrders.CellData memory c = CORE.cellState(id, lower);
            if (c.dueAsset[0] != 0 || c.dueAsset[1] != 0) preview.inspectedCellsHaveDueMaturities = true;
            uint256 depth = c.available[dir] / UNIT;
            (uint256 gross, uint256 net, uint256 quote) = YieldMath.swapAmounts(
                tick,
                dir,
                depth,
                budget - result.quote,
                limits.exactOutput ? amount - result.asset : 0
            );
            if (gross == 0) break;
            result.asset += net;
            result.quote += quote;
            uint256 grossX36 = gross * UNIT;
            uint256 limitAsset = Math.mulDiv(grossX36, c.limitAvailable[dir], c.available[dir]);
            (uint256 limitQuote, uint256 rangeQuote) = ProductSum.splitQuote(quote * UNIT, limitAsset, grossX36);
            quoteLiabilityIncrease += limitQuote + rangeQuote;
            result.fills = FillBuffer.append(
                result.fills,
                count++,
                Fill(PriceGrid.cellAt(lower), net, quote, 0, limitAsset, limitQuote, rangeQuote)
            );
            if (gross != depth) break;
            cursor = dir == 0 ? lower + PRICE_GRID : lower - PRICE_GRID;
            if (cursor < MIN_BOUNDARY || cursor >= MAX_BOUNDARY) break;
        }
        FillBuffer.finish(result.fills, count);
        preview.result = result;
        preview.meetsLimits =
            !outsideLimit &&
            result.asset != 0 &&
            result.asset >= limits.minAsset &&
            (limits.exactOutput ? result.asset == amount : limits.partialFill || result.quote == amount);
        if (!preview.inspectedCellsHaveDueMaturities && result.asset != 0) {
            address quoteToken = CORE.marketState(id).tokens[1 - dir];
            preview.admission =
                admissionUsedX36(quoteToken) + quoteLiabilityIncrease <= MAX_ACCOUNTING_AMOUNT * UNIT
                    ? Admission.Pass
                    : Admission.Fail;
        }
    }

    function previewMaterializedRent(
        bytes32 id,
        uint8 dir,
        uint256 amount,
        RentLimits calldata limits
    ) external view returns (RentPreview memory preview) {
        YieldMath.validateRent(dir, amount, limits);
        MarketData memory data = CORE.marketState(id);
        preview.refTick = data.refTick;
        preview.result.fills = new Fill[](1);
        uint256 count;
        int24 start = YieldMath.rentStart(dir, limits);
        int24 cursor = dir == 0 ? start - PRICE_GRID : start;
        if (
            data.refInitialized &&
            YieldMath.distance(data.refTick, start, dir) > 0 &&
            cursor >= MIN_BOUNDARY &&
            cursor < MAX_BOUNDARY
        ) {
            uint256 working = data.activeWorking[dir];
            uint256 total = data.available[dir] + working;
            while (preview.result.asset < amount) {
                (bool found, int24 lower) = CORE.nextAvailable(id, dir, cursor, dir == 1);
                if (!found) break;
                int24 tick = lower + (dir == 0 ? PRICE_GRID : int24(0));
                int256 delta = YieldMath.distance(data.refTick, tick, dir);
                if (delta <= 0 || tick < limits.price.minTick || tick > limits.price.maxTick) break;
                ++preview.inspected;
                CellView memory viewData = cellView(id, lower, data);
                if (viewData.materialized.dueAsset[0] != 0 || viewData.materialized.dueAsset[1] != 0) {
                    preview.inspectedCellsHaveDueMaturities = true;
                }
                uint256 asset = Math.min(viewData.rentCapacity[dir], amount - preview.result.asset);
                if (asset != 0) {
                    uint256 quote = YieldMath.quoteAt(tick, dir, asset);
                    uint256 fullYield = YieldMath.fullYield(working, total, asset, uint256(delta));
                    working += asset * UNIT;
                    preview.result.fills = FillBuffer.append(
                        preview.result.fills,
                        count++,
                        Fill(
                            PriceGrid.cellAt(lower),
                            asset,
                            quote,
                            fullYield,
                            Math.mulDiv(
                                asset * UNIT,
                                viewData.materialized.limitAvailable[dir],
                                viewData.materialized.available[dir]
                            ),
                            0,
                            0
                        )
                    );
                    preview.result.asset += asset;
                    preview.result.quote += quote;
                    preview.result.yieldAmount += fullYield;
                }
                cursor = dir == 0 ? lower - PRICE_GRID : lower + PRICE_GRID;
                if (cursor < MIN_BOUNDARY || cursor >= MAX_BOUNDARY) break;
            }
        }
        FillBuffer.finish(preview.result.fills, count);
        preview.meetsLimits =
            preview.result.asset != 0 &&
            preview.result.asset >= limits.minAsset &&
            (limits.partialFill || preview.result.asset == amount) &&
            preview.result.quote <= limits.maxQuote &&
            preview.result.yieldAmount <= limits.maxYield;
        if (!preview.inspectedCellsHaveDueMaturities && preview.result.asset != 0) {
            bool fits =
                fitsAdmissionRaw(data.tokens[dir], preview.result.asset) &&
                    fitsAdmissionRaw(data.tokens[1 - dir], preview.result.quote);
            preview.admission = fits ? Admission.Pass : Admission.Fail;
        }
    }

    /// @dev Hypothetical raw Quote can exceed the range of an X36 word.
    function fitsAdmissionRaw(address token, uint256 increase) private view returns (bool) {
        uint256 used = admissionUsedX36(token);
        uint256 cap = MAX_ACCOUNTING_AMOUNT * UNIT;
        return used <= cap && increase <= (cap - used) / UNIT;
    }

    function admissionUsedX36(address token) private view returns (uint256) {
        return CORE.tokenLiabilityX36(token) + 2 * CORE.tokenWorkingX36(token);
    }
}
