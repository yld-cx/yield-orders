// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {CELL_COUNT} from "../Constants.sol";
import {Fill} from "../interfaces/YieldTypes.sol";

library FillBuffer {
    function append(Fill[] memory buffer, uint256 count, Fill memory fill) internal pure returns (Fill[] memory) {
        if (count == buffer.length) {
            assert(count < CELL_COUNT);
            Fill[] memory grown = new Fill[](Math.min(count == 0 ? 1 : 2 * count, CELL_COUNT));
            for (uint256 i; i < count; ++i) grown[i] = buffer[i];
            buffer = grown;
        }
        buffer[count] = fill;
        return buffer;
    }

    function finish(Fill[] memory buffer, uint256 count) internal pure {
        // Solidity allocates the length word followed by array elements. Shrinking
        // changes only the visible length and leaves the allocated memory reserved.
        assembly ("memory-safe") {
            mstore(buffer, count)
        }
    }
}
