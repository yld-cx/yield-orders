// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {YieldMath} from "../libraries/YieldMath.sol";
import {ProductSumMath} from "../libraries/ProductSumMath.sol";
import {Uint512} from "../libraries/Uint512.sol";

contract MathBoundariesTest {
    function testYieldEndpointsAndOneSecondRepay() public pure {
        uint256 full = YieldMath.fullTermYield(1e66, 0, 1, 1e30);
        require(full == 2_575_000_000_000_000_000_000_000_000, "curve endpoint");
        require(
            YieldMath.accruedRepayYield(full, 1, 1, 0, 86_400) ==
                YieldMath.accruedRepayYield(full, 1, 1, 1, 86_400),
            "one second"
        );
        require(YieldMath.accruedRepayYield(full, 1, 1, 86_400, 86_400) == full, "full term");
    }

    function testPartialRepayYieldUsesOneCeilingAndAFullWidthProduct() public pure {
        require(YieldMath.accruedRepayYield(3, 1, 2, 2, 3) == 1, "single ceiling");
        require(YieldMath.accruedRepayYield(1, 1, 2, 0, 86_400) == 1, "minimum billable yield");
        uint256 principal = 1e30;
        uint256 term = 9_223_372_036_854_688_000;
        uint256 part = principal - 1;
        require(YieldMath.accruedRepayYield(principal, part, principal, term - 1, term) == part - part / term);
    }

    function testProductScaleBoundaryAndFractionalGain() public pure {
        (uint256 p, uint128 jump) = ProductSumMath.depletedProduct(1e66, 1e66, 1);
        require(p == 1e63 && jump == 7, "scale jump");
        Uint512.Value[19] memory deltas;
        deltas[0] = Uint512.from(5e38);
        require(Uint512.narrow(ProductSumMath.accruedGainX36(1e36, 1e39, 0, deltas)) == 5e35, "half raw");
        deltas[0] = Uint512.from(0);
        deltas[1] = Uint512.from(5e47);
        require(Uint512.narrow(ProductSumMath.accruedGainX36(1e36, 1e39, 1, deltas)) == 5e35, "cross scale half raw");
        deltas[1] = Uint512.from(1e9 - 1);
        require(
            Uint512.narrow(ProductSumMath.accruedGainX36(1e57, 1e39, 1, deltas)) == 999_999_999_000_000_000,
            "large fractional carry"
        );
        deltas[1] = Uint512.from(0);
        deltas[8] = Uint512.from(1e72 - 1);
        require(
            Uint512.narrow(ProductSumMath.accruedGainX36(1e57, 1e39, 8, deltas)) == 1e18 - 1,
            "eight-scale fraction"
        );
    }

    function testUint512CarryBorrowAndFullProduct() public pure {
        uint256 max = type(uint256).max;
        Uint512.Value memory product = Uint512.mul(max, max);
        require(product.hi == max - 1 && product.lo == 1, "full product");
        Uint512.Value memory carried = Uint512.add(Uint512.Value(0, max), Uint512.Value(0, 1));
        require(carried.hi == 1 && carried.lo == 0, "carry");
        Uint512.Value memory borrowed = Uint512.sub(carried, Uint512.Value(0, 1));
        require(borrowed.hi == 0 && borrowed.lo == max, "borrow");
        Uint512.Value memory scaled = Uint512.mulSmall(Uint512.Value(1, max), 2);
        require(scaled.hi == 3 && scaled.lo == max - 1, "small multiplier");
    }
}
