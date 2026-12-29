// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

/// @dev Exercises the deployer-independent CREATE3 route used by the deployment tooling.
contract Create3Harness {
    event ContractCreation(address indexed newContract);
    event Create3ProxyContractCreation(address indexed newContract, bytes32 indexed salt);

    bytes private constant PROXY_INIT = hex"67363d3d37363d34f03d5260086018f3";

    function deployCreate3(bytes32 rawSalt, bytes calldata initCode) external returns (address deployed) {
        require(address(bytes20(rawSalt)) == address(0) && rawSalt[20] == 0);
        bytes32 salt = keccak256(abi.encodePacked(rawSalt));
        bytes memory code = PROXY_INIT;
        address proxy;
        assembly ("memory-safe") {
            proxy := create2(0, add(code, 32), mload(code), salt)
        }
        require(proxy != address(0));
        emit Create3ProxyContractCreation(proxy, salt);
        deployed = computeCreate3Address(salt);
        (bool success, ) = proxy.call(initCode);
        require(success && deployed.code.length != 0);
        emit ContractCreation(deployed);
    }

    function computeCreate3Address(bytes32 salt) public view returns (address) {
        address proxy = address(
            uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(this), salt, keccak256(PROXY_INIT)))))
        );
        return address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", proxy, hex"01")))));
    }
}
