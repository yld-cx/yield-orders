// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

contract ReturnDataHarness {
    function empty() external pure {}

    function shortWord() external pure {
        assembly ("memory-safe") {
            mstore(0, 1)
            return(31, 1)
        }
    }

    function noncanonical() external pure returns (uint256) {
        return 2;
    }
}
