// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {IYieldOrdersFlashCallback} from "../interfaces/IYieldOrdersFlashCallback.sol";

contract FlashBorrowerHarness is IYieldOrdersFlashCallback {
    YieldOrders private immutable core;

    constructor(YieldOrders core_) {
        core = core_;
    }

    function borrow(address token, uint256 amount) external {
        core.flash(token, amount, "");
    }

    function onYieldOrdersFlash(address token, uint256, uint256 repayAmount, bytes calldata) external {
        require(msg.sender == address(core), "unexpected Core");
        require(IERC20(token).approve(address(core), repayAmount), "approval failed");
    }
}
