// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IYieldEvents} from "../interfaces/IYieldEvents.sol";
import {PriceGrid} from "./PriceGrid.sol";
import {TimeGrid} from "./TimeGrid.sol";
import {ProductSum, Ticket} from "./ProductSum.sol";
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
    }

    struct Cell {
        Side[2] sides;
        ProductSum.Ownership ownership;
        mapping(address => uint256[]) exitTicketIds;
    }

    struct Market {
        MarketData data;
        PriceGrid.Book book;
        mapping(uint16 => Cell) cells;
        // Permanent mint registration, packed by canonical cell ID for multi-cell Provide.
        mapping(address => mapping(uint16 => uint256)) providerRegistration;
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
        Allocation[] calldata allocations
    ) public returns (uint256[2] memory raw) {
        Market storage m = requireMarket(s, market);
        uint16 first = PriceGrid.cellAt(lower);
        uint256 length = allocations.length;
        if (length == 0 || length > CELL_COUNT - first) revert InvalidInput();
        for (uint256 i; i < length; ++i) {
            uint256[2] memory deposit = allocateCell(s, owner, market, first + uint16(i), allocations[i]);
            raw[0] += deposit[0];
            raw[1] += deposit[1];
        }
        for (uint8 dir; dir < 2; ++dir) {
            if (raw[dir] == 0) continue;
            address token = m.data.tokens[dir];
            s.liability[token] += raw[dir] * UNIT;
            checkAdmission(s, token);
        }
        emit IYieldEvents.RangeProvided(market, owner, lower, length, raw[0], raw[1]);
    }

    function allocateCell(
        State storage s,
        address owner,
        bytes32 market,
        uint16 id,
        Allocation calldata allocation
    ) private returns (uint256[2] memory deposit) {
        deposit = [allocation.amount0, allocation.amount1];
        if (deposit[0] > MAX_ACCOUNTING_AMOUNT || deposit[1] > MAX_ACCOUNTING_AMOUNT) revert LimitExceeded();
        if (deposit[0] == 0 && deposit[1] == 0) revert InvalidInput();
        syncCell(s, market, id);
        Market storage m = s.markets[market];
        Cell storage cell = m.cells[id];
        uint256[2] memory principal = [
            cell.sides[0].available + activeWorking(cell.sides[0]),
            cell.sides[1].available + activeWorking(cell.sides[1])
        ];
        int24 tick = PriceGrid.boundary(id, 1);
        uint256 shares = ProductSum.mint(
            cell.ownership,
            owner,
            deposit,
            allocation.minShares,
            principal,
            [-tick, tick + PRICE_GRID],
            clock()
        );
        uint16 wordIndex = id >> 8;
        uint256 bit = uint256(1) << (id & 255);
        uint256 word = m.providerRegistration[owner][wordIndex];
        if ((word & bit) == 0) {
            m.providerRegistration[owner][wordIndex] = word | bit;
            s.provideRefs[owner].push(ProviderRef(market, tick));
        }
        for (uint8 dir; dir < 2; ++dir) {
            if (deposit[dir] != 0) moveAvailable(m, id, dir, int256(deposit[dir] * UNIT));
        }
        emit IYieldEvents.SharesChanged(market, owner, tick, shares);
    }

    function reserveExit(
        State storage s,
        address owner,
        bytes32 market,
        uint16 id,
        uint256 shares,
        uint256[2] calldata minimum
    ) public returns (uint256[2] memory ticketIds) {
        syncCell(s, market, id);
        Market storage m = s.markets[market];
        Cell storage cell = m.cells[id];
        uint64 nowTime = clock();
        ProductSum.Burn memory result = ProductSum.burn(
            cell.ownership,
            owner,
            shares,
            [cell.sides[0].available, cell.sides[1].available],
            [activeWorking(cell.sides[0]), activeWorking(cell.sides[1])],
            minimum,
            nowTime
        );
        int24 lower = PriceGrid.boundary(id, 1);
        for (uint8 dir; dir < 2; ++dir) {
            s.liability[m.data.tokens[dir]] -= result.forfeited[dir];
            if (result.immediate[dir] != 0) moveAvailable(m, id, dir, -int256(result.immediate[dir]));
            uint256 pending = result.pending[dir];
            if (pending == 0) continue;
            ticketIds[dir] = issueTicket(s, owner, market, id, dir, pending, result.age, nowTime);
        }
        emit IYieldEvents.SharesChanged(market, owner, lower, cell.ownership.providers[owner].shares);
    }

    function issueTicket(
        State storage s,
        address owner,
        bytes32 market,
        uint16 id,
        uint8 dir,
        uint256 pending,
        uint64 age,
        uint64 nowTime
    ) private returns (uint256 ticketId) {
        Market storage m = s.markets[market];
        Cell storage cell = m.cells[id];
        ticketId = ++s.lastTicket;
        uint64 deadline = nowTime + uint64(TERM);
        ProductSum.issue(
            cell.ownership.exits[dir],
            s.ticketsById[ticketId],
            market,
            id,
            dir,
            owner,
            pending,
            age,
            deadline
        );
        cell.exitTicketIds[owner].push(ticketId);
        cell.sides[dir].pending += pending;
        m.data.activeWorking[dir] -= pending;
        emit IYieldEvents.ExitRequested(ticketId, market, owner, PriceGrid.boundary(id, 1), dir, deadline, pending);
    }

    function claim(
        State storage s,
        bytes32 market,
        uint16 id,
        address owner,
        uint256[] calldata tickets,
        uint8 tokenMask,
        bool collectYield,
        bool active,
        bool principal
    ) public returns (uint256[2] memory) {
        if (tokenMask == 0 || tokenMask > 3) revert InvalidInput();
        syncCell(s, market, id);
        Market storage m = s.markets[market];
        (uint256[2] memory raw, uint256[2] memory forfeited) = ProductSum.claim(
            m.cells[id].ownership,
            s.ticketsById,
            tickets,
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
            uint256 proceeds = YieldMath.conversionNet(quote * UNIT, ACTIVE_FEE_BPS);
            moveAvailable(m, id, dir, -int256(asset));
            moveAvailable(m, id, 1 - dir, int256(proceeds));
            s.liability[m.data.tokens[dir]] -= asset;
            s.liability[m.data.tokens[1 - dir]] += proceeds;
            if (!m.data.refInitialized || YieldMath.distance(m.data.refTick, tick, dir) > 0) {
                m.data.refTick = tick;
                m.data.refInitialized = true;
            }
            result.asset += net;
            result.quote += quote;
            result.fills = FillBuffer.append(result.fills, count++, Fill(id, net, quote, 0));
            if (size != depth || (dir == 0 ? id == CELL_COUNT - 1 : id == 0)) break;
            cursor = dir == 0 ? id + 1 : id - 1;
        }
        FillBuffer.finish(result.fills, count);
        checkAdmission(s, m.data.tokens[1 - dir]);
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
            cell.ownership,
            dir,
            x,
            grossQuote,
            yieldAmount,
            side.pending,
            matured
        );
        side.working -= x;
        side.pending -= allocation.exitPrincipal;
        side.locked -= amount.quote;
        m.data.activeWorking[dir] -= x - allocation.exitPrincipal;
        address assetToken = m.data.tokens[dir];
        address quoteToken = m.data.tokens[1 - dir];
        s.workingByToken[assetToken] -= x;
        s.liability[quoteToken] -= grossQuote - allocation.exitQuote - allocation.activeQuote;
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
        if (allocation.activeAsset != 0) moveAvailable(m, id, dir, int256(allocation.activeAsset));
        if (allocation.activeQuote != 0) moveAvailable(m, id, 1 - dir, int256(allocation.activeQuote));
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
                result.fills = FillBuffer.append(result.fills, search.count++, Fill(id, asset, quote, 0));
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
