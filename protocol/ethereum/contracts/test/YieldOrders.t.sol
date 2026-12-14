// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {YieldOrdersState} from "../libraries/YieldOrdersAccounts.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {MockERC20} from "./MockERC20.sol";

interface Vm {
    function prank(address) external;
    function warp(uint256) external;
}

contract YieldOrdersTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    YieldOrders private protocol;
    MockERC20 private asset;
    MockERC20 private quote;
    uint256 private tickId;
    address private constant A = address(0xA11CE);
    address private constant B = address(0xB0B);
    address private constant TAKER = address(0xCAFE);

    function setUp() public {
        protocol = new YieldOrders(address(0xBEEF));
        asset = new MockERC20("Asset", "AST", 18);
        quote = new MockERC20("Quote", "QUO", 18);
        uint256 pairId = protocol.createPair(address(asset), address(quote), 100, 1);
        tickId = protocol.createTick(pairId, address(asset) < address(quote) ? 0 : 1, 0);
        asset.mint(A, 1e24);
        asset.mint(B, 1e24);
        quote.mint(TAKER, 1e24);
        vm.prank(A);
        asset.approve(address(protocol), type(uint256).max);
        vm.prank(B);
        asset.approve(address(protocol), type(uint256).max);
        vm.prank(TAKER);
        quote.approve(address(protocol), type(uint256).max);
    }

    function testFractionalPrincipalSurvives() public {
        vm.prank(A);
        protocol.supply(tickId, 1, false, 0, type(uint256).max, address(0));
        vm.prank(B);
        protocol.supply(tickId, 1, false, 0, type(uint256).max, address(0));
        vm.prank(TAKER);
        protocol.swap(tickId, 1, 1, 1, block.timestamp + 1, address(0));
        YieldOrders.TickView memory t = protocol.getTick(tickId);
        require(
            t.regularPrincipalX36 == 1e36 && protocol.getDomain(tickId, YieldOrdersState.DomainKind.Active).P == 5e65,
            "product"
        );
        YieldOrders.EarnPositionView memory a = protocol.getEarnPosition(A, tickId, false);
        YieldOrders.EarnPositionView memory b = protocol.getEarnPosition(B, tickId, false);
        require(a.legs[0].principalX36 == 5e35 && b.legs[0].principalX36 == 5e35, "fractional principal");
        require(protocol.getEarnPositions(A, 0, 10).length == 1, "fractional discovery");
        require(a.legs[0].activeQuoteX36.lo == 5e35 && b.legs[0].activeQuoteX36.lo == 5e35, "quote floor");
    }

    function testSupplyAndUseKeepProduct() public {
        vm.prank(A);
        protocol.supply(tickId, 1000 ether, false, 0, type(uint256).max, address(0));
        vm.prank(TAKER);
        protocol.use(tickId, 100 ether, type(uint256).max, block.timestamp + 1, address(0));
        YieldOrders.TickView memory t = protocol.getTick(tickId);
        require(
            t.regularPrincipalX36 == 1000 ether * 1e36 &&
                protocol.getDomain(tickId, YieldOrdersState.DomainKind.Active).P == 1e66,
            "principal and product"
        );
        vm.warp(block.timestamp + 1);
        vm.prank(A);
        (uint256 paid, ) = protocol.withdraw(tickId, 500 ether, false, 0, 0, type(uint256).max);
        require(paid == 450 ether, "exit split");
        t = protocol.getTick(tickId);
        require(t.regularPrincipalX36 == 500 ether * 1e36 && t.exitWorkingX36 == 50 ether * 1e36, "domains");
    }
}
