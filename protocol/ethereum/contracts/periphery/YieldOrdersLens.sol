// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {UNIT, Q128, MAX_ACCOUNTING_AMOUNT, TRADE_FEE_DIVISOR} from "../libraries/Constants.sol";

import {YieldMath} from "../libraries/YieldMath.sol";

import {YieldOrders} from "../YieldOrders.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "../libraries/TickMath.sol";
import {Uint512} from "../libraries/Uint512.sol";

/// @notice Bounded, read-only discovery for a specific Yield Orders Core.
contract YieldOrdersLens {
    using Uint512 for Uint512.Value;
    uint16 public constant MAX_LEVELS = 64;
    uint16 public constant MAX_MARKETS = 16;
    uint16 public constant MAX_TOTAL_LEVELS = 256;
    uint16 public constant MAX_POSITIONS = 32;

    YieldOrders public immutable CORE;

    error InvalidInput();

    struct Level {
        int32 priceTick;
        uint256 availableSupply;
        uint256 workingSupply;
        uint256 availableX36;
        uint256 linkedPrincipalX36;
        uint256 regularPrincipalX36;
        uint256 exitWorkingX36;
    }

    struct Levels {
        Level[] ticks;
        int32 nextTick;
        bool hasMore;
    }

    struct MarketView {
        uint256 pairId;
        YieldOrders.Pair pair;
        int32 bestBidTick;
        int32 bestAskTick;
        bool hasBid;
        bool hasAsk;
        uint256 bestBidAvailable;
        uint256 bestAskAvailable;
        int32 referenceTickX2;
        bool hasReference;
        bool crossed;
        Levels asks;
        Levels bids;
    }

    struct EarnEntry {
        YieldOrders.ProviderRef provider;
        YieldOrders.EarnPositionView position;
    }

    struct TermEntry {
        uint256 positionId;
        YieldOrders.PositionView position;
    }

    struct Portfolio {
        EarnEntry[] earn;
        TermEntry[] terms;
        bool hasMore;
    }

    struct WithdrawalLeg {
        uint256 principalX36;
        uint256 workingToExitX36;
        uint256 principalOut;
        uint256 yieldOut;
    }

    struct Withdrawal {
        WithdrawalLeg asset;
        WithdrawalLeg quote;
        uint256 sharesBurned;
        bool pendingSettlement;
    }

    constructor(YieldOrders core) {
        if (address(core).code.length == 0) revert InvalidInput();
        CORE = core;
    }

    function getReference(
        uint256 pairId
    ) external view returns (int32 bestBidTick, int32 bestAskTick, bool hasBid, bool hasAsk) {
        YieldOrders.Pair memory pair = _pair(pairId);
        return _reference(pairId, pair);
    }

    /// @dev Inclusive directional bounds. Unknown pairs return an empty page.
    /// @dev Use nextTick as the next page's inclusive lower bound while hasMore is true.
    function getTicks(
        uint256 pairId,
        uint8 direction,
        int32 fromTick,
        int32 toTick,
        uint16 limit
    ) external view returns (Level[] memory ticks, int32 nextTick, bool hasMore) {
        if (direction > 1 || fromTick > toTick) revert InvalidInput();
        _validateLevelLimit(limit);
        Levels memory result = _levels(pairId, _pair(pairId), direction, fromTick, toTick, limit);
        return (result.ticks, result.nextTick, result.hasMore);
    }

    function getMarket(uint256 pairId, uint16 radius, uint16 limit) external view returns (MarketView memory) {
        _validateLevelLimit(limit);
        return _market(pairId, radius, limit);
    }

    function getMarkets(
        uint256[] calldata pairIds,
        uint16 radius,
        uint16 limit
    ) external view returns (MarketView[] memory markets) {
        _validateLevelLimit(limit);
        uint256 count = pairIds.length;
        if (count > MAX_MARKETS || count * uint256(limit) * 2 > MAX_TOTAL_LEVELS) revert InvalidInput();
        markets = new MarketView[](count);
        for (uint256 i; i < count; ++i) markets[i] = _market(pairIds[i], radius, limit);
    }

    /// @dev Offset and limit apply to each of the owner's Earn and Term lists.
    /// @dev Use offset + limit while hasMore is true. Read all pages at the same block.
    function getPortfolio(address owner, uint256 offset, uint16 limit) external view returns (Portfolio memory out) {
        if (limit == 0 || limit > MAX_POSITIONS) revert InvalidInput();
        uint256 lookahead = uint256(limit) + 1;
        YieldOrders.ProviderRef[] memory earn = CORE.getEarnPositions(owner, offset, lookahead);
        uint256[] memory terms = CORE.getUsePositions(owner, offset, lookahead);
        out.hasMore = earn.length > limit || terms.length > limit;
        out.earn = new EarnEntry[](earn.length > limit ? limit : earn.length);
        out.terms = new TermEntry[](terms.length > limit ? limit : terms.length);
        for (uint256 i; i < out.earn.length; ++i) {
            out.earn[i] = EarnEntry(earn[i], CORE.getEarnPosition(owner, earn[i].tickId, earn[i].linked));
        }
        for (uint256 i; i < out.terms.length; ++i) {
            out.terms[i] = TermEntry(terms[i], CORE.getPosition(terms[i]));
        }
    }

    function _opposite(YieldOrders.TickView memory t) private view returns (uint256) {
        (, , uint16 step, , , ) = CORE.pairs(t.pairId);
        int32 price = int32(uint32(step)) - t.priceTick;
        if (price < TickMath.MIN_TICK || price > TickMath.MAX_TICK) revert InvalidInput();
        return TickMath.tickId(t.pairId, 1 - t.direction, price);
    }

    function previewSupply(
        uint256 id,
        uint256 amount,
        bool linked
    ) external view returns (uint256 ownershipOut, bool pending) {
        if (amount == 0 || amount > MAX_ACCOUNTING_AMOUNT) revert InvalidInput();
        YieldOrders.TickView memory t = CORE.getTick(id);
        pending = CORE.pendingSettlement(id);
        if (!linked) return (amount, pending);
        uint256 opposite = _opposite(t);
        YieldOrders.TickView memory other = CORE.getTick(opposite);
        if (!YieldMath.validPrices(t.priceX128, other.priceX128)) revert InvalidInput();
        return (
            YieldMath.mint(
                amount,
                t.direction == 0 ? t.totalShares : other.totalShares,
                t.linkedPrincipalX36,
                other.linkedPrincipalX36,
                other.priceX128
            ),
            pending || CORE.pendingSettlement(opposite)
        );
    }

    function _active(YieldOrders.TickView memory t) private pure returns (uint256) {
        return t.regularPrincipalX36 + t.linkedPrincipalX36;
    }

    function previewWithdraw(
        address owner,
        uint256 id,
        uint256 amount,
        bool linked
    ) external view returns (Withdrawal memory out) {
        YieldOrders.EarnPositionView memory position = CORE.getEarnPosition(owner, id, linked);
        uint256 ownership = linked ? position.shares : position.legs[0].principalX36;
        uint256 burned =
            linked ? (amount == type(uint256).max ? ownership : amount) : YieldMath.regularBurn(amount, ownership);
        if (burned == 0 || burned > ownership) revert InvalidInput();
        WithdrawalLeg[2] memory entries;
        uint256 totalShares = linked ? CORE.getTick(position.legs[0].tickId).totalShares : 0;
        for (uint256 i; i < position.legs.length; ++i) {
            YieldOrders.EarnLeg memory leg = position.legs[i];
            YieldOrders.TickView memory t = CORE.getTick(leg.tickId);
            uint256 principal = linked ? YieldMath.proportional(t.linkedPrincipalX36, burned, totalShares) : burned;
            uint256 available = YieldMath.proportional(principal, t.availableX36, _active(t));
            uint256 duration = uint256(t.durationDays) * 86_400;
            (, , , uint256 yield) = YieldMath.withdrawYield(
                leg.outstandingYield,
                leg.vestedCredit,
                burned,
                ownership,
                YieldMath.elapsed(block.timestamp, position.timestamp, duration),
                duration
            );
            entries[i] = WithdrawalLeg(principal, principal - available, available / UNIT, yield);
            out.pendingSettlement = out.pendingSettlement || CORE.pendingSettlement(leg.tickId);
        }
        if ((entries[0].principalX36 | entries[1].principalX36) == 0) revert InvalidInput();
        uint256 direction = linked && position.legs[0].tickId != id ? 1 : 0;
        out.asset = entries[direction];
        out.quote = entries[1 - direction];
        if (linked) out.sharesBurned = burned;
    }

    function previewCollect(
        address owner,
        uint256 id,
        bool linked
    ) external view returns (uint256 assetOut, uint256 quoteOut, bool pending) {
        YieldOrders.EarnPositionView memory position = CORE.getEarnPosition(owner, id, linked);
        uint256 duration = uint256(CORE.getTick(id).durationDays) * 86_400;
        uint256 time = YieldMath.elapsed(block.timestamp, position.timestamp, duration);
        uint256[2] memory amounts;
        for (uint256 i; i < position.legs.length; ++i) {
            YieldOrders.EarnLeg memory leg = position.legs[i];
            Uint512.Value memory quote;
            if (linked) quote = position.legs[1 - i].exitClaimsX36.quote;
            amounts[i] = YieldMath.collectable(
                leg.exitClaimsX36.asset,
                leg.exitClaimsX36.yield.ratio(time, duration),
                YieldMath.eligible(leg.outstandingYield, leg.vestedCredit, time, duration),
                quote
            );
            pending = pending || CORE.pendingSettlement(leg.tickId);
        }
        if (!linked) {
            YieldOrders.EarnLeg memory leg = position.legs[0];
            return (amounts[0], YieldMath.whole(leg.activeQuoteX36.add(leg.exitClaimsX36.quote)), pending);
        }
        return position.legs[0].tickId == id ? (amounts[0], amounts[1], pending) : (amounts[1], amounts[0], pending);
    }

    function previewUse(
        uint256 id,
        uint256 assetAmount
    ) external view returns (uint256 quoteIn, uint256 fullTermYield, bool pending) {
        (quoteIn, fullTermYield) = CORE.quoteUse(id, assetAmount);
        pending = CORE.pendingSettlement(id);
    }

    function previewSwap(
        uint256 id,
        uint256 amount
    ) external view returns (YieldOrders.SwapResult memory q, bool pending) {
        YieldOrders.TickView memory t = CORE.getTick(id);
        if (amount == 0 || amount > t.availableSupply) revert InvalidInput();
        q.quoteIn = Math.mulDiv(amount, t.priceX128, Q128, Math.Rounding.Ceil);
        if (q.quoteIn == 0 || q.quoteIn > MAX_ACCOUNTING_AMOUNT) revert InvalidInput();
        q.takerFee = YieldMath.fee(amount, TRADE_FEE_DIVISOR);
        q.assetOut = amount - q.takerFee;
        q.conversion = YieldMath.quoteConversion(amount * UNIT, 0, q.quoteIn * UNIT, t.linkedPrincipalX36, _active(t));
        pending = CORE.pendingSettlement(id);
    }

    function _pair(uint256 pairId) private view returns (YieldOrders.Pair memory pair) {
        (pair.token0, pair.token1, pair.stepTicks, pair.durationDays, pair.exists, pair.bitmap) = CORE.pairs(pairId);
    }

    function _validateLevelLimit(uint16 limit) private pure {
        if (limit == 0 || limit > MAX_LEVELS) revert InvalidInput();
    }

    function _best(uint256 pairId, YieldOrders.Pair memory pair, uint8 direction) private view returns (int32, bool) {
        uint256 words = TickMath.directionWords(pair.bitmap, direction);
        if (words == 0) return (0, false);
        int16 word = TickMath.MIN_WORD + int16(uint16(TickMath.lowestBit(words)));
        uint8 bit = TickMath.lowestBit(CORE.tickBitmap(pairId, direction, word));
        return (TickMath.reconstruct(word, bit, int32(uint32(pair.stepTicks))), true);
    }

    function _reference(
        uint256 pairId,
        YieldOrders.Pair memory pair
    ) private view returns (int32 bestBidTick, int32 bestAskTick, bool hasBid, bool hasAsk) {
        (bestAskTick, hasAsk) = _best(pairId, pair, 0);
        (bestBidTick, hasBid) = _best(pairId, pair, 1);
        bestBidTick = -bestBidTick;
    }

    function _market(uint256 pairId, uint16 radius, uint16 limit) private view returns (MarketView memory out) {
        out.pairId = pairId;
        YieldOrders.Pair memory pair = _pair(pairId);
        out.pair = pair;
        (out.bestBidTick, out.bestAskTick, out.hasBid, out.hasAsk) = _reference(pairId, pair);
        if (out.hasBid) {
            out.bestBidAvailable = CORE.getTick(TickMath.tickId(pairId, 1, -out.bestBidTick)).availableSupply;
        }
        if (out.hasAsk) {
            out.bestAskAvailable = CORE.getTick(TickMath.tickId(pairId, 0, out.bestAskTick)).availableSupply;
        }
        out.crossed = out.hasBid && out.hasAsk && out.bestBidTick > out.bestAskTick;
        out.hasReference = out.hasBid && out.hasAsk && !out.crossed;
        if (!out.hasReference) return out;

        out.referenceTickX2 = out.bestBidTick + out.bestAskTick;
        int32 widthX2 = int32(uint32(radius) * uint32(pair.stepTicks) * 2);
        // Supported aligned prices make midpoint and radius boundaries integral raw ticks.
        int32 low = (out.referenceTickX2 - widthX2) / 2;
        int32 high = (out.referenceTickX2 + widthX2) / 2;
        out.asks = _levels(pairId, pair, 0, low, high, limit);
        out.bids = _levels(pairId, pair, 1, -high, -low, limit);
    }

    function _levels(
        uint256 pairId,
        YieldOrders.Pair memory pair,
        uint8 direction,
        int32 fromTick,
        int32 toTick,
        uint16 limit
    ) private view returns (Levels memory out) {
        uint256 words = TickMath.directionWords(pair.bitmap, direction);
        if (words == 0) return out;

        int32 step = int32(uint32(pair.stepTicks));
        // Normalize to inclusive grid bounds, then clamp before narrowing the word index.
        int32 from = fromTick / step + (fromTick % step > 0 ? int32(1) : int32(0));
        int32 to = toTick / step - (toTick % step < 0 ? int32(1) : int32(0));
        int32 min = int32(TickMath.MIN_WORD) * 256;
        int32 max = min + int32(uint32(TickMath.WORDS_PER_DIRECTION)) * 256 - 1;
        if (from < min) from = min;
        if (to > max) to = max;
        if (from > to) return out;

        (int16 first, uint8 lowBit) = TickMath.position(from);
        (int16 last, uint8 highBit) = TickMath.position(to);
        words &= type(uint256).max << uint16(first - TickMath.MIN_WORD);
        words &= (uint256(1) << (uint16(last - TickMath.MIN_WORD) + 1)) - 1;
        Level[] memory ticks = new Level[](limit);
        uint256 count;
        while (words != 0 && !out.hasMore) {
            uint8 index = TickMath.lowestBit(words);
            words &= words - 1;
            int16 word = TickMath.MIN_WORD + int16(uint16(index));
            uint256 leaf = CORE.tickBitmap(pairId, direction, word);
            if (word == first) leaf &= type(uint256).max << lowBit;
            if (word == last) leaf &= type(uint256).max >> (255 - highBit);

            while (leaf != 0) {
                int32 price = TickMath.reconstruct(word, TickMath.lowestBit(leaf), step);
                leaf &= leaf - 1;
                if (count == limit) {
                    out.nextTick = price;
                    out.hasMore = true;
                    break;
                }
                YieldOrders.TickView memory tick = CORE.getTick(TickMath.tickId(pairId, direction, price));
                ticks[count++] = Level(
                    price,
                    tick.availableSupply,
                    tick.workingSupply,
                    tick.availableX36,
                    tick.linkedPrincipalX36,
                    tick.regularPrincipalX36,
                    tick.exitWorkingX36
                );
            }
        }
        // Every returned element has already been initialized.
        assembly ("memory-safe") {
            mstore(ticks, count)
        }
        out.ticks = ticks;
    }
}
