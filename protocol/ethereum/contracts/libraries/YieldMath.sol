// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Uint512} from "./Uint512.sol";
import "../Constants.sol";
import {
    PriceLimits,
    RentLimits,
    SwapLimits,
    InvalidInput,
    Leg,
    Payment,
    LimitExceeded
} from "../interfaces/YieldTypes.sol";

library YieldMath {
    using Uint512 for Uint512.Value;

    uint256 private constant Q240 = 1 << 240;
    uint256 private constant Q128 = 1 << 128;

    struct Price {
        uint256 mantissa;
        uint256 shift;
    }

    /// @dev Directed upper bound on 1.0001^tick. Keep a normalized mantissa even at grid extremes.
    function priceAt(int24 tick) internal pure returns (Price memory) {
        if (tick == 0) return Price(Q240, 240);
        uint24 magnitude = uint24(tick > 0 ? tick : -tick);
        if (magnitude > uint24(MAX_BOUNDARY)) revert InvalidInput();
        uint256 mantissa = Q240;
        uint256 exponent;
        for (uint256 i; magnitude != 0; ++i) {
            if (magnitude & 1 != 0) {
                (uint256 factor, uint256 power) = constantAt(i);
                bool up = tick > 0;
                if (up) ++factor;
                uint256 product = Math.mulDiv(mantissa, factor, Q240, up ? Math.Rounding.Ceil : Math.Rounding.Floor);
                if (product >= 2 * Q240) {
                    product = (product + (up ? 1 : 0)) >> 1;
                    ++exponent;
                }
                mantissa = product;
                exponent += power;
            }
            magnitude >>= 1;
        }
        if (tick > 0) return Price(mantissa, 240 - exponent);
        return Price(Math.mulDiv(Q240, Q240, mantissa, Math.Rounding.Ceil), 240 + exponent);
    }

    /// @dev floor(1.0001^(2^i) * 2^(240-power)), with power=floor(log2(1.0001^(2^i))).
    function constantAt(uint256 i) private pure returns (uint256, uint256) {
        if (i == 0) return (0x100068db8bac710cb295e9e1b089a027525460aa64c2f837b4a2339c0ebed, 0);
        if (i == 1) return (0x1000d1b9c68abe5f76b30fb7581b74fb7f92b249bebae6456eca0d29df218, 0);
        if (i == 2) return (0x1001a37e4a234cb0830516e519450a145dce73c701194a3fca137d599f6c2, 0);
        if (i == 3) return (0x100347278ab0e92ada25ab46019279f8f94efd7a9ed563d6f69a7c58a6a86, 0);
        if (i == 4) return (0x10068efb00a525480a5d7fdc2ccf5998f42dfaa841d5bac2111f861affdc7, 0);
        if (i == 5) return (0x100d20a63b4173839df9daaa568442ce57b568899624fb4cc1371deedfa62, 0);
        if (i == 6) return (0x101a4c11c742dd7729738df5e966396f02df3195afcd557a90be9444cc7ac, 0);
        if (i == 7) return (0x1034c35c31f64cfa6dc0d6de43d0881d37e1336fdc9a08e99014c596eca24, 0);
        if (i == 8) return (0x106a34b78c8aaffbf81bed5a32b0fce747ec5897262b5f7f19e803bcc5758, 0);
        if (i == 9) return (0x10d72a6a46ccd8bce9ae771b16294a7eab7bd32c9fb01feff785712e33694, 0);
        if (i == 10) return (0x11b9a258e63928596dc757faa33154df6ac5cfc95576ea35f3f05bed5931d, 0);
        if (i == 11) return (0x13a2e2bda04f8379f3cd17be5c343d45271e01e485ad7002a96d8edb7b653, 0);
        if (i == 12) return (0x181954be69e0da8fe77f2ab42e87cf511befff65c8027fa119854dc4ba47f, 0);
        if (i == 13) return (0x1226132ae8c2d01484012943b84830fba2cca009062e9b714adfc5d9cff70, 1);
        if (i == 14) return (0x149605bbae7e4d6c71859de7a01f8992c825ec8310113a8df6d6ba56bc102, 2);
        if (i == 15) return (0x1a7c8d00b551684ff4d31ae06501b81fa797c9c7e1b42b9308abd0ab9a203, 4);
        if (i == 16) return (0x15ec49e8596fbe4bc422c863366f1e8c65034fcae59ce1162b2362d934bc1, 9);
        if (i == 17) return (0x1e09e38786791233e2e574854b733d04a3ca7601645673a85de0b1c2fa015, 18);
        if (i == 18) return (0x1c328dac6a2ba80a0b7f56f18c9d10dbc2f4f981fbfc20b60429e38a129f4, 37);
        if (i == 19) return (0x18d8c7cae7d3371621eb2c35c995963f324e6a653702dc42c716b05cac8ca, 75);
        revert InvalidInput();
    }

    function convertUp(Price memory p, uint256 amount) internal pure returns (Uint512.Value memory) {
        Uint512.Value memory product = Uint512.mul(amount, p.mantissa);
        uint256 shift = p.shift;
        if (shift >= 256) {
            uint256 extra = shift - 256;
            uint256 rounded = product.hi >> extra;
            if (product.lo != 0 || (extra != 0 && (product.hi << (256 - extra)) != 0)) ++rounded;
            return Uint512.from(rounded);
        }
        Uint512.Value memory result = Uint512.Value(
            product.hi >> shift,
            (product.hi << (256 - shift)) | (product.lo >> shift)
        );
        if ((product.lo << (256 - shift)) != 0) result = result.add(Uint512.from(1));
        return result;
    }

    function affordable(Price memory p, uint256 quote) internal pure returns (uint256) {
        uint256 shift = p.shift;
        Uint512.Value memory numerator =
            shift >= 256
                ? Uint512.Value(quote << (shift - 256), 0)
                : Uint512.Value(quote >> (256 - shift), quote << shift);
        return numerator.narrowDiv(p.mantissa);
    }

    function quoteAt(int24 tick, uint8 dir, uint256 gross) internal pure returns (uint256) {
        return convertUp(priceAt(dir == 0 ? tick : -tick), gross).narrow();
    }

    function swapAmounts(
        int24 tick,
        uint8 dir,
        uint256 depth,
        uint256 budget,
        uint256 netRemaining
    ) internal pure returns (uint256 gross, uint256 net, uint256 quote) {
        Price memory price = priceAt(dir == 0 ? tick : -tick);
        gross = Math.min(depth, affordable(price, budget));
        if (netRemaining != 0) gross = Math.min(gross, grossForNet(netRemaining));
        if (gross == 0) return (0, 0, 0);
        return (gross, swapNet(gross), convertUp(price, gross).narrow());
    }

    struct LegPayment {
        uint128 asset;
        uint128 quote;
        uint128 yieldNet;
        uint128 exposure;
        uint128 charged;
    }

    function repaymentPlan(
        Leg[] memory legs,
        uint256 amount,
        uint256 maxYield,
        uint256 elapsed
    ) internal pure returns (Payment memory total, LegPayment[MAX_RENT_LEGS] memory payments) {
        uint256 remaining = amount;
        uint256 secondsUsed = billableSeconds(elapsed);
        for (uint256 i; i < legs.length && remaining != 0; ++i) {
            Leg memory leg = legs[i];
            uint256 asset = Math.min(leg.asset, remaining);
            if (asset == 0) continue;
            uint256 quote = Math.mulDiv(leg.quote, asset, leg.asset);
            uint256 exposure = uint256(leg.exposure) + asset * secondsUsed;
            uint256 charged = accruedYield(leg.fullYield, exposure, leg.initialAsset);
            uint256 grossYield = charged - leg.charged;
            payments[i] = LegPayment(
                uint128(asset),
                uint128(quote),
                uint128(grossYield),
                uint128(exposure),
                uint128(charged)
            );
            total.quote += quote;
            total.yieldAmount += grossYield;
            remaining -= asset;
        }
        if (remaining != 0 || total.yieldAmount > maxYield) revert LimitExceeded();
        total.asset = amount;
        uint256 actionFee = fee(total.yieldAmount, YIELD_FEE_BPS);
        if (actionFee == 0) return (total, payments);
        uint256 yieldPrefix;
        uint256 feePrefix;
        for (uint256 i; i < legs.length; ++i) {
            yieldPrefix += payments[i].yieldNet;
            uint256 cumulativeFee = Math.mulDiv(actionFee, yieldPrefix, total.yieldAmount);
            payments[i].yieldNet -= uint128(cumulativeFee - feePrefix);
            feePrefix = cumulativeFee;
        }
    }

    function fee(uint256 raw, uint256 rate) internal pure returns (uint256) {
        return raw / (BPS / rate);
    }

    function conversionNet(uint256 amountX36, uint256 rate) internal pure returns (uint256) {
        return amountX36 - fee(amountX36 / UNIT, rate) * UNIT;
    }

    function swapNet(uint256 gross) internal pure returns (uint256) {
        return gross - fee(gross, SWAP_FEE_BPS);
    }

    function grossForNet(uint256 net) internal pure returns (uint256) {
        return net + (net - 1) / (BPS / SWAP_FEE_BPS - 1);
    }

    // At the next aligned effective boundary, one raw Asset exceeds the Quote cap.
    int24 private constant MAX_EXECUTABLE_TICK = 690800;

    function executable(int24 tick, uint8 dir) internal pure returns (bool) {
        return (dir == 0 ? tick : -tick) <= MAX_EXECUTABLE_TICK;
    }

    function validBoundary(int24 tick) internal pure returns (bool) {
        return tick >= MIN_BOUNDARY && tick <= MAX_BOUNDARY && tick % PRICE_GRID == 0;
    }

    function distance(int24 refTick, int24 tick, uint8 dir) internal pure returns (int256) {
        return dir == 0 ? int256(tick) - refTick : int256(refTick) - tick;
    }

    function capacity(
        uint256 available,
        uint256 activeWorking,
        int24 tick,
        int24 refTick,
        uint8 dir
    ) internal pure returns (uint256) {
        int256 delta = distance(refTick, tick, dir);
        if (delta <= 0 || !executable(tick, dir)) return 0;
        uint256 fraction = Math.min(uint256(delta), DISTANCE_SCALE);
        uint256 limit = Math.mulDiv(available + activeWorking, fraction, DISTANCE_SCALE);
        return limit > activeWorking ? (limit - activeWorking) / UNIT : 0;
    }

    function utilization(uint256 working, uint256 total) internal pure returns (uint256) {
        return total == 0 ? 0 : Math.mulDiv(working, Q128, total);
    }

    function billableSeconds(uint256 elapsed) internal pure returns (uint256) {
        return Math.max(1, elapsed);
    }

    function accruedYield(uint256 full, uint256 exposure, uint256 initial) internal pure returns (uint256) {
        return Math.mulDiv(full, exposure, initial * TERM, Math.Rounding.Ceil);
    }

    function validateRent(uint8 dir, uint256 amount, RentLimits calldata limits) internal pure {
        validate(dir, amount, limits.maxQuote, limits.price);
        if (!validBoundary(limits.target)) revert InvalidInput();
    }

    function validateSwap(uint8 dir, uint256 amount, SwapLimits calldata limits) internal pure {
        validate(dir, amount, limits.maxQuote, limits.price);
        if (limits.exactOutput && limits.partialFill) revert InvalidInput();
    }

    function validate(uint8 dir, uint256 amount, uint256 maxQuote, PriceLimits calldata price) private pure {
        if (
            dir > 1 ||
            amount == 0 ||
            amount > MAX_ACCOUNTING_AMOUNT ||
            maxQuote > MAX_ACCOUNTING_AMOUNT ||
            !validBoundary(price.minTick) ||
            !validBoundary(price.maxTick) ||
            price.minTick > price.maxTick
        ) {
            revert InvalidInput();
        }
    }

    function rentStart(uint8 dir, RentLimits calldata bounds) internal pure returns (int24) {
        return
            dir == 0
                ? (bounds.target < bounds.price.maxTick ? bounds.target : bounds.price.maxTick)
                : (bounds.target > bounds.price.minTick ? bounds.target : bounds.price.minTick);
    }

    function fullYield(
        uint256 working,
        uint256 total,
        uint256 asset,
        uint256 tickDistance
    ) internal pure returns (uint256) {
        if (
            asset == 0 ||
            asset > MAX_ACCOUNTING_AMOUNT ||
            total > MAX_ACCOUNTING_AMOUNT * UNIT ||
            tickDistance > uint256(uint24(MAX_BOUNDARY - MIN_BOUNDARY))
        ) revert InvalidInput();
        uint256 afterWorking = working + asset * UNIT;
        if (afterWorking > total) revert InvalidInput();
        uint256 u0 = Math.mulDiv(working, Q128, total);
        uint256 u1 = Math.mulDiv(afterWorking, Q128, total);
        // Rounding each endpoint down loses less than one Q128 ulp. Each square loses
        // less than three, and each cubic product loses less than five, since u <= 1.
        uint256 squares = Math.mulDiv(u0, u0, Q128) + Math.mulDiv(u1, u1, Q128);
        uint256 cubes = Math.mulDiv(u0, squares, Q128) + Math.mulDiv(u1, squares, Q128);
        uint256 denominatorFactor = 4 * (DISTANCE_SCALE + tickDistance);
        uint256 premium = (MAX_YIELD_BPS - MIN_YIELD_BPS) * DISTANCE_SCALE;
        uint256 timeAsset = (TERM / TIME_GRID) * asset;
        uint256 base = denominatorFactor * Q128;
        uint256 lowerRate = MIN_YIELD_BPS * base + premium * cubes;
        uint256 lower = Math.mulDiv(timeAsset, lowerRate, BPS * base, Math.Rounding.Ceil);
        // Twenty ulps cover the four cubic terms. At the raw admission cap this rate
        // interval is narrower than one raw Yield unit, so only one threshold can differ.
        if (Math.mulDiv(timeAsset, lowerRate + 20 * premium, BPS * base, Math.Rounding.Ceil) == lower) return lower;
        return
            atMost(
                working,
                afterWorking,
                total,
                timeAsset * premium,
                (BPS * lower - timeAsset * MIN_YIELD_BPS) * denominatorFactor
            )
                ? lower
                : lower + 1;
    }

    function atMost(uint256 w, uint256 v, uint256 t, uint256 premium, uint256 threshold) private pure returns (bool) {
        // Compare premium * (W+V)*(W²+V²) with threshold * T³ without a wide division.
        // T fits 220 bits and the coefficients fit 137 bits. Both sides fit 800 bits.
        Uint512.Value memory squares = Uint512.mul(w, w).add(Uint512.mul(v, v));
        uint256[4] memory left = [squares.lo, squares.hi, uint256(0), uint256(0)];
        Uint512.Value memory totalSquared = Uint512.mul(t, t);
        uint256[4] memory right = [totalSquared.lo, totalSquared.hi, uint256(0), uint256(0)];
        scale(left, w + v);
        scale(left, premium);
        scale(right, t);
        scale(right, threshold);
        for (uint256 i = 4; i != 0; --i) {
            if (left[i - 1] != right[i - 1]) return left[i - 1] < right[i - 1];
        }
        return true;
    }

    function scale(uint256[4] memory limbs, uint256 factor) private pure {
        uint256 carry;
        for (uint256 i; i < 4; ++i) {
            Uint512.Value memory product = Uint512.mul(limbs[i], factor).add(Uint512.from(carry));
            limbs[i] = product.lo;
            carry = product.hi;
        }
        if (carry != 0) revert Uint512.Arithmetic512();
    }
}
