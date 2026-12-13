// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {YieldOrders} from "../YieldOrders.sol";
import {TickBitmapMath} from "../libraries/TickBitmapMath.sol";

/// @notice Bounded, read-only discovery for a specific Yield Orders Core.
contract YieldOrdersLens {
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
        uint256 exitWorking;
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
        uint256 tickId;
        YieldOrders.EarnPositionView position;
    }

    struct TermEntry {
        uint256 positionId;
        YieldOrders.Position position;
    }

    struct Portfolio {
        EarnEntry[] earn;
        TermEntry[] terms;
        bool hasMore;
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
        uint256[] memory earn = CORE.getEarnPositions(owner, offset, lookahead);
        uint256[] memory terms = CORE.getUsePositions(owner, offset, lookahead);
        out.hasMore = earn.length > limit || terms.length > limit;
        out.earn = new EarnEntry[](earn.length > limit ? limit : earn.length);
        out.terms = new TermEntry[](terms.length > limit ? limit : terms.length);
        for (uint256 i; i < out.earn.length; ++i) {
            out.earn[i] = EarnEntry(earn[i], CORE.getEarnPosition(owner, earn[i]));
        }
        for (uint256 i; i < out.terms.length; ++i) {
            out.terms[i] = TermEntry(terms[i], CORE.getPosition(terms[i]));
        }
    }

    function _pair(uint256 pairId) private view returns (YieldOrders.Pair memory pair) {
        (pair.token0, pair.token1, pair.stepTicks, pair.durationDays, pair.exists, pair.bitmap) = CORE.pairs(pairId);
    }

    function _validateLevelLimit(uint16 limit) private pure {
        if (limit == 0 || limit > MAX_LEVELS) revert InvalidInput();
    }

    function _best(uint256 pairId, YieldOrders.Pair memory pair, uint8 direction) private view returns (int32, bool) {
        uint256 words = TickBitmapMath.directionWords(pair.bitmap, direction);
        if (words == 0) return (0, false);
        int16 word = TickBitmapMath.MIN_WORD + int16(uint16(TickBitmapMath.lowestBit(words)));
        uint8 bit = TickBitmapMath.lowestBit(CORE.tickBitmap(pairId, direction, word));
        return (TickBitmapMath.reconstruct(word, bit, int32(uint32(pair.stepTicks))), true);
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
            out.bestBidAvailable = CORE.getTick(TickBitmapMath.tickId(pairId, 1, -out.bestBidTick)).availableSupply;
        }
        if (out.hasAsk) {
            out.bestAskAvailable = CORE.getTick(TickBitmapMath.tickId(pairId, 0, out.bestAskTick)).availableSupply;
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
        uint256 words = TickBitmapMath.directionWords(pair.bitmap, direction);
        if (words == 0) return out;

        int32 step = int32(uint32(pair.stepTicks));
        // Normalize to inclusive grid bounds, then clamp before narrowing the word index.
        int32 from = fromTick / step + (fromTick % step > 0 ? int32(1) : int32(0));
        int32 to = toTick / step - (toTick % step < 0 ? int32(1) : int32(0));
        int32 min = int32(TickBitmapMath.MIN_WORD) * 256;
        int32 max = min + int32(uint32(TickBitmapMath.WORDS_PER_DIRECTION)) * 256 - 1;
        if (from < min) from = min;
        if (to > max) to = max;
        if (from > to) return out;

        (int16 first, uint8 lowBit) = TickBitmapMath.position(from);
        (int16 last, uint8 highBit) = TickBitmapMath.position(to);
        words &= type(uint256).max << uint16(first - TickBitmapMath.MIN_WORD);
        words &= (uint256(1) << (uint16(last - TickBitmapMath.MIN_WORD) + 1)) - 1;
        Level[] memory ticks = new Level[](limit);
        uint256 count;
        while (words != 0 && !out.hasMore) {
            uint8 index = TickBitmapMath.lowestBit(words);
            words &= words - 1;
            int16 word = TickBitmapMath.MIN_WORD + int16(uint16(index));
            uint256 leaf = CORE.tickBitmap(pairId, direction, word);
            if (word == first) leaf &= type(uint256).max << lowBit;
            if (word == last) leaf &= type(uint256).max >> (255 - highBit);

            while (leaf != 0) {
                int32 price = TickBitmapMath.reconstruct(word, TickBitmapMath.lowestBit(leaf), step);
                leaf &= leaf - 1;
                if (count == limit) {
                    out.nextTick = price;
                    out.hasMore = true;
                    break;
                }
                YieldOrders.TickView memory tick = CORE.getTick(TickBitmapMath.tickId(pairId, direction, price));
                ticks[count++] = Level(price, tick.availableSupply, tick.workingSupply, tick.exitWorking);
            }
        }
        // Every returned element has already been initialized.
        assembly ("memory-safe") {
            mstore(ticks, count)
        }
        out.ticks = ticks;
    }
}
