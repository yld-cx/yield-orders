// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

interface IYieldOrdersFlashCallback {
    function onYieldOrdersFlash(
        address initiator,
        address token,
        uint256 amount,
        uint256 fee,
        bytes calldata data
    ) external;
}
