// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {YieldOrders} from "../YieldOrders.sol";

// The deployed resolver uses the v0.4 Swap selector.
contract ResolverTestCore is YieldOrders {
    constructor(address feeTo) YieldOrders(feeTo) {}

    fallback() external {
        (uint256 tickId, uint256 amount, uint256 maxQuote, uint256 deadline, address referrer) = abi.decode(
            msg.data[4:],
            (uint256, uint256, uint256, uint256, address)
        );
        (bool ok, bytes memory result) = address(this).delegatecall(
            abi.encodeCall(YieldOrders.swap, (tickId, amount, maxQuote, 0, deadline, referrer))
        );
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(result, 0x20), mload(result))
            }
        }
    }
}
