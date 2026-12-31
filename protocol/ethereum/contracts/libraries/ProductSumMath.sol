// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import "../Constants.sol";
import {InvalidState} from "../interfaces/YieldTypes.sol";
import {Uint512} from "./Uint512.sol";

/// @dev Scalar Limit Product-Sum arithmetic. Storage and checkpoints live in ProductSum.
library ProductSumMath {
    using Uint512 for Uint512.Value;

    function fundingDelta(
        uint256 gain,
        uint256 product,
        uint256 principal
    ) internal pure returns (Uint512.Value memory delta) {
        (delta, ) = Uint512.divWord(Uint512.mul(gain, product), principal);
    }

    function depletedProduct(
        uint256 oldProduct,
        uint256 beforePrincipal,
        uint256 afterPrincipal
    ) internal pure returns (uint256 newProduct, uint256 scaleJump) {
        if (afterPrincipal == 0 || afterPrincipal >= beforePrincipal || beforePrincipal > MAX_ACCOUNTING_AMOUNT * UNIT)
            revert InvalidState();

        Uint512.Value memory numerator = Uint512.mul(oldProduct, afterPrincipal);
        for (uint256 i; i <= MAX_SCALE_JUMP; ++i) {
            newProduct = numerator.narrowDiv(beforePrincipal);
            if (newProduct >= P_MIN) return (newProduct, i);
            // The previous quotient was below P_MIN, so this multiply stays below 1e132.
            if (i < MAX_SCALE_JUMP) numerator = numerator.mulSmall(SCALE_FACTOR);
        }
        revert InvalidState();
    }

    /// @dev Both products are in [P_MIN, P_PRECISION]. Distance nine already rounds to zero.
    function principalX36(
        uint256 initialPrincipalX36,
        uint256 snapshotProduct,
        uint256 currentProduct,
        uint256 distance
    ) internal pure returns (uint256) {
        if (distance > MAX_PRINCIPAL_DISTANCE) return 0;
        return Math.mulDiv(initialPrincipalX36, currentProduct, snapshotProduct) / SCALE_FACTOR ** distance;
    }

    /// @dev Horner evaluation from the farthest scale. Flooring each division
    /// by the integer scale factor is exact for the final integer quotient.
    /// Two-limb Sums times one-limb principal use three transient limbs.
    function accruedGainX36(
        uint256 principal,
        uint256 product,
        uint256 span,
        Uint512.Value[19] memory deltas
    ) internal pure returns (Uint512.Value memory gain) {
        uint256 high;
        Uint512.Value memory low;
        for (uint256 i = span + 1; i != 0;) {
            --i;
            uint256 carry;
            (low.hi, carry) = Uint512.divPair(high % SCALE_FACTOR, low.hi, SCALE_FACTOR);
            (low.lo, ) = Uint512.divPair(carry, low.lo, SCALE_FACTOR);
            high /= SCALE_FACTOR;
            Uint512.Value memory lower = Uint512.mul(deltas[i].lo, principal);
            Uint512.Value memory upper = Uint512.mul(deltas[i].hi, principal);
            unchecked {
                uint256 oldLow = low.lo;
                low.lo += lower.lo;
                uint256 oldMiddle = low.hi;
                low.hi += lower.hi + (low.lo < oldLow ? 1 : 0);
                if (low.hi < oldMiddle || (low.hi == oldMiddle && low.lo < oldLow)) ++high;
                oldMiddle = low.hi;
                low.hi += upper.lo;
                if (low.hi < oldMiddle) ++high;
            }
            high += upper.hi;
        }
        uint256 remainder;
        (gain.hi, remainder) = Uint512.divPair(high, low.hi, product);
        (gain.lo, ) = Uint512.divPair(remainder, low.lo, product);
    }
}
