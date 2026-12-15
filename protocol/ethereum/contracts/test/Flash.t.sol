// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {YieldOrders} from "../YieldOrders.sol";
import {IYieldOrdersFlashCallback} from "../interfaces/IYieldOrdersFlashCallback.sol";
import {Invariant} from "../libraries/ProductSumMath.sol";
import {YieldOrdersAccounts, YieldOrdersState} from "../libraries/YieldOrdersAccounts.sol";
import {AdversarialToken} from "./AdversarialToken.sol";
import {ReentrantToken} from "./MockERC20.sol";

interface FlashVm {
    function warp(uint256 time) external;
}

contract FlashCoreHarness is YieldOrders {
    constructor(address feeTo) YieldOrders(feeTo) {}

    function transientCredit() external view returns (address token, uint256 amount) {
        return YieldOrdersAccounts.flashCredit();
    }
}

contract FlashTest is IYieldOrdersFlashCallback {
    FlashVm private constant vm = FlashVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant MAX = type(uint256).max;

    enum Mode {
        Approve,
        MissingApproval,
        RevertCallback,
        Nested,
        RunActions,
        ShortBalance,
        InboundUnderpayment,
        OtherTokenDeficit,
        PartialRepay,
        ComposeMarkets,
        ComposeThenFailBacking,
        ComposeThenFailTermRepay,
        ComposeThenUnderpayFlash,
        ComposeThenRevert
    }

    FlashCoreHarness private core;
    AdversarialToken private asset;
    AdversarialToken private quote;
    AdversarialToken private third;
    uint256 private tick;
    uint256 private otherTick;
    uint256 private sharedTick;
    uint256 private sharedReverse;

    error CallbackReverted();

    function setUp() public {
        core = new FlashCoreHarness(address(0xBEEF));
        asset = new AdversarialToken();
        quote = new AdversarialToken();
        asset.mint(address(this), 1_000_000);
        quote.mint(address(this), 1_000_000);
        asset.approve(address(core), MAX);
        quote.approve(address(core), MAX);
        uint8 direction = address(asset) < address(quote) ? 0 : 1;
        uint256 pair = core.createPair(address(asset), address(quote), 100, 1);
        tick = core.createTick(pair, direction, 0);
        otherTick = core.createTick(pair, 1 - direction, 0);
        core.supply(tick, 100_000, false, 0, type(uint256).max, address(0));
        core.supply(otherTick, 100_000, false, 0, type(uint256).max, address(0));
    }

    function onYieldOrdersFlash(address token, uint256 amount, uint256 repayAmount, bytes calldata data) external {
        require(msg.sender == address(core), "unexpected Core");
        require(repayAmount == amount + amount / 10_000, "fee");
        (address creditToken, uint256 creditAmount) = core.transientCredit();
        require(creditToken == token && creditAmount == amount, "active transient credit");
        Mode mode = abi.decode(data, (Mode));
        if (mode == Mode.RevertCallback) revert CallbackReverted();
        if (mode == Mode.MissingApproval) return;
        if (mode == Mode.Nested) {
            (bool nested, ) = address(core).call(abi.encodeCall(core.flash, (token, 1, data)));
            require(!nested, "nested loan");
            (bool collection, ) = address(core).call(abi.encodeCall(core.collectProtocolFees, (token, 1)));
            require(!collection, "collection within loan");
        }
        if (mode == Mode.RunActions) {
            core.withdraw(tick, 100, false, 0, 0, MAX);
            bytes[] memory actions = new bytes[](5);
            actions[0] = abi.encodeCall(core.supply, (tick, 300, false, 0, MAX, address(0)));
            actions[1] = abi.encodeCall(core.use, (tick, 250, MAX, MAX, address(0)));
            actions[2] = abi.encodeCall(core.repay, (core.nextPositionId(), MAX, MAX));
            actions[3] = abi.encodeCall(core.swap, (tick, 1_000, MAX, 999, MAX, address(0)));
            actions[4] = abi.encodeCall(core.collect, (tick, false));
            core.multicall(actions);
            core.close(1);
            core.settle(otherTick);
            require(asset.balanceOf(address(core)) < core.tokenLiability(address(asset)), "temporary credit");
        }
        if (mode == Mode.PartialRepay) {
            (uint256 assetPaid, uint256 quoteUnlocked) = core.repay(1, 1_000, 1);
            require(assetPaid == 1_001 && quoteUnlocked == 1_000, "partial repayment");
            require(asset.balanceOf(address(core)) < core.tokenLiability(address(asset)), "temporary credit");
        }
        if (mode >= Mode.ComposeMarkets) {
            _composeMarkets(amount);
            if (mode == Mode.ComposeThenFailBacking) asset.rebase(address(core), -100);
            if (mode == Mode.ComposeThenFailTermRepay) core.repay(1, 1, 0);
            if (mode == Mode.ComposeThenUnderpayFlash) asset.configure(address(core), -1, 0, 0, 0);
            if (mode == Mode.ComposeThenRevert) revert CallbackReverted();
        }
        if (mode == Mode.ShortBalance) asset.rebase(address(core), -int256(repayAmount));
        if (mode == Mode.InboundUnderpayment) asset.configure(address(core), -1, 0, 0, 0);
        if (mode == Mode.OtherTokenDeficit) {
            quote.rebase(address(core), -1);
            core.settle(tick);
        }
        AdversarialToken(token).approve(address(core), repayAmount);
    }

    function testBorrowLiabilitiesAndCollectFee() public {
        uint256 borrowerBefore = asset.balanceOf(address(this));
        core.flash(address(asset), 100_000, abi.encode(Mode.Nested));
        require(asset.balanceOf(address(this)) == borrowerBefore - 10, "borrower fee");
        require(core.tokenLiability(address(asset)) == 100_000, "liability");
        require(asset.balanceOf(address(core)) == 100_010, "strict backing");
        core.collectProtocolFees(address(asset), 10);
        require(asset.balanceOf(address(0xBEEF)) == 10, "treasury");
    }

    function testActionsAndMulticallDuringFlash() public {
        core.use(otherTick, 1_000, MAX, MAX, address(0));
        vm.warp(core.getPosition(1).maturity);
        core.flash(address(asset), 95_000, abi.encode(Mode.RunActions));
        require(asset.balanceOf(address(core)) == core.tokenLiability(address(asset)) + 11, "Asset backing");
        require(quote.balanceOf(address(core)) == core.tokenLiability(address(quote)) + 1, "Quote backing");
        require(core.getUsePositions(address(this), 0, 3).length == 0, "Terms resolved");
    }

    function testPartialRepayDuringFlash() public {
        core.use(tick, 5_000, MAX, MAX, address(0));
        core.flash(address(asset), 10_000, abi.encode(Mode.PartialRepay));
        require(core.getPosition(1).assetAmount == 4_000, "remaining Asset");
        require(core.getPosition(1).quotePrincipal == 4_000, "remaining Quote");
        require(core.getUsePositions(address(this), 0, 1)[0] == 1, "active term");
        require(asset.balanceOf(address(core)) == core.tokenLiability(address(asset)) + 1, "Asset backing");
        require(quote.balanceOf(address(core)) == core.tokenLiability(address(quote)), "Quote backing");
    }

    function testFlashInsideMulticallAndZeroRoundedFee() public {
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(core.flash, (address(asset), 9_999, abi.encode(Mode.Approve)));
        calls[1] = abi.encodeCall(core.flash, (address(quote), 9_999, abi.encode(Mode.Approve)));
        core.multicall(calls);
        require(asset.balanceOf(address(core)) == 100_000, "round down Asset");
        require(quote.balanceOf(address(core)) == 100_000, "round down Quote");
    }

    function testComposedMarketsAndSequentialFlashClearCreditInTheSameTransaction() public {
        _createSharedMarket();
        core.flash(address(asset), 120_000, abi.encode(Mode.ComposeMarkets));
        require(core.getTick(tick).workingSupply == 4_000, "first market remaining principal");
        require(core.getTick(sharedTick).workingSupply == 0, "second market repaid");
        require(core.getUsePositions(address(this), 0, 3).length == 1, "term membership");
        require(_pairCreatedDuringFlash(), "market creation committed");
        _requireBacked();
        _requireCreditCleared(asset, sharedTick);

        uint256 beforeAsset = asset.balanceOf(address(core));
        uint256 beforeThird = third.balanceOf(address(core));
        core.flash(address(asset), 10_000, abi.encode(Mode.Approve));
        core.flash(address(third), 20_000, abi.encode(Mode.Approve));
        require(asset.balanceOf(address(core)) == beforeAsset + 1, "same-token fee");
        require(third.balanceOf(address(core)) == beforeThird + 2, "different-token fee");
        _requireCreditCleared(asset, sharedTick);
        _requireCreditCleared(third, sharedTick);
        asset.approve(address(core), MAX);
        core.repay(1, MAX, MAX);
        require(core.getUsePositions(address(this), 0, 3).length == 0, "term redemption");
        _requireBacked();
    }

    function testFinalBackingFailureRollsBackBothMarketsAndClearsCredit() public {
        _createSharedMarket();
        _assertFailedComposition(Mode.ComposeThenFailBacking, Invariant.selector);
        _requireCreditCleared(asset, sharedTick);
        core.flash(address(asset), 120_000, abi.encode(Mode.ComposeMarkets));
        _requireBacked();
    }

    function testRepaymentAndCallbackFailuresRollBackComposedActions() public {
        _createSharedMarket();
        _assertFailedComposition(Mode.ComposeThenFailTermRepay, YieldOrdersState.Slippage.selector);
        _assertFailedComposition(Mode.ComposeThenRevert, CallbackReverted.selector);
        _assertFailedComposition(Mode.ComposeThenUnderpayFlash, YieldOrdersState.UnsupportedToken.selector);
        _requireCreditCleared(asset, sharedTick);
        core.flash(address(asset), 120_000, abi.encode(Mode.ComposeMarkets));
        _requireBacked();
    }

    function _assertFailedComposition(Mode mode, bytes4 errorSelector) private {
        bytes32 before = _marketState();
        uint256 nextId = core.nextPositionId();
        (bool success, bytes memory data) = address(core).call(
            abi.encodeCall(core.flash, (address(asset), 120_000, abi.encode(mode)))
        );
        require(!success && bytes4(data) == errorSelector, "expected Flash failure");
        require(_marketState() == before, "both markets rolled back");
        require(core.nextPositionId() == nextId, "position ID rolled back");
        require(core.getUsePositions(address(this), 0, 3).length == 0, "term index rolled back");
        require(asset.allowance(address(this), address(core)) == MAX, "approval rolled back");
        require(!_pairCreatedDuringFlash(), "market creation rolled back");
    }

    function testRepaymentAndCallbackFailuresRollBack() public {
        asset.approve(address(core), 0);
        _mustFail(address(asset), 10_000, Mode.MissingApproval);
        _mustFail(address(asset), 10_000, Mode.RevertCallback);
        _mustFail(address(asset), 10_000, Mode.ShortBalance);
        _mustFail(address(asset), 10_000, Mode.InboundUnderpayment);
        _mustFail(address(asset), 10_000, Mode.OtherTokenDeficit);
        _mustFail(address(asset), 100_001, Mode.Approve);
        _mustFail(address(asset), 0, Mode.Approve);
        _mustFail(address(0), 1, Mode.Approve);
        core.flash(address(asset), 1, abi.encode(Mode.Approve));
    }

    function testUnsupportedOutboundTransfer() public {
        asset.configure(address(core), 0, 0, 1, 0);
        _mustFail(address(asset), 10_000, Mode.Approve);
        asset.configure(address(core), 0, -1, 0, 0);
        _mustFail(address(asset), 10_000, Mode.Approve);
    }

    function testTokenHookCannotInitiateFlashDuringSupply() public {
        ReentrantToken hook = new ReentrantToken();
        hook.mint(address(this), 20_000);
        hook.mint(address(core), 1);
        hook.approve(address(core), MAX);
        uint8 direction = address(hook) < address(quote) ? 0 : 1;
        uint256 hookTick = core.createTick(core.createPair(address(hook), address(quote), 100, 1), direction, 0);
        hook.arm(address(core), abi.encodeCall(core.flash, (address(hook), 1, abi.encode(Mode.Approve))));
        core.supply(hookTick, 20_000, false, 0, type(uint256).max, address(0));
        require(hook.attempted() && !hook.succeeded(), "guarded during token call");
    }

    function _mustFail(address token, uint256 amount, Mode mode) private {
        (bool success, ) = address(core).call(abi.encodeCall(core.flash, (token, amount, abi.encode(mode))));
        require(!success, "expected Flash revert");
        require(asset.balanceOf(address(core)) == 100_000, "rollback Asset");
        require(quote.balanceOf(address(core)) == 100_000, "rollback Quote");
        require(core.tokenLiability(address(asset)) == 100_000, "rollback accounting");
        require(core.tokenLiability(address(quote)) == 100_000, "rollback other token accounting");
    }

    function _createSharedMarket() private {
        third = new AdversarialToken();
        third.mint(address(this), 1_000_000);
        third.approve(address(core), MAX);
        uint8 direction = address(asset) < address(third) ? 0 : 1;
        uint256 pair = core.createPair(address(asset), address(third), 100, 1);
        sharedTick = core.createTick(pair, direction, 0);
        sharedReverse = core.createTick(pair, 1 - direction, 100);
        core.supply(sharedTick, 50_000, true, 0, MAX, address(0));
    }

    function _composeMarkets(uint256 borrowed) private {
        (bool nested, bytes memory data) = address(core).call(
            abi.encodeCall(core.flash, (address(third), 1, abi.encode(Mode.Approve)))
        );
        require(!nested && bytes4(data) == YieldOrdersState.InvalidState.selector, "nested Flash across tokens");
        uint256 newPair = core.createPair(address(quote), address(third), 100, 2);
        core.createTick(newPair, 0, 100);
        core.supply(sharedReverse, 25_000, true, 0, MAX, address(0));
        uint256 first = core.nextPositionId();
        core.use(tick, 5_000, MAX, MAX, address(0));
        uint256 second = core.nextPositionId();
        core.use(sharedTick, 3_000, MAX, MAX, address(0));
        core.repay(first, 1_000, MAX);
        core.repay(second, MAX, MAX);
        core.swap(sharedTick, 1_000, MAX, 999, MAX, address(0));
        core.collect(tick, false);
        uint256 balance = asset.balanceOf(address(core));
        uint256 liability = core.tokenLiability(address(asset));
        require(balance < liability && liability - balance <= borrowed, "shared token credit");
        require(quote.balanceOf(address(core)) >= core.tokenLiability(address(quote)), "Quote backing in callback");
        require(
            third.balanceOf(address(core)) >= core.tokenLiability(address(third)),
            "third token backing in callback"
        );
    }

    function _pairCreatedDuringFlash() private view returns (bool) {
        (, , , bool exists) = core.getPair(address(quote), address(third), 100, 2);
        return exists;
    }

    function _requireBacked() private view {
        require(asset.balanceOf(address(core)) >= core.tokenLiability(address(asset)), "shared token backing");
        require(quote.balanceOf(address(core)) >= core.tokenLiability(address(quote)), "Quote backing");
        require(third.balanceOf(address(core)) >= core.tokenLiability(address(third)), "third token backing");
    }

    function _requireCreditCleared(AdversarialToken token, uint256 id) private {
        (address creditToken, uint256 creditAmount) = core.transientCredit();
        require(creditToken == address(0) && creditAmount == 0, "transient slots cleared");
        // A one-unit deficit would be tolerated by any stale credit from the previous loan.
        uint256 surplus = token.balanceOf(address(core)) - core.tokenLiability(address(token));
        token.rebase(address(core), -int256(surplus + 1));
        (bool backed, bytes memory data) = address(core).call(abi.encodeCall(core.settle, (id)));
        require(!backed && bytes4(data) == Invariant.selector, "transient credit leaked");
        token.rebase(address(core), int256(surplus + 1));
        if (surplus > 0) core.collectProtocolFees(address(token), surplus);
    }

    function _marketState() private view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    core.getTick(tick),
                    core.getTick(sharedTick),
                    core.getTick(sharedReverse),
                    core.getEarnPositions(address(this), 0, 10),
                    core.tokenLiabilityX36(address(asset)),
                    core.tokenLiabilityX36(address(quote)),
                    core.tokenLiabilityX36(address(third)),
                    asset.balanceOf(address(core)),
                    quote.balanceOf(address(core)),
                    third.balanceOf(address(core)),
                    asset.balanceOf(address(this)),
                    quote.balanceOf(address(this)),
                    third.balanceOf(address(this))
                )
            );
    }
}
