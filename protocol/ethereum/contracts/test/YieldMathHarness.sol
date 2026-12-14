// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Uint512} from "../libraries/Uint512.sol";
import {YieldMath} from "../libraries/YieldMath.sol";

contract YieldMathHarness {
    function withdrawYield(
        uint256 owed,
        uint128 credit,
        uint256 burn,
        uint256 ownerPrincipal,
        uint256 elapsed,
        uint256 duration
    ) external pure returns (Uint512.Value memory, uint128, Uint512.Value memory, uint256) {
        return YieldMath.withdrawYield(Uint512.from(owed), credit, burn, ownerPrincipal, elapsed, duration);
    }

    function repayAllocation(
        uint256 netYield,
        uint256 fill,
        uint256 workingExit,
        uint256 linked,
        uint256 active
    ) external pure returns (uint256 exitFill, YieldMath.Allocation memory funded) {
        exitFill = Math.min(fill, workingExit);
        funded = YieldMath.yieldAllocation(netYield, fill, exitFill, linked, active);
    }
}
