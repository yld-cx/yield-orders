// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IYieldEvents} from "../interfaces/IYieldEvents.sol";
import {PriceGrid} from "./PriceGrid.sol";
import {TimeGrid} from "./TimeGrid.sol";
import {ProductSum, Provider, Ticket} from "./ProductSum.sol";
import {FillBuffer} from "./FillBuffer.sol";
import {YieldMath} from "./YieldMath.sol";
import "../Constants.sol";
import "../interfaces/YieldTypes.sol";

/// @dev Linked financial execution against the core's explicitly supplied storage.
library YieldEngine {
    struct Side {
        uint256 available;
        uint256 working;
        uint256 pending;
        uint256 locked;
        TimeGrid.Tree maturities;
        uint256 limitAvailable;
        uint256 limitWorking;
    }

    struct Cell {
        Side[2] sides;
        ProductSum.Accounts accounts;
        mapping(address => uint256[]) exitTicketIds;
    }

    struct Market {
        MarketData data;
        PriceGrid.Book book;
        mapping(uint16 => Cell) cells;
    }

    struct State {
        mapping(bytes32 => Market) markets;
        mapping(uint256 => Order) orders;
        mapping(uint256 => Ticket) ticketsById;
        mapping(address => uint256) liability;
        mapping(address => uint256) workingByToken;
        uint256 lastOrder;
        uint256 lastTicket;
        mapping(address => ProviderRef[]) provideRefs;
        mapping(address => uint256[]) rentIds;
    }

    function requireMarket(State storage s, bytes32 id) private view returns (Market storage market) {
        market = s.markets[id];
        if (market.data.tokens[0] == address(0)) revert InvalidInput();
    }

    function clock() private view returns (uint64) {
        if (block.timestamp > type(uint64).max - TERM) revert InvalidState();
        return uint64(block.timestamp);
    }

    function checkAdmission(State storage s, address token) private view {
        // Each live raw Asset unit can return at most one principal and one Yield unit.
        if (s.liability[token] + 2 * s.workingByToken[token] > MAX_ACCOUNTING_AMOUNT * UNIT) revert LimitExceeded();
    }

    function activeWorking(Side storage side) private view returns (uint256) {
        return side.working - side.pending;
    }

    function allocate(
        State storage s,
        address owner,
        bytes32 market,
        int24 lower,
        Allocation[] calldata allocations,
        bool exit
    ) public returns (uint256[2] memory raw) {
        Market storage m = requireMarket(s, market);
        uint16 first = PriceGrid.cellAt(lower);
        uint256 length = allocations.length;
        if (length == 0 || length > CELL_COUNT - first) revert InvalidInput();
        for (uint256 i; i < length; ++i) {
            uint256[2] memory deposit = allocateCell(s, owner, market, first + uint16(i), allocations[i], exit);
            raw[0] += deposit[0];
            raw[1] += deposit[1];
        }
        for (uint8 dir; dir < 2; ++dir) {
            if (raw[dir] == 0) continue;
            address token = m.data.tokens[dir];
            s.liability[token] += raw[dir] * UNIT;
            checkAdmission(s, token);
        }
        emit IYieldEvents.Provided(market, owner, lower, exit, length, raw[0], raw[1]);
    }

    function allocateCell(
        State storage s,
        address owner,
        bytes32 market,
        uint16 id,
        Allocation calldata allocation,
        bool exit
    ) private returns (uint256[2] memory deposit) {
        deposit = [allocation.amount0, allocation.amount1];
        if (deposit[0] > MAX_ACCOUNTING_AMOUNT || deposit[1] > MAX_ACCOUNTING_AMOUNT) revert LimitExceeded();
        if (deposit[0] == 0 && deposit[1] == 0) revert InvalidInput();
        syncCell(s, market, id);
        Market storage m = s.markets[market];
        Cell storage cell = m.cells[id];
        int24 tick = PriceGrid.boundary(id, 1);
        if (!exit) {
            uint256[2] memory principal = [
                rangeAvailable(cell.sides[0]) + rangeWorking(cell.sides[0]),
                rangeAvailable(cell.sides[1]) + rangeWorking(cell.sides[1])
            ];
            ProductSum.mint(
                cell.accounts.range,
                owner,
                deposit,
                allocation.minShares,
                principal,
                [-tick, tick + PRICE_GRID],
                MAX_TOTAL_SHARES - activeLimitShares(cell, 0) - activeLimitShares(cell, 1),
                clock()
            );
            recordProvide(s, cell.accounts.range, owner, ProviderRef(market, tick, OwnershipRef(0, 0)));
        }
        for (uint8 dir; dir < 2; ++dir) {
            if (deposit[dir] == 0) {
                if (allocation.minShares[dir] != 0) revert LimitExceeded();
                continue;
            }
            if (exit) {
                mintLimit(s, cell, owner, market, tick, dir, deposit[dir], allocation.minShares[dir]);
                cell.sides[dir].limitAvailable += deposit[dir] * UNIT;
            }
            moveAvailable(m, id, dir, int256(deposit[dir] * UNIT));
        }
    }

    function rangeAvailable(Side storage side) private view returns (uint256) {
        return side.available - side.limitAvailable;
    }

    function rangeWorking(Side storage side) private view returns (uint256) {
        return activeWorking(side) - side.limitWorking;
    }

    function activeLimitShares(Cell storage cell, uint8 dir) private view returns (uint256) {
        Side storage side = cell.sides[dir];
        if (side.limitAvailable == 0 && side.limitWorking == 0) return 0;
        ProductSum.Limit storage limit = cell.accounts.limits[dir];
        return limit.generations[limit.latest].shares;
    }

    function mintLimit(
        State storage s,
        Cell storage cell,
        address owner,
        bytes32 market,
        int24 tick,
        uint8 dir,
        uint256 raw,
        uint256 minimum
    ) private {
        ProductSum.Limit storage limit = cell.accounts.limits[dir];
        Side storage side = cell.sides[dir];
        uint256 principal = side.limitAvailable + side.limitWorking;
        if (principal == 0) ++limit.latest;
        ProductSum.Ownership storage pool = limit.generations[limit.latest];
        ProductSum.mintLimit(
            pool,
            owner,
            raw,
            minimum,
            principal,
            MAX_TOTAL_SHARES - cell.accounts.range.shares - activeLimitShares(cell, 1 - dir),
            clock()
        );
        recordProvide(s, pool, owner, ProviderRef(market, tick, OwnershipRef(dir + 1, limit.latest)));
    }

    function recordProvide(
        State storage s,
        ProductSum.Ownership storage pool,
        address owner,
        ProviderRef memory ref
    ) private {
        Provider storage p = pool.providers[owner];
        if (!p.registered) {
            p.registered = true;
            s.provideRefs[owner].push(ref);
        }
        emit IYieldEvents.SharesChanged(
            ref.market,
            owner,
            ref.lower,
            ref.ownership.domain,
            ref.ownership.generation,
            p.shares
        );
    }

    function completeLimit(Cell storage cell, bytes32 market, uint16 id, uint8 dir) private {
        Side storage side = cell.sides[dir];
        if (side.limitAvailable != 0 || side.limitWorking != 0) return;
        ProductSum.Limit storage limit = cell.accounts.limits[dir];
        if (limit.latest == 0) return;
        ProductSum.Ownership storage pool = limit.generations[limit.latest];
        if (pool.completed) return;
        pool.completed = true;
        emit IYieldEvents.LimitCompleted(market, PriceGrid.boundary(id, 1), dir, limit.latest);
    }

    function reserveExit(
        State storage s,
        address owner,
        bytes32 market,
        uint16 id,
        OwnershipRef calldata ref,
        uint256 shares,
        uint256[2] calldata minimum
    ) public returns (uint256[2] memory ticketIds) {
        syncCell(s, market, id);
        Market storage m = s.markets[market];
        Cell storage cell = m.cells[id];
        uint64 nowTime = clock();
        bool limit = ref.domain != 0;
        ProductSum.Ownership storage pool = ProductSum.ownership(cell.accounts, ref);
        uint256[2] memory available;
        uint256[2] memory working;
        if (limit) {
            uint8 dir = ref.domain - 1;
            available[dir] = cell.sides[dir].limitAvailable;
            working[dir] = cell.sides[dir].limitWorking;
        } else {
            available = [rangeAvailable(cell.sides[0]), rangeAvailable(cell.sides[1])];
            working = [rangeWorking(cell.sides[0]), rangeWorking(cell.sides[1])];
        }
        ProductSum.Burn memory result = ProductSum.burn(
            pool,
            cell.accounts.credits[owner],
            owner,
            shares,
            available,
            working,
            minimum,
            nowTime,
            limit
        );
        int24 lower = PriceGrid.boundary(id, 1);
        for (uint8 dir; dir < 2; ++dir) {
            if (limit && dir + 1 == ref.domain) {
                cell.sides[dir].limitAvailable -= result.immediate[dir];
                cell.sides[dir].limitWorking -= result.pending[dir];
                completeLimit(cell, market, id, dir);
            }
            s.liability[m.data.tokens[dir]] -= result.forfeited[dir];
            if (result.immediate[dir] != 0) moveAvailable(m, id, dir, -int256(result.immediate[dir]));
            uint256 pending = result.pending[dir];
            if (pending == 0) continue;
            ticketIds[dir] = issueTicket(s, owner, market, id, dir, pending, result.age, nowTime, ref);
        }
        emit IYieldEvents.SharesChanged(market, owner, lower, ref.domain, ref.generation, pool.providers[owner].shares);
    }

    function issueTicket(
        State storage s,
        address owner,
        bytes32 market,
        uint16 id,
        uint8 dir,
        uint256 pending,
        uint64 age,
        uint64 nowTime,
        OwnershipRef calldata ref
    ) private returns (uint256 ticketId) {
        Market storage m = s.markets[market];
        Cell storage cell = m.cells[id];
        ticketId = ++s.lastTicket;
        uint64 deadline = nowTime + uint64(TERM);
        ProductSum.issue(
            cell.accounts.exits[dir],
            s.ticketsById[ticketId],
            market,
            id,
            dir,
            owner,
            pending,
            age,
            deadline,
            ref
        );
        cell.exitTicketIds[owner].push(ticketId);
        cell.sides[dir].pending += pending;
        m.data.activeWorking[dir] -= pending;
        emit IYieldEvents.ExitRequested(
            ticketId,
            market,
            owner,
            PriceGrid.boundary(id, 1),
            dir,
            deadline,
            pending,
            ref.domain,
            ref.generation
        );
    }

    function claim(
        State storage s,
        bytes32 market,
        uint16 id,
        address owner,
        uint256[] calldata tickets,
        OwnershipRef[] calldata refs,
        uint8 tokenMask,
        bool collectYield,
        bool active,
        bool principal
    ) public returns (uint256[2] memory) {
        if (tokenMask == 0 || tokenMask > 3) revert InvalidInput();
        syncCell(s, market, id);
        Market storage m = s.markets[market];
        (uint256[2] memory raw, uint256[2] memory forfeited) = ProductSum.claim(
            m.cells[id].accounts,
            s.ticketsById,
            tickets,
            refs,
            ProductSum.Claim(market, id, owner, tokenMask, collectYield, active, principal, clock())
        );
        s.liability[m.data.tokens[0]] -= forfeited[0];
        s.liability[m.data.tokens[1]] -= forfeited[1];
        return raw;
    }

    function executeSwap(
        State storage s,
        bytes32 market,
        uint8 dir,
        uint256 amount,
        SwapLimits calldata limits
    ) public returns (TradeResult memory result) {
        Market storage m = requireMarket(s, market);
        result.fills = new Fill[](1);
        uint16 cursor = dir == 0 ? 0 : CELL_COUNT - 1;
        uint256 count;
        uint256 budget = limits.exactOutput ? limits.maxQuote : Math.min(amount, limits.maxQuote);
        while (result.quote < budget && (!limits.exactOutput || result.asset < amount)) {
            (bool found, uint16 id) = PriceGrid.next(m.book, dir, cursor, dir == 0);
            if (!found) break;
            int24 tick = PriceGrid.boundary(id, dir);
            if (dir == 0 ? tick > limits.price.maxTick : tick < limits.price.minTick) break;
            // Do not skip better materialized liquidity outside the caller's interval.
            if (dir == 0 ? tick < limits.price.minTick : tick > limits.price.maxTick) revert LimitExceeded();
            (uint256 available, ) = synchronize(s, m.book, market, dir, cursor, id, dir == 0);
            uint256 depth = available / UNIT;
            (uint256 size, uint256 net, uint256 quote) = YieldMath.swapAmounts(
                tick,
                dir,
                depth,
                budget - result.quote,
                limits.exactOutput ? amount - result.asset : 0
            );
            if (size == 0) break;
            uint256 asset = size * UNIT;
            Fill memory fill = Fill(id, net, quote, 0, 0, 0, 0);
            allocateSwap(m, market, dir, asset, fill);
            s.liability[m.data.tokens[dir]] -= asset;
            s.liability[m.data.tokens[1 - dir]] += fill.limitProceedsX36 + fill.rangeProceedsX36;
            if (!m.data.refInitialized || YieldMath.distance(m.data.refTick, tick, dir) > 0) {
                m.data.refTick = tick;
                m.data.refInitialized = true;
            }
            result.asset += net;
            result.quote += quote;
            result.fills = FillBuffer.append(result.fills, count++, fill);
            if (size != depth || (dir == 0 ? id == CELL_COUNT - 1 : id == 0)) break;
            cursor = dir == 0 ? id + 1 : id - 1;
        }
        FillBuffer.finish(result.fills, count);
        checkAdmission(s, m.data.tokens[1 - dir]);
    }

    function allocateSwap(Market storage m, bytes32 market, uint8 dir, uint256 asset, Fill memory fill) private {
        Cell storage cell = m.cells[fill.cell];
        Side storage side = cell.sides[dir];
        fill.limitAssetX36 = Math.mulDiv(asset, side.limitAvailable, side.available);
        (fill.limitProceedsX36, fill.rangeProceedsX36) = ProductSum.splitQuote(
            fill.quote * UNIT,
            fill.limitAssetX36,
            asset
        );
        if (fill.limitAssetX36 != 0) {
            side.limitAvailable -= fill.limitAssetX36;
            ProductSum.Limit storage limit = cell.accounts.limits[dir];
            ProductSum.convert(limit.generations[limit.latest], fill.limitProceedsX36);
            emit IYieldEvents.Converted(
                market,
                PriceGrid.boundary(fill.cell, 1),
                dir,
                limit.latest,
                fill.limitAssetX36,
                fill.limitProceedsX36,
                fill.rangeProceedsX36
            );
            completeLimit(cell, market, fill.cell, dir);
        }
        moveAvailable(m, fill.cell, dir, -int256(asset));
        if (fill.rangeProceedsX36 != 0) moveAvailable(m, fill.cell, 1 - dir, int256(fill.rangeProceedsX36));
    }

    function openRental(
        State storage s,
        uint256 id,
        uint256 amount,
        RentLimits calldata limits
    ) public returns (TradeResult memory result) {
        Order storage order = s.orders[id];
        bytes32 market = order.market;
        uint8 dir = order.direction;
        Market storage m = requireMarket(s, market);
        if (!m.data.refInitialized) revert InvalidInput();
        result = planRent(s, m.book, market, dir, amount, limits, m.data.refTick);
        uint256 working = m.data.activeWorking[dir];
        uint256 total = m.data.available[dir] + working;
        for (uint256 i; i < result.fills.length; ++i) {
            Fill memory fill = result.fills[i];
            uint256 full = openLeg(m, order, fill, working, total);
            working += fill.asset * UNIT;
            result.yieldAmount += full;
            result.quote += fill.quote;
            if (result.quote > limits.maxQuote || result.yieldAmount > limits.maxYield) revert LimitExceeded();
            result.fills[i].yieldAmount = full;
            result.fills[i].limitAssetX36 = fill.limitAssetX36;
        }
        m.data.activeWorking[dir] = working;
        address assetToken = m.data.tokens[dir];
        address quoteToken = m.data.tokens[1 - dir];
        uint256 principal = result.asset * UNIT;
        s.liability[assetToken] -= principal;
        s.workingByToken[assetToken] += principal;
        s.liability[quoteToken] += result.quote * UNIT;
        checkAdmission(s, assetToken);
        checkAdmission(s, quoteToken);
        order.remainingAsset = uint128(result.asset);
        order.remainingQuote = uint128(result.quote);
    }

    function openLeg(
        Market storage m,
        Order storage order,
        Fill memory fill,
        uint256 working,
        uint256 total
    ) private returns (uint256 full) {
        uint8 dir = order.direction;
        int24 tick = PriceGrid.boundary(fill.cell, dir);
        int24 refTick = m.data.refTick;
        Side storage side = m.cells[fill.cell].sides[dir];
        if (fill.asset > YieldMath.capacity(side.available, activeWorking(side), tick, refTick, dir))
            revert InvalidState();
        full = YieldMath.fullYield(working, total, fill.asset, uint256(YieldMath.distance(refTick, tick, dir)));
        order.legs.push(
            Leg(fill.cell, uint128(fill.asset), uint128(fill.asset), uint128(fill.quote), uint128(full), 0, 0)
        );
        TimeGrid.point(side.maturities, order.end, fill.asset, fill.quote, true);
        uint256 principal = fill.asset * UNIT;
        fill.limitAssetX36 = Math.mulDiv(principal, side.limitAvailable, side.available);
        if (fill.limitAssetX36 != 0) {
            side.limitAvailable -= fill.limitAssetX36;
            side.limitWorking += fill.limitAssetX36;
        }
        side.working += principal;
        side.locked += fill.quote;
        moveAvailable(m, fill.cell, dir, -int256(principal));
    }

    function syncCell(State storage s, bytes32 market, uint16 id) public {
        Market storage m = requireMarket(s, market);
        Cell storage cell = m.cells[id];
        uint64 nowTime = clock();
        for (uint8 dir; dir < 2; ++dir) {
            (uint256 asset, uint256 quote) = TimeGrid.sync(cell.sides[dir].maturities, nowTime);
            if (asset == 0) continue;
            settle(s, market, id, dir, Payment(asset, quote, 0), true);
            emit IYieldEvents.Matured(market, PriceGrid.boundary(id, 1), dir, asset, quote);
        }
    }

    function repayLegs(
        State storage s,
        Order storage order,
        uint256 amount,
        uint256 maxYield
    ) public returns (Payment memory total) {
        if (amount == 0 || block.timestamp >= order.end) revert InvalidInput();
        if (amount > order.remainingAsset) revert LimitExceeded();
        uint256 elapsed = YieldMath.billableSeconds(block.timestamp - order.start);
        uint256 cursor = order.cursor;
        uint256 remaining = amount;
        // First pass determines the action-level fee over only the touched prefix.
        for (uint256 i = cursor; remaining != 0; ++i) {
            Leg storage leg = order.legs[i];
            uint256 asset = Math.min(leg.asset, remaining);
            (, , uint256 charged) = YieldMath.repayment(leg, asset, elapsed);
            total.yieldAmount += charged - leg.charged;
            remaining -= asset;
        }
        if (total.yieldAmount > maxYield) revert LimitExceeded();
        uint256 actionFee = YieldMath.fee(total.yieldAmount, YIELD_FEE_BPS);
        uint256 yieldPrefix;
        uint256 feePrefix;
        remaining = amount;
        while (remaining != 0) {
            Leg storage leg = order.legs[cursor];
            uint256 asset = Math.min(leg.asset, remaining);
            (uint256 quote, uint256 exposure, uint256 charged) = YieldMath.repayment(leg, asset, elapsed);
            uint256 gross = charged - leg.charged;
            yieldPrefix += gross;
            uint256 cumulativeFee = actionFee == 0 ? 0 : Math.mulDiv(actionFee, yieldPrefix, total.yieldAmount);
            uint256 net = gross - (cumulativeFee - feePrefix);
            feePrefix = cumulativeFee;

            syncCell(s, order.market, leg.cell);
            TimeGrid.point(
                s.markets[order.market].cells[leg.cell].sides[order.direction].maturities,
                order.end,
                asset,
                quote,
                false
            );
            settle(s, order.market, leg.cell, order.direction, Payment(asset, quote, net), false);
            leg.exposure = uint128(exposure);
            leg.charged = uint128(charged);
            leg.asset -= uint128(asset);
            leg.quote -= uint128(quote);
            if (leg.asset == 0) ++cursor;
            remaining -= asset;
            total.quote += quote;
        }
        order.cursor = uint16(cursor);
        order.remainingAsset -= uint128(amount);
        order.remainingQuote -= uint128(total.quote);
        total.asset = amount;
    }

    function settle(
        State storage s,
        bytes32 market,
        uint16 id,
        uint8 dir,
        Payment memory amount,
        bool matured
    ) private {
        Market storage m = s.markets[market];
        Cell storage cell = m.cells[id];
        Side storage side = cell.sides[dir];
        uint256 x = amount.asset * UNIT;
        uint256 grossQuote = amount.quote * UNIT;
        uint256 yieldAmount = amount.yieldAmount * UNIT;
        (ProductSum.Settlement memory allocation, uint256 ordinal) = ProductSum.fund(
            cell.accounts,
            dir,
            x,
            grossQuote,
            yieldAmount,
            side.pending,
            side.limitWorking,
            activeWorking(side),
            matured
        );
        side.working -= x;
        if (allocation.limitPrincipal != 0) {
            side.limitWorking -= allocation.limitPrincipal;
            if (!matured) side.limitAvailable += allocation.limitPrincipal;
        }
        side.pending -= allocation.exitPrincipal;
        side.locked -= amount.quote;
        m.data.activeWorking[dir] -= x - allocation.exitPrincipal;
        address assetToken = m.data.tokens[dir];
        address quoteToken = m.data.tokens[1 - dir];
        s.workingByToken[assetToken] -= x;
        s.liability[quoteToken] -= grossQuote - allocation.exitQuote - allocation.limitQuote - allocation.rangeQuote;
        if (!matured) s.liability[assetToken] += x + yieldAmount;

        if (allocation.exitPrincipal != 0) {
            emit IYieldEvents.ExitFunded(
                market,
                PriceGrid.boundary(id, 1),
                dir,
                ordinal,
                allocation.exitPrincipal,
                allocation.exitAsset,
                allocation.exitQuote,
                allocation.exitYield
            );
        }
        if (matured) {
            emit IYieldEvents.Converted(
                market,
                PriceGrid.boundary(id, 1),
                dir,
                allocation.limitPrincipal == 0 ? 0 : cell.accounts.limits[dir].latest,
                allocation.limitPrincipal,
                allocation.limitQuote,
                allocation.rangeQuote
            );
            if (allocation.limitPrincipal != 0) completeLimit(cell, market, id, dir);
            if (allocation.rangeQuote != 0) moveAvailable(m, id, 1 - dir, int256(allocation.rangeQuote));
        } else {
            uint256 returned = allocation.limitPrincipal + allocation.rangePrincipal;
            if (returned != 0) moveAvailable(m, id, dir, int256(returned));
        }
    }

    function moveAvailable(Market storage m, uint16 id, uint8 dir, int256 delta) private {
        Side storage side = m.cells[id].sides[dir];
        int256 available = int256(side.available) + delta;
        int256 total = int256(m.data.available[dir]) + delta;
        if (available < 0 || total < 0) revert InvalidState();
        side.available = uint256(available);
        m.data.available[dir] = uint256(total);
        PriceGrid.update(m.book, id, dir, uint256(available));
    }
    struct Search {
        uint16 cursor;
        uint256 count;
        uint256 inspected;
    }

    function planRent(
        State storage s,
        PriceGrid.Book storage book,
        bytes32 market,
        uint8 dir,
        uint256 amount,
        RentLimits calldata limits,
        int24 refTick
    ) private returns (TradeResult memory result) {
        if (YieldMath.distance(refTick, limits.target, dir) <= 0) revert InvalidInput();
        int24 start = YieldMath.rentStart(dir, limits);
        if (YieldMath.distance(refTick, start, dir) <= 0) revert InvalidInput();
        result.fills = new Fill[](1);
        Search memory search = Search(PriceGrid.cellAt(dir == 0 ? start - PRICE_GRID : start), 0, 0);
        while (result.asset < amount) {
            (bool found, uint16 id) = PriceGrid.next(book, dir, search.cursor, dir == 1);
            if (!found) break;
            int24 tick = PriceGrid.boundary(id, dir);
            if (
                YieldMath.distance(refTick, tick, dir) <= 0 ||
                tick < limits.price.minTick ||
                tick > limits.price.maxTick
            ) break;
            ++search.inspected;
            (uint256 available, uint256 working) = synchronize(s, book, market, dir, search.cursor, id, dir == 1);
            uint256 asset = Math.min(YieldMath.capacity(available, working, tick, refTick, dir), amount - result.asset);
            if (asset != 0) {
                uint256 quote = YieldMath.quoteAt(tick, dir, asset);
                if (quote > MAX_ACCOUNTING_AMOUNT) revert LimitExceeded();
                result.fills = FillBuffer.append(result.fills, search.count++, Fill(id, asset, quote, 0, 0, 0, 0));
                result.asset += asset;
            }
            if (dir == 0 ? id == 0 : id == CELL_COUNT - 1) break;
            search.cursor = dir == 0 ? id - 1 : id + 1;
        }
        FillBuffer.finish(result.fills, search.count);
        emit IYieldEvents.RentTraversal(market, dir, search.inspected, search.count);
    }

    function synchronize(
        State storage s,
        PriceGrid.Book storage book,
        bytes32 market,
        uint8 dir,
        uint16 cursor,
        uint16 id,
        bool ascending
    ) private returns (uint256 available, uint256 working) {
        syncCell(s, market, id);
        Side storage side = s.markets[market].cells[id].sides[dir];
        available = side.available;
        working = activeWorking(side);
        (bool found, uint16 current) = PriceGrid.next(book, dir, cursor, ascending);
        if (!found || id != current) revert InvalidState();
    }
}
