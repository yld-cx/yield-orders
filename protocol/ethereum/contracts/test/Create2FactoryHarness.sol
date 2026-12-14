// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

/// @dev Exercises constructor bytecode and the permissionless guarded-salt rule on a simulated chain.
contract Create2FactoryHarness {
    function deployCreate2(bytes32 rawSalt, bytes memory initCode) external returns (address deployed) {
        bytes32 salt = keccak256(abi.encode(rawSalt));
        assembly ("memory-safe") {
            deployed := create2(0, add(initCode, 32), mload(initCode), salt)
        }
        require(deployed != address(0), "CREATE2 failed");
    }
}
