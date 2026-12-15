// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {UNIT, Q128, BPS, MAX_ACCOUNTING_AMOUNT, TRADE_FEE_DIVISOR, LINKED_FEE_DIVISOR} from "./Constants.sol";
import {Uint512} from "./Uint512.sol";

/// @notice Pure, internal Yield calculations shared by economic execution.
library YieldMath {
    using Uint512 for Uint512.Value;
    uint256 internal constant MIN_DAILY_BPS = 1;
    uint256 internal constant MAX_DAILY_BPS = 100;

    function utilization(uint256 working, uint256 principal) internal pure returns (uint256) {
        return Math.mulDiv(working, Q128, principal);
    }

    function _pow4(uint256 x) private pure returns (uint256) {
        if (x == Q128) return Q128;
        uint256 squared = (x * x) / Q128;
        return (squared * squared) / Q128;
    }

    function fullTermYield(
        uint256 available,
        uint256 working,
        uint64 durationDays,
        uint256 amount
    ) internal pure returns (uint256) {
        uint256 principal = available + working;
        uint256 beforeX128 = utilization(working, principal);
        uint256 afterX128 = utilization(working + amount * UNIT, principal);
        uint256 curve =
            4 * MIN_DAILY_BPS * (afterX128 - beforeX128) +
                (MAX_DAILY_BPS - MIN_DAILY_BPS) * (_pow4(afterX128) - _pow4(beforeX128));
        Uint512.Value memory numerator = Uint512.mul(principal, uint256(durationDays) * curve);
        (Uint512.Value memory scaled, uint256 curveDust) = numerator.divWord(4 * BPS * Q128);
        (Uint512.Value memory raw, uint256 rawDust) = scaled.divWord(UNIT);
        return raw.narrow() + ((curveDust | rawDust) == 0 ? 0 : 1);
    }

    function accruedRepayYield(
        uint256 fullTermYieldAsset,
        uint256 assetAmount,
        uint256 originalAssetAmount,
        uint256 elapsedSeconds,
        uint256 termSeconds
    ) internal pure returns (uint256) {
        // Principal is bounded by 1e30 and term seconds by the signed 64-bit time domain.
        return Math.mulDiv(
            fullTermYieldAsset,
            assetAmount * Math.max(1, elapsedSeconds),
            originalAssetAmount * termSeconds,
            Math.Rounding.Ceil
        );
    }

    uint256 private constant SHARE_UNIT = 1e18;
    uint256 private constant MAX_TOTAL_SHARES = 1e48;

    error InvalidInput();

    struct Allocation {
        uint256 regular;
        uint256 linked;
        uint256 exit;
    }

    struct Conversion {
        Allocation fillX36;
        Allocation proceedsX36;
        Allocation fees;
    }

    function _valuationRate(uint256 price) internal pure returns (uint256 numerator, uint256 denominator) {
        if (price <= Q128 / MAX_ACCOUNTING_AMOUNT) return (1, MAX_ACCOUNTING_AMOUNT);
        return (price, Q128);
    }

    function validPrices(uint256 price0, uint256 price1) internal pure returns (bool) {
        (uint256 n0, uint256 d0) = _valuationRate(price0);
        (uint256 n1, uint256 d1) = _valuationRate(price1);
        return Uint512.mul(n0, n1).gte(Uint512.mul(d0, d1));
    }

    function mint(
        uint256 deposit,
        uint256 supply,
        uint256 source,
        uint256 opposite,
        uint256 oppositePrice
    ) internal pure returns (uint256 shares) {
        if (deposit == 0 || deposit > MAX_ACCOUNTING_AMOUNT) revert InvalidInput();
        if (supply == 0) {
            if ((source | opposite) != 0) revert InvalidInput();
            return deposit * SHARE_UNIT;
        }
        (uint256 n, uint256 d) = _valuationRate(oppositePrice);
        Uint512.Value memory value = Uint512.mul(source, d).add(Uint512.mul(opposite, n));
        Uint512.Value memory numerator = Uint512.mul(deposit * UNIT, supply).mulSmall(d);
        if (value.isZero() || (value.hi == 0 && numerator.hi >= value.lo)) revert InvalidInput();
        shares = numerator.div(value);
        if (shares == 0 || shares > MAX_TOTAL_SHARES - supply) revert InvalidInput();
    }

    function proportional(uint256 amount, uint256 part, uint256 total) internal pure returns (uint256) {
        return part == 0 || amount == 0 ? 0 : Math.mulDiv(amount, part, total);
    }

    function regularBurn(uint256 requested, uint256 principal) internal pure returns (uint256) {
        if (requested >= Math.ceilDiv(principal, UNIT)) return principal;
        return requested * UNIT;
    }

    function elapsed(uint256 currentTime, uint256 timestamp, uint256 duration) internal pure returns (uint256) {
        return Math.min(currentTime - timestamp, duration);
    }

    function withdrawYield(
        Uint512.Value memory owed,
        uint128 credit,
        uint256 burned,
        uint256 ownership,
        uint256 time,
        uint256 duration
    )
        internal
        pure
        returns (Uint512.Value memory remaining, uint128 creditLeft, Uint512.Value memory unvested, uint256 paid)
    {
        Uint512.Value memory attributable = owed.ratio(burned, ownership);
        Uint512.Value memory vested = attributable.ratio(time, duration);
        remaining = owed.sub(attributable);
        unvested = attributable.sub(vested);
        (Uint512.Value memory wholePaid, uint256 dust) = vested.add(Uint512.from(credit)).divWord(UNIT);
        paid = wholePaid.narrow();
        // The post-payment remainder is strictly less than UNIT.
        creditLeft = uint128(dust);
    }

    function eligible(
        Uint512.Value memory owed,
        uint128 credit,
        uint256 time,
        uint256 duration
    ) internal pure returns (Uint512.Value memory result) {
        result = owed.ratio(time, duration).add(Uint512.from(credit));
    }

    function collectable(
        Uint512.Value memory asset,
        Uint512.Value memory exitYield,
        Uint512.Value memory active,
        Uint512.Value memory quote
    ) internal pure returns (uint256) {
        return whole(asset.add(exitYield).add(active).add(quote));
    }

    function take(
        Uint512.Value memory available,
        Uint512.Value memory left
    ) internal pure returns (Uint512.Value memory) {
        return available.gte(left) ? left : available;
    }

    function whole(Uint512.Value memory amount) internal pure returns (uint256) {
        return amount.narrowDiv(UNIT);
    }

    function fee(uint256 raw, uint256 divisor) internal pure returns (uint256) {
        return raw / divisor;
    }

    function quoteConversion(
        uint256 fill,
        uint256 exit,
        uint256 gross,
        uint256 linked,
        uint256 active
    ) internal pure returns (Conversion memory q) {
        uint256 activeFill = fill - exit;
        uint256 linkedFill = proportional(activeFill, linked, active);
        q.fillX36 = Allocation(activeFill - linkedFill, linkedFill, exit);
        uint256 exitGross = Math.mulDiv(gross, exit, fill);
        uint256 linkedGross = Math.mulDiv(gross, linkedFill, fill, Math.Rounding.Ceil);
        uint256 regularGross = gross - exitGross - linkedGross;
        q.fees = Allocation(
            fee(regularGross / UNIT, TRADE_FEE_DIVISOR),
            fee(linkedGross / UNIT, LINKED_FEE_DIVISOR),
            fee(exitGross / UNIT, TRADE_FEE_DIVISOR)
        );
        q.proceedsX36 = Allocation(
            regularGross - q.fees.regular * UNIT,
            linkedGross - q.fees.linked * UNIT,
            exitGross - q.fees.exit * UNIT
        );
    }

    function yieldAllocation(
        uint256 yield,
        uint256 fill,
        uint256 exit,
        uint256 linked,
        uint256 active
    ) internal pure returns (Allocation memory q) {
        q.exit = Math.mulDiv(yield, exit, fill);
        uint256 rest = yield - q.exit;
        q.linked = proportional(rest, linked, active);
        q.regular = rest - q.linked;
    }
}
