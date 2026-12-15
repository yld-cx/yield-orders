// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {UNIT} from "../libraries/Constants.sol";
import {ProductSumMath} from "../libraries/ProductSumMath.sol";
import {Uint512} from "../libraries/Uint512.sol";

/// @dev Test-only wrapper; not part of the production ABI or runtime.
contract ProductSumHarness {
    function accruedGainX36(
        uint256 initialPrincipalX36,
        uint256 snapshotProduct,
        uint256 span,
        Uint512.Value[19] memory deltas
    ) external pure returns (Uint512.Value memory) {
        return ProductSumMath.accruedGainX36(initialPrincipalX36, snapshotProduct, span, deltas);
    }

    function accrueShares(
        uint256 shares,
        Uint512.Value memory sum,
        Uint512.Value memory checkpoint,
        uint128 remainder
    ) external pure returns (Uint512.Value memory, uint128) {
        return ProductSumMath.accruedShares(shares, sum, checkpoint, remainder);
    }

    function fundShares(uint256 amount, uint256 shares) external pure returns (Uint512.Value memory) {
        return ProductSumMath.fundingDelta(amount, UNIT, shares);
    }

    function divide512(
        Uint512.Value memory numerator,
        Uint512.Value memory denominator
    ) external pure returns (uint256) {
        return Uint512.div(numerator, denominator);
    }

    function add512(uint256 aHi, uint256 aLo, uint256 bHi, uint256 bLo) external pure returns (uint256 hi, uint256 lo) {
        Uint512.Value memory value = Uint512.add(Uint512.Value(aHi, aLo), Uint512.Value(bHi, bLo));
        return (value.hi, value.lo);
    }

    function sub512(uint256 aHi, uint256 aLo, uint256 bHi, uint256 bLo) external pure returns (uint256 hi, uint256 lo) {
        Uint512.Value memory value = Uint512.sub(Uint512.Value(aHi, aLo), Uint512.Value(bHi, bLo));
        return (value.hi, value.lo);
    }
}
