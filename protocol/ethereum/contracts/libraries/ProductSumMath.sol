// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {UNIT} from "./Constants.sol";
import {Uint512} from "./Uint512.sol";

error Invariant();

/// @notice Pure fixed-point arithmetic for the Active and Exit Product-Sum domains.
/// @dev The protocol owns storage, historical sums, and provider checkpoints.
library ProductSumMath {
    uint256 internal constant P_PRECISION = 1e66;
    uint256 internal constant SCALE_FACTOR = 1e9;
    uint256 internal constant P_MIN = 1e57;
    uint256 internal constant MAX_SCALE_SPAN = 18;
    uint256 internal constant MAX_SCALE_JUMP = 8;
    uint256 private constant MAX_PRINCIPAL_SCALE_DISTANCE = 8;

    function fundingDelta(
        uint256 gain,
        uint256 product,
        uint256 principal
    ) internal pure returns (Uint512.Value memory delta) {
        (delta, ) = Uint512.divWord(Uint512.mul(gain, product), principal);
    }

    /// @dev Retains the existing Product-Sum scale-jump rule and one-floor product update.
    function depletedProduct(
        uint256 oldProduct,
        uint256 beforePrincipal,
        uint256 afterPrincipal
    ) internal pure returns (uint256 newProduct, uint128 scaleJump) {
        if (beforePrincipal == 0 || afterPrincipal >= beforePrincipal) {
            revert Invariant();
        }
        if (afterPrincipal == 0) {
            return (0, 0);
        }

        uint256 scaledAfter = afterPrincipal;
        for (uint256 i; i <= MAX_SCALE_JUMP; ++i) {
            newProduct = Math.mulDiv(oldProduct, scaledAfter, beforePrincipal);
            if (newProduct >= P_MIN) {
                return (newProduct, uint128(i));
            }
            if (i != MAX_SCALE_JUMP) {
                scaledAfter *= SCALE_FACTOR;
            }
        }
        revert Invariant();
    }

    /// @dev Compounds an X36 snapshot through the current product and scale.
    function principalX36(
        uint256 initialPrincipalX36,
        uint128 snapshotGeneration,
        uint128 snapshotScale,
        uint256 snapshotProduct,
        uint128 currentGeneration,
        uint128 currentScale,
        uint256 currentProduct
    ) internal pure returns (uint256 amountX36) {
        if (initialPrincipalX36 == 0 || snapshotGeneration != currentGeneration) {
            return 0;
        }
        if (currentScale < snapshotScale || snapshotProduct == 0) {
            revert Invariant();
        }
        uint256 scaleDistance = currentScale - snapshotScale;
        // The largest normalized amount is 1e66 * (1e66 / 1e57).
        if (scaleDistance > MAX_PRINCIPAL_SCALE_DISTANCE) return 0;
        amountX36 = Math.mulDiv(initialPrincipalX36, currentProduct, snapshotProduct) / SCALE_FACTOR ** scaleDistance;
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

    function accruedShares(
        uint256 shares,
        Uint512.Value memory current,
        Uint512.Value memory checkpoint,
        uint128 remainder
    ) internal pure returns (Uint512.Value memory gain, uint128 nextRemainder) {
        if (shares == 0) return (gain, 0);
        uint256 dust;
        (gain, dust) = Uint512.divWord(
            Uint512.add(Uint512.mulSmall(Uint512.sub(current, checkpoint), shares), Uint512.from(remainder)),
            UNIT
        );
        nextRemainder = uint128(dust);
    }
}
