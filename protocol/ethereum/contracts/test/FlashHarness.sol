// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {IYieldOrdersFlashCallback} from "../interfaces/IYieldOrdersFlashCallback.sol";
import {InvalidState} from "../interfaces/YieldTypes.sol";

contract FlashHarness is IYieldOrdersFlashCallback {
    YieldOrders private immutable core;
    bool public sawLoan;
    error InvalidCallback();

    constructor(YieldOrders core_) {
        core = core_;
    }

    function approveCore(address token, uint256 amount) external {
        IERC20(token).approve(address(core), amount);
    }

    function borrow(address token, uint256 amount, bool approve, bytes[] calldata actions) external {
        if (approve) IERC20(token).approve(address(core), amount + amount / 10_000);
        core.flash(token, amount, address(this), address(this), abi.encode(actions));
    }

    function onYieldOrdersFlash(
        address initiator,
        address token,
        uint256 amount,
        uint256,
        bytes calldata data
    ) external {
        if (
            msg.sender != address(core) || initiator != address(this) || IERC20(token).balanceOf(address(this)) < amount
        ) {
            revert InvalidCallback();
        }
        try core.collectFees(token) {
            revert InvalidCallback();
        } catch (bytes memory reason) {
            if (bytes4(reason) != InvalidState.selector) revert InvalidCallback();
        }
        try core.flash(token, 1, address(this), address(this), "") {
            revert InvalidCallback();
        } catch (bytes memory reason) {
            if (bytes4(reason) != InvalidState.selector) revert InvalidCallback();
        }
        core.multicall(abi.decode(data, (bytes[])));
        sawLoan = true;
    }
}
