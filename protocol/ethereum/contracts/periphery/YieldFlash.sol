// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {IYieldOrdersFlashCallback} from "../interfaces/IYieldOrdersFlashCallback.sol";

interface ISafeModuleExecutor {
    function isModuleEnabled(address module) external view returns (bool);
    function execTransactionFromModuleReturnData(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation
    ) external returns (bool success, bytes memory returnData);

    function execTransactionFromModule(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation
    ) external returns (bool);
}

/// @notice Executes the exact plan submitted by an enabled Safe through an authorized Safe transaction.
contract YieldFlash is IYieldOrdersFlashCallback {
    error InvalidPlan();
    error Unauthorized();
    error ActionFailed(uint256 index);
    error AssertionFailed(uint256 index);

    enum ReturnPolicy {
        CallSuccess,
        ERC20Bool,
        ERC20BoolOrEmpty
    }

    struct Action {
        address target;
        uint256 value;
        bytes data;
        ReturnPolicy returnPolicy;
    }

    struct Assertion {
        address account;
        address token;
        uint256 minBalance;
        uint256 minIncrease;
        bool checkIncrease;
    }

    struct Plan {
        uint256 chainId;
        address safe;
        address core;
        uint256 deadline;
        address flashToken;
        uint256 flashAmount;
        Action[] actions;
        Assertion[] assertions;
        bool writeMetadata;
        bytes32 metadataKey;
        bytes metadataValue;
    }

    YieldOrders public immutable CORE;
    mapping(address => mapping(bytes32 => bytes)) private metadata;
    address private activeSafe;
    bytes32 private pendingPlan;

    event Executed(address indexed safe, bytes32 indexed planHash);
    event MetadataWritten(address indexed safe, bytes32 indexed key);

    constructor(YieldOrders core) {
        if (address(core).code.length == 0) revert InvalidPlan();
        CORE = core;
    }

    function execute(Plan calldata plan) external {
        address safe = msg.sender;
        if (
            activeSafe != address(0) ||
            plan.safe != safe ||
            safe.code.length == 0 ||
            !ISafeModuleExecutor(safe).isModuleEnabled(address(this))
        ) revert Unauthorized();
        if (
            plan.chainId != block.chainid ||
            plan.core != address(CORE) ||
            block.timestamp > plan.deadline ||
            (plan.flashAmount == 0) != (plan.flashToken == address(0))
        ) revert InvalidPlan();

        activeSafe = safe;
        bytes32 planHash = keccak256(abi.encode(plan));
        uint256[] memory beforeBalances = new uint256[](plan.assertions.length);
        for (uint256 i; i < beforeBalances.length; ++i) {
            beforeBalances[i] = balance(plan.assertions[i]);
        }

        if (plan.flashAmount != 0) {
            pendingPlan = planHash;
            bool success = ISafeModuleExecutor(safe).execTransactionFromModule(
                address(CORE),
                0,
                abi.encodeCall(CORE.flash, (plan.flashToken, plan.flashAmount, safe, address(this), abi.encode(plan))),
                0
            );
            if (!success || pendingPlan != bytes32(0)) revert ActionFailed(plan.actions.length);
        } else {
            run(safe, plan.actions);
        }

        for (uint256 i; i < beforeBalances.length; ++i) {
            uint256 afterBalance = balance(plan.assertions[i]);
            uint256 increase = plan.assertions[i].minIncrease;
            if (
                afterBalance < plan.assertions[i].minBalance ||
                (plan.assertions[i].checkIncrease &&
                    (afterBalance < beforeBalances[i] || afterBalance - beforeBalances[i] < increase))
            ) {
                revert AssertionFailed(i);
            }
        }
        if (plan.writeMetadata) {
            metadata[safe][plan.metadataKey] = plan.metadataValue;
            emit MetadataWritten(safe, plan.metadataKey);
        }
        delete activeSafe;
        emit Executed(safe, planHash);
    }

    function onYieldOrdersFlash(
        address initiator,
        address token,
        uint256 amount,
        uint256 fee,
        bytes calldata data
    ) external {
        if (
            msg.sender != address(CORE) ||
            initiator != activeSafe ||
            pendingPlan == bytes32(0) ||
            keccak256(data) != pendingPlan
        ) revert Unauthorized();
        Plan memory plan = abi.decode(data, (Plan));
        YieldOrders.FlashContext memory loan = CORE.flashContext();
        if (
            loan.initiator != initiator ||
            loan.recipient != initiator ||
            loan.callback != address(this) ||
            loan.token != token ||
            loan.amount != amount ||
            loan.fee != fee ||
            plan.flashToken != token ||
            plan.flashAmount != amount
        ) revert Unauthorized();
        delete pendingPlan;
        run(initiator, plan.actions);
    }

    function run(address safe, Action[] memory actions) private {
        for (uint256 i; i < actions.length; ++i) {
            Action memory action = actions[i];
            if (action.target == address(0) || action.target == safe || action.target == address(this)) {
                revert InvalidPlan();
            }
            (bool success, bytes memory returned) = ISafeModuleExecutor(safe).execTransactionFromModuleReturnData(
                action.target,
                action.value,
                action.data,
                0
            );
            if (!success) revert ActionFailed(i);
            if (action.returnPolicy == ReturnPolicy.CallSuccess) continue;
            if (
                returned.length == 0 &&
                action.returnPolicy == ReturnPolicy.ERC20BoolOrEmpty &&
                action.target.code.length != 0
            ) continue;
            if (returned.length != 32 || abi.decode(returned, (uint256)) != 1) revert ActionFailed(i);
        }
    }

    function balance(Assertion calldata assertion) private view returns (uint256) {
        return
            assertion.token == address(0)
                ? assertion.account.balance
                : IERC20(assertion.token).balanceOf(assertion.account);
    }

    function readMetadata(address safe, bytes32 key) external view returns (bytes memory) {
        return metadata[safe][key];
    }
}
