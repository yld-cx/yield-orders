// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {YieldMath} from "../libraries/YieldMath.sol";

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "../libraries/TickMath.sol";

contract LinkedMathHarness {
    function prices(int24 from, uint16 count) external pure returns (uint256[2][] memory result) {
        result = new uint256[2][](count);
        for (uint256 i; i < count; ++i) {
            int24 price = from + int24(int256(i * 100));
            result[i] = [_price(price), _price(100 - price)];
        }
    }

    function mint(
        uint256 amount,
        uint256 shares,
        uint256 source,
        uint256 opposite,
        uint256 price
    ) external pure returns (uint256) {
        return YieldMath.mint(amount, shares, source, opposite, price);
    }

    function _price(int24 tick) private pure returns (uint256) {
        uint256 sqrt = TickMath.getSqrtRatioAtTick(tick);
        return Math.mulDiv(sqrt, sqrt, 1 << 64);
    }
}
