// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

contract BlockingModuleGuard {
    address public immutable blocked;
    error Blocked();

    constructor(address target) {
        blocked = target;
    }

    function supportsInterface(bytes4 selector) external pure returns (bool) {
        return selector == 0x58401ed8 || selector == 0x01ffc9a7;
    }

    function checkModuleTransaction(
        address to,
        uint256,
        bytes calldata,
        uint8,
        address
    ) external view returns (bytes32) {
        if (to == blocked) revert Blocked();
        return bytes32(uint256(1));
    }

    function checkAfterModuleExecution(bytes32, bool) external pure {}
}
