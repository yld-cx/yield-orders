// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract SwapHarness {
    using SafeERC20 for IERC20;
    function exchange(IERC20 input, IERC20 output, uint256 supplied, uint256 returned) external {
        input.safeTransferFrom(msg.sender, address(this), supplied);
        output.safeTransfer(msg.sender, returned);
    }
}
