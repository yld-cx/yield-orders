// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

interface IYieldOrdersFlashCallback {
    /// @dev The borrower must authenticate msg.sender and approve repayAmount before returning.
    function onYieldOrdersFlash(address token, uint256 amount, uint256 repayAmount, bytes calldata data) external;
}
