// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {YieldMath} from "../libraries/YieldMath.sol";
import {DISTANCE_SCALE, UNIT, MAX_ACCOUNTING_AMOUNT} from "../Constants.sol";

contract GridPropertiesTest {
    function testFuzzGrossForExactNet(uint128 input) external pure {
        uint256 requested = (uint256(input) % MAX_ACCOUNTING_AMOUNT) + 1;
        uint256 gross = YieldMath.grossForNet(requested);
        assert(YieldMath.swapNet(gross) == requested);
        assert(YieldMath.swapNet(gross - 1) == requested - 1);
    }

    function testFuzzCapacityCannotBeRepeatedPastLimit(uint128 a, uint128 w, int16 ticks) external pure {
        uint256 available = uint256(a) * UNIT + (uint256(a) % UNIT);
        uint256 activeWorking = uint256(w) * UNIT + (uint256(w) % UNIT);
        uint256 capacity = YieldMath.capacity(available, activeWorking, ticks, 0, 0);
        assert(capacity <= a);
        if (ticks <= 0) {
            assert(capacity == 0);
        } else if (uint256(int256(ticks)) >= DISTANCE_SCALE) {
            assert(capacity == a);
        }
        uint256 moved = capacity * UNIT;
        assert(YieldMath.capacity(available - moved, activeWorking + moved, ticks, 0, 0) == 0);
    }
}
