// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {ProductSumMath} from "../libraries/ProductSumMath.sol";
import {Uint512} from "../libraries/Uint512.sol";

contract ProductSumMathHarness {
    function depletedProduct(
        uint256 product,
        uint256 beforePrincipal,
        uint256 afterPrincipal
    ) external pure returns (uint256, uint256) {
        return ProductSumMath.depletedProduct(product, beforePrincipal, afterPrincipal);
    }

    function principal(
        uint256 initial,
        uint256 beforeProduct,
        uint256 afterProduct,
        uint256 distance
    ) external pure returns (uint256) {
        return ProductSumMath.principalX36(initial, beforeProduct, afterProduct, distance);
    }

    function gain(
        uint256 initial,
        uint256 product,
        uint256 span,
        Uint512.Value[19] calldata deltas
    ) external pure returns (Uint512.Value memory) {
        return ProductSumMath.accruedGainX36(initial, product, span, deltas);
    }
}
