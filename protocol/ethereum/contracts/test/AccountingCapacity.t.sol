// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {YieldOrders} from "../YieldOrders.sol";
import {MockERC20} from "./MockERC20.sol";

interface Warp {
    function warp(uint256 time) external;
}

contract CapacityHarness is YieldOrders {
    constructor() YieldOrders(address(0xBEEF)) {}

    function setCounters(uint256 id, uint64 sequence, uint64 swaps) external {
        state._ticks[id].nextPositionSeq = sequence;
        state._ticks[id].settleCursor = sequence;
        state._ticks[id].swaps = swaps;
    }
}

contract AccountingCapacityTest {
    Warp private constant vm = Warp(address(uint160(uint256(keccak256("hevm cheat code")))));

    function testCountersCannotBlockResolutionOrRedemption() external {
        CapacityHarness core = new CapacityHarness();
        MockERC20 a = new MockERC20("A", "A", 18);
        MockERC20 b = new MockERC20("B", "B", 18);
        a.mint(address(this), 1_000);
        b.mint(address(this), 1_000);
        a.approve(address(core), type(uint256).max);
        b.approve(address(core), type(uint256).max);
        uint256 pair = core.createPair(address(a), address(b), 100, 1);
        uint256 tick0 = core.createTick(pair, 0, 0);
        core.createTick(pair, 1, 100);
        core.setCounters(tick0, type(uint64).max - 1, type(uint64).max - 1);

        uint256 shares = core.supply(tick0, 100, true, 0, type(uint256).max, address(0));
        uint256 loan = core.use(tick0, 30, 100, type(uint256).max, address(0));
        core.swap(tick0, 2, 2, 2, type(uint256).max, address(0));
        try core.use(tick0, 1, 100, type(uint256).max, address(0)) {
            revert("sequence overflow admitted a rental");
        } catch {}
        try core.swap(tick0, 1, 1, 1, type(uint256).max, address(0)) {
            revert("swap counter overflow admitted liquidity");
        } catch {}

        core.repay(loan, 1, 100);
        core.repay(loan, 2, 100);
        require(core.getPosition(loan).assetAmount == 27, "principal after consecutive repayments");
        require(core.getTick(tick0).settleCursor == type(uint64).max - 1, "cursor remains on active term");
        vm.warp(core.getPosition(loan).maturity);
        core.close(loan);
        require(core.getTick(tick0).settleCursor == type(uint64).max, "cursor failed to resolve final term");
        core.withdraw(tick0, shares, true, 0, 0, type(uint256).max);
        core.collect(tick0, true);
        require(core.getTick(tick0).totalShares == 0, "redemption failed");
    }
}
