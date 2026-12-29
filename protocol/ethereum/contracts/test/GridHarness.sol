// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Uint512} from "../libraries/Uint512.sol";
import {YieldMath} from "../libraries/YieldMath.sol";
import {TimeGrid} from "../libraries/TimeGrid.sol";
import {ProductSum, Funding} from "../libraries/ProductSum.sol";

contract GridHarness {
    using Uint512 for Uint512.Value;

    TimeGrid.Tree private tree;
    ProductSum.Queue private queue;

    function quote(int24 tick, uint256 asset) external pure returns (uint256) {
        return YieldMath.convertUp(YieldMath.priceAt(tick), asset).narrow();
    }

    function fullYield(
        uint256 working,
        uint256 total,
        uint256 asset,
        uint256 distance
    ) external pure returns (uint256) {
        return YieldMath.fullYield(working, total, asset, distance);
    }

    function insert(uint64 first, uint64 step, uint64 count) external {
        for (uint64 i; i < count; ++i) TimeGrid.point(tree, first + i * step, i + 1, 2 * i + 3, true);
    }

    function remove(uint64 end, uint256 asset, uint256 quoteAmount) external {
        TimeGrid.point(tree, end, asset, quoteAmount, false);
    }

    function due(uint64 nowTime) external view returns (uint256, uint256) {
        return TimeGrid.due(tree, nowTime);
    }

    function sync(uint64 nowTime) external {
        TimeGrid.sync(tree, nowTime);
    }

    function append(uint256 count, uint256 offset) external {
        for (uint256 i; i < count; ++i) {
            uint256 n = i + offset;
            ProductSum.append(queue, 10 + (n % 17), n % 11, n % 13, n % 7);
        }
    }

    function prefix(uint256 z) external view returns (Funding memory) {
        return ProductSum.prefix(queue, Uint512.from(z));
    }
}
