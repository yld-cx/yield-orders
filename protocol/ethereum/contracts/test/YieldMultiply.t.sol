// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {YieldMultiplyBase as YieldMultiply, IMultiplyMultiSend} from "../periphery/YieldMultiply.sol";
import {MockERC20, ReentrantToken} from "./MockERC20.sol";
import {ResolverMorphoMock} from "./YieldResolver.t.sol";

interface MultiplyVm {
    function warp(uint256 time) external;
    function prank(address sender) external;
    function expectRevert(bytes4 selector) external;
}

contract YieldMultiplyHarness is YieldMultiply {
    constructor(address yld, address morpho, address usd, address multiSend, address singleton, bytes32 proxyHash)
        YieldMultiply(yld, morpho, usd, multiSend, singleton, proxyHash) {}
}

contract MultiplyBatchMock {
    function multiSend(bytes memory calls) external {
        uint256 cursor;
        while (cursor < calls.length) {
            address target;
            uint256 length;
            bool ok;
            assembly ("memory-safe") {
                let ptr := add(add(calls, 32), cursor)
                target := shr(96, mload(add(ptr, 1)))
                length := mload(add(ptr, 53))
                ok := call(gas(), target, 0, add(ptr, 85), length, 0, 0)
                if iszero(ok) {
                    let result := mload(0x40)
                    returndatacopy(result, 0, returndatasize())
                    revert(result, returndatasize())
                }
            }
            cursor += 85 + length;
        }
    }
}

contract MultiplySafeMock {
    address private immutable owner;
    address public immutable masterCopy;
    uint256 public nonce;
    bytes32 public approved;
    bool public fail;

    constructor(address owner_, address singleton_) {
        owner = owner_;
        masterCopy = singleton_;
    }

    function getModulesPaginated(address, uint256) external pure returns (address[] memory, address) {
        return (new address[](0), address(1));
    }

    function getStorageAt(uint256, uint256) external pure returns (bytes memory) {
        return abi.encode(uint256(0));
    }

    function getOwners() external view returns (address[] memory owners) {
        owners = new address[](1);
        owners[0] = owner;
    }

    function getThreshold() external pure returns (uint256) {
        return 1;
    }

    function approve(bytes32 hash) external {
        require(msg.sender == owner, "owner");
        approved = hash;
    }

    function forceFailure() external {
        fail = true;
    }

    function direct(address target, bytes memory data) external {
        require(msg.sender == owner, "owner");
        (bool ok, ) = target.call(data);
        require(ok, "direct call");
    }

    function execTransaction(
        address target,
        uint256,
        bytes calldata data,
        uint8 operation,
        uint256,
        uint256,
        uint256,
        address,
        address payable,
        bytes calldata signature
    ) external returns (bool) {
        require(operation == 1 && signature.length == 1 && signature[0] == 0x01, "signature");
        require(approved == keccak256(abi.encode(nonce, target, data)), "hash");
        ++nonce;
        if (fail) return false;
        (bool ok, bytes memory result) = target.delegatecall(data);
        if (!ok)
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        return true;
    }
}

contract MultiplySwapMock {
    function swap(IERC20 input, MockERC20 output, uint256 pay, uint256 receive_) external {
        input.transferFrom(msg.sender, address(this), pay);
        output.mint(msg.sender, receive_);
    }

    function rent(YieldOrders yld, MockERC20 quote, uint256 tick, uint256 deadline) external {
        quote.mint(address(this), 10);
        quote.approve(address(yld), 10);
        yld.use(tick, 10, 100, deadline, address(0));
    }
}

contract ImpostorSafe is MultiplySafeMock {
    constructor(address owner_, address singleton_) MultiplySafeMock(owner_, singleton_) {}
    function impostor() external pure returns (bool) {
        return true;
    }
}

contract YieldMultiplyTest {
    MultiplyVm private constant vm = MultiplyVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    YieldOrders private yld;
    ReentrantToken private usdc;
    MockERC20 private token;
    ResolverMorphoMock private morpho;
    MultiplyBatchMock private batch;
    MultiplySafeMock private safe;
    MultiplySwapMock private router;
    YieldMultiply private multiply;
    uint256 private pump;
    uint256 private dump;
    uint256 private secondPump;

    function setUp() external {
        yld = new YieldOrders(address(0xfee));
        usdc = new ReentrantToken();
        token = new MockERC20("BTC", "BTC", 8);
        morpho = new ResolverMorphoMock();
        batch = new MultiplyBatchMock();
        safe = new MultiplySafeMock(address(this), address(batch));
        router = new MultiplySwapMock();
        multiply = new YieldMultiplyHarness(
            address(yld),
            address(morpho),
            address(usdc),
            address(batch),
            address(batch),
            address(safe).codehash
        );
        uint256 pair = yld.createPair(address(usdc), address(token), 100, 7);
        uint8 direction = address(usdc) < address(token) ? 0 : 1;
        pump = yld.createTick(pair, direction, 0);
        secondPump = yld.createTick(pair, direction, 100);
        dump = yld.createTick(pair, 1 - direction, 0);
        usdc.mint(address(this), 100_000);
        token.mint(address(this), 100_000);
        usdc.approve(address(yld), 60_000);
        token.approve(address(yld), 30_000);
        yld.supply(pump, 30_000, false, 0, type(uint256).max, address(0));
        yld.supply(secondPump, 30_000, false, 0, type(uint256).max, address(0));
        yld.supply(dump, 30_000, false, 0, type(uint256).max, address(0));
        usdc.mint(address(morpho), 100_000);
        usdc.mint(address(multiply), 123);
    }

    function order(YieldMultiply.Kind kind) private view returns (YieldMultiply.Execution memory e) {
        e.account = address(safe);
        e.owner = address(this);
        e.kind = kind;
        e.nonce = safe.nonce();
        e.deadline = block.timestamp + 100;
    }

    function entry(address target, bytes memory data) private pure returns (bytes memory) {
        return abi.encodePacked(uint8(0), target, uint256(0), data.length, data);
    }

    function approval(address asset, address spender, uint256 amount) private pure returns (bytes memory) {
        return entry(asset, abi.encodeCall(IERC20.approve, (spender, amount)));
    }

    function authorize(YieldMultiply.Execution memory e, bytes memory calls) private {
        if (e.funding != 0) usdc.approve(address(multiply), e.funding);
        bool allowance = e.flashAmount != 0 || e.kind == YieldMultiply.Kind.Close;
        bytes memory packed = bytes.concat(
            entry(
                address(multiply),
                abi.encodeCall(
                    multiply.confirmBalance,
                    (address(usdc), usdc.balanceOf(address(safe)) + e.funding + e.flashAmount)
                )
            ),
            calls,
            allowance ? approval(address(usdc), address(multiply), type(uint256).max) : bytes(""),
            entry(address(multiply), abi.encodeCall(multiply.settle, (e))),
            allowance ? approval(address(usdc), address(multiply), 0) : bytes("")
        );
        safe.approve(
            keccak256(abi.encode(e.nonce, address(batch), abi.encodeCall(IMultiplyMultiSend.multiSend, (packed))))
        );
    }

    function swap(
        MockERC20 input,
        MockERC20 output,
        uint256 pay,
        uint256 receive_
    ) private view returns (bytes memory) {
        return
            bytes.concat(
                approval(address(input), address(router), pay),
                entry(address(router), abi.encodeCall(router.swap, (input, output, pay, receive_))),
                approval(address(input), address(router), 0)
            );
    }

    function opening(
        bool long,
        bool two,
        uint256 received
    ) private view returns (YieldMultiply.Execution memory e, bytes memory calls) {
        e = order(YieldMultiply.Kind.Open);
        uint256 stable = usdc.balanceOf(address(safe));
        uint256 asset = token.balanceOf(address(safe));
        e.funding = stable >= 100 ? 0 : 100 - stable;
        e.rentalCount = two ? 2 : 1;
        e.flashAmount = 900;
        bytes memory trade = long ? swap(usdc, token, 1000, received) : swap(token, usdc, 1000, received);
        bytes[] memory uses = new bytes[](two ? 2 : 1);
        uses[0] = abi.encodeCall(
            yld.use,
            (long ? pump : dump, long ? (two ? 400 : 900) : 1000, 100, e.deadline, address(0))
        );
        if (two) uses[1] = abi.encodeCall(yld.use, (secondPump, 500, 100, e.deadline, address(0)));
        address locked = long ? address(token) : address(usdc);
        bytes memory rentals = bytes.concat(
            approval(locked, address(yld), 1000),
            entry(address(yld), abi.encodeCall(yld.multicall, (uses))),
            approval(locked, address(yld), 0)
        );
        calls = bytes.concat(
            entry(address(multiply), abi.encodeCall(multiply.confirmBalance, (address(token), asset))),
            long ? bytes.concat(trade, rentals) : bytes.concat(rentals, trade),
            metadata(uint128(stable + e.funding + asset), uint128(long ? 1000 + asset : received), e.nonce + 1)
        );
    }

    function metadata(uint128 amount, uint128 size, uint256 nonce) private view returns (bytes memory) {
        return entry(address(multiply), abi.encodeCall(multiply.setPosition, (amount, size, nonce)));
    }

    function rentalId() private view returns (uint256) {
        return yld.getUsePositions(address(safe), 0, 1)[0];
    }

    function closePump(YieldMultiply.Execution memory e, uint256 receive_) private view returns (bytes memory) {
        uint256[] memory ids = yld.getUsePositions(address(safe), 0, 8);
        bytes[] memory repayments = new bytes[](ids.length);
        uint256 locked;
        for (uint256 i; i < ids.length; ++i) {
            repayments[i] = abi.encodeCall(yld.repay, (ids[i], type(uint256).max, 100));
            locked += yld.getPosition(ids[i]).quotePrincipal;
        }
        return
            bytes.concat(
                approval(address(usdc), address(yld), e.flashAmount),
                entry(address(yld), abi.encodeCall(yld.multicall, (repayments))),
                approval(address(usdc), address(yld), 0),
                swap(token, usdc, locked + token.balanceOf(address(safe)), receive_),
                metadata(0, 0, 0)
            );
    }

    function testFlashOpenAcrossTicksAndPayoutAfterRepay() external {
        ReentrantToken unrelated = new ReentrantToken();
        unrelated.mint(address(safe), 51);
        (YieldMultiply.Execution memory open, bytes memory calls) = opening(true, true, 1800);
        authorize(open, calls);
        uint256 ownerBefore = usdc.balanceOf(address(this));
        usdc.arm(address(multiply), abi.encodeCall(multiply.execute, (open, calls, hex"01")));
        require(multiply.execute(open, calls, hex"01") == 0, "opening payout");
        require(usdc.attempted() && !usdc.succeeded(), "reentrancy");
        require(usdc.balanceOf(address(this)) == ownerBefore - open.funding, "exact funding spent");
        require(usdc.allowance(address(this), address(multiply)) == 0, "funding approval consumed");
        (uint128 amount, uint128 size, uint256 nonce) = multiply.positions(address(safe));
        require(amount == 100 && size == 1000 && nonce == safe.nonce(), "accounting");
        require(yld.getUsePositions(address(safe), 0, 8).length == 2, "multi-tick");

        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 910;
        close.minimumReturn = 200;
        require(token.balanceOf(address(safe)) > 800, "partial Pump locking");
        usdc.mint(address(safe), 51);
        calls = closePump(close, 1200);
        authorize(close, calls);
        uint256 before = usdc.balanceOf(address(this));
        uint256 returned = multiply.execute(close, calls, hex"01");
        require(returned == usdc.balanceOf(address(this)) - before && returned > 200, "payout");
        require(usdc.balanceOf(address(safe)) == 0, "paid all available USD");
        require(token.balanceOf(address(safe)) == 0, "all Pump exposure sold");
        require(unrelated.balanceOf(address(safe)) == 51, "unrelated ERC20");
        require(usdc.balanceOf(address(multiply)) == 123, "executor balance");
        require(usdc.balanceOf(address(morpho)) == 100_000, "flash exact");
        require(usdc.allowance(address(multiply), address(morpho)) == 0, "flash approval");
        require(usdc.allowance(address(safe), address(multiply)) == 0, "safe approval");
        (amount, size, nonce) = multiply.positions(address(safe));
        require(amount == 0 && size == 0 && nonce == 0, "clear accounting");
    }

    function testDumpReturnsAvailableUSDAndRetainsTokenForNextOpen() external {
        (YieldMultiply.Execution memory open, bytes memory calls) = opening(false, false, 980);
        authorize(open, calls);
        multiply.execute(open, calls, hex"01");
        (uint128 amount, uint128 size, uint256 nonce) = multiply.positions(address(safe));
        require(amount == 100 && size == 980 && nonce == 1 && usdc.balanceOf(address(safe)) == 80, "dump accounting");
        usdc.mint(address(safe), 51);
        token.mint(address(safe), 7);
        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 889;
        close.minimumReturn = 111;
        calls = bytes.concat(
            swap(usdc, token, 1020, 1001),
            approval(address(token), address(yld), 1001),
            entry(address(yld), abi.encodeCall(yld.repay, (rentalId(), type(uint256).max, 1))),
            approval(address(token), address(yld), 0),
            metadata(0, 0, 0)
        );
        authorize(close, calls);
        require(multiply.execute(close, calls, hex"01") == 111, "actual payout");
        require(usdc.balanceOf(address(safe)) == 0 && token.balanceOf(address(safe)) == 7, "capital remains");
        usdc.mint(address(safe), 100);
        (open, calls) = opening(true, false, 900);
        require(open.funding == 0, "zero funding");
        usdc.approve(address(multiply), 42);
        uint256 ownerBefore = usdc.balanceOf(address(this));
        authorize(open, calls);
        vm.prank(address(0xBEEF));
        multiply.execute(open, calls, hex"01");
        require(usdc.balanceOf(address(this)) == ownerBefore, "owner balance preserved");
        require(usdc.allowance(address(this), address(multiply)) == 42, "unused funding approval");
        (amount, size, nonce) = multiply.positions(address(safe));
        require(amount == 107 && size == 1007 && nonce == 3 && nonce == safe.nonce(), "reused capital");
    }

    function testCanonicalSafeTrustAndSignedBalances() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 900);
        ImpostorSafe fake = new ImpostorSafe(address(this), address(batch));
        e.account = address(fake);
        expectFailure(e, calls, hex"01");
        // The mock has per-instance immutables, as the real proxy check has a singleton check.
        MultiplySafeMock wrongSingleton = new MultiplySafeMock(address(this), address(router));
        e.account = address(wrongSingleton);
        expectFailure(e, calls, hex"01");

        e.account = address(safe);
        authorize(e, calls);
        token.mint(address(safe), 1);
        expectFailure(e, calls, hex"01");
        safe.direct(address(token), abi.encodeCall(IERC20.transfer, (address(this), 1)));
        usdc.mint(address(safe), 1);
        expectFailure(e, calls, hex"01");
    }

    function testOnlySafeOwnerCanExecuteWithFunding() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 900);
        authorize(e, calls);
        address relayer = address(0xBEEF);
        vm.expectRevert(YieldMultiply.Unauthorized.selector);
        vm.prank(relayer);
        multiply.execute(e, calls, hex"01");

        e.owner = relayer;
        vm.expectRevert(YieldMultiply.Unauthorized.selector);
        vm.prank(relayer);
        multiply.execute(e, calls, hex"01");

        e.owner = address(this);
        ++e.nonce;
        vm.expectRevert(YieldMultiply.Unauthorized.selector);
        multiply.execute(e, calls, hex"01");
        --e.nonce;
        e.kind = YieldMultiply.Kind.Close;
        vm.expectRevert(YieldMultiply.InvalidExecution.selector);
        multiply.execute(e, calls, hex"01");

        require(usdc.allowance(address(this), address(multiply)) == e.funding, "approval preserved");
        require(usdc.balanceOf(address(safe)) == 0 && safe.nonce() == 0, "safe untouched");
    }

    function testFundingRequiresExactAllowanceToMultiply() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 900);
        authorize(e, calls);
        usdc.approve(address(safe), e.funding);
        usdc.approve(address(multiply), 0);
        vm.expectRevert(YieldMultiply.BalanceInvariant.selector);
        multiply.execute(e, calls, hex"01");
        usdc.approve(address(multiply), e.funding - 1);
        vm.expectRevert(YieldMultiply.BalanceInvariant.selector);
        multiply.execute(e, calls, hex"01");
        usdc.approve(address(multiply), e.funding + 1);
        vm.expectRevert(YieldMultiply.BalanceInvariant.selector);
        multiply.execute(e, calls, hex"01");

        usdc.approve(address(multiply), e.funding);
        multiply.execute(e, calls, hex"01");
        require(usdc.allowance(address(this), address(multiply)) == 0, "funding approval consumed");
        require(usdc.allowance(address(this), address(safe)) == e.funding, "old spender approval preserved");
    }

    function testFundedDumpReopensWithExistingBalanceAndNonce() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(false, false, 980);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        uint256 first = rentalId();
        vm.warp(yld.getPosition(first).maturity);
        yld.close(first);

        require(usdc.balanceOf(address(safe)) == 80, "retained USD");
        (e, calls) = opening(false, false, 980);
        require(e.nonce == 1 && e.funding == 20, "funding shortfall at next nonce");
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        require(safe.nonce() == 2 && rentalId() > first, "reopened Dump");
        require(usdc.balanceOf(address(safe)) == 80, "subsequent Dump balance");
        require(usdc.allowance(address(this), address(multiply)) == 0, "funding approval consumed");
    }

    function testMetadataIsolation() external {
        multiply.setPosition(7, 11, type(uint256).max);
        safe.direct(address(multiply), abi.encodeCall(multiply.setPosition, (0, 5, 0)));
        (uint128 amount, uint128 size, uint256 nonce) = multiply.positions(address(safe));
        require(amount == 0 && size == 5 && nonce == 0, "arbitrary metadata");
        multiply.setPosition(2, 0, 3);
        (amount, size, nonce) = multiply.positions(address(this));
        require(amount == 2 && size == 0 && nonce == 3, "update own metadata");
        multiply.setPosition(0, 0, 0);
        (amount, size, nonce) = multiply.positions(address(this));
        require(amount == 0 && size == 0 && nonce == 0, "clear own metadata");
        (, size, ) = multiply.positions(address(safe));
        require(size == 5, "isolated metadata");
    }

    function testConcurrentRentalDoesNotChangePositionNonce() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 900);
        router.rent(yld, token, pump, e.deadline);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        (, , uint256 nonce) = multiply.positions(address(safe));
        require(nonce == safe.nonce() && nonce == 1, "opening nonce");
        require(rentalId() == 2, "rental ID advanced separately");
    }

    function testFinancialExecutionWithMissingAndIncorrectMetadata() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 902);
        e.rentalCount = 2;
        authorize(e, calls);
        expectFailure(e, calls, hex"01");
        (uint128 amount, , ) = multiply.positions(address(safe));
        require(amount == 0 && safe.nonce() == 0 && yld.nextPositionId() == 1, "rental count rollback");

        calls = bytes.concat(calls, metadata(0, 0, 0));
        e.rentalCount = 1;
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        (amount, , ) = multiply.positions(address(safe));
        require(amount == 0, "open with empty metadata");

        e = order(YieldMultiply.Kind.Close);
        authorize(e, "");
        expectFailure(e, "", hex"01");
        vm.warp(yld.getPosition(1).maturity);
        e = order(YieldMultiply.Kind.Close);
        calls = bytes.concat(metadata(3, 0, 888), entry(address(yld), abi.encodeCall(yld.close, (1))));
        authorize(e, calls);
        require(multiply.execute(e, calls, hex"01") == 0, "close without metadata");
        uint256 nonce;
        (amount, , nonce) = multiply.positions(address(safe));
        require(amount == 3 && nonce == 888, "executor ignores incorrect metadata");
    }

    function testCloseAfterHighestRentalSettlesExternally() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, true, 906);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        vm.warp(yld.getPosition(2).maturity);
        yld.close(2);
        require(yld.getUsePositions(address(safe), 0, 3).length == 1, "one rental remains");
        e = order(YieldMultiply.Kind.Close);
        calls = bytes.concat(entry(address(yld), abi.encodeCall(yld.close, (1))), metadata(0, 0, 0));
        authorize(e, calls);
        require(multiply.execute(e, calls, hex"01") == 0, "settled remainder");
        require(yld.getUsePositions(address(safe), 0, 3).length == 0, "all rentals cleared");
    }

    function testUnauthorizedAndChangedContext() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 900);
        (bool ok, ) = address(multiply).call(abi.encodeCall(multiply.onMorphoFlashLoan, (900, bytes(""))));
        require(!ok, "callback origin");
        expectFailure(e, calls, hex"01");
        authorize(e, calls);
        expectFailure(e, calls, hex"00");
        ++e.deadline;
        expectFailure(e, calls, hex"01");
        --e.deadline;
        morpho.setAttack(2);
        expectFailure(e, calls, hex"01");
        morpho.setAttack(0);
        multiply.execute(e, calls, hex"01");
        expectFailure(e, calls, hex"01");
    }

    function testSafeFalseAndDeadlineAndOverflow() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 900);
        e.funding = uint256(type(uint128).max) + 1;
        expectFailure(e, calls, hex"01");
        e.funding = 100;
        authorize(e, calls);
        safe.forceFailure();
        uint256 ownerBefore = usdc.balanceOf(address(this));
        vm.expectRevert(YieldMultiply.SafeExecutionFailed.selector);
        multiply.execute(e, calls, hex"01");
        require(safe.nonce() == 0, "nonce rollback");
        require(usdc.balanceOf(address(this)) == ownerBefore, "owner funding rollback");
        require(usdc.balanceOf(address(safe)) == 0, "safe funding rollback");
        require(usdc.allowance(address(this), address(multiply)) == e.funding, "funding allowance rollback");
        vm.warp(e.deadline + 1);
        expectFailure(e, calls, hex"01");
        require(usdc.balanceOf(address(morpho)) == 100_000, "flash restored");
    }

    function testInsufficientFlashAndMinimumReturnRollback() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(false, false, 899);
        authorize(e, calls);
        expectFailure(e, calls, hex"01");
        require(yld.getUsePositions(address(safe), 0, 8).length == 0 && safe.nonce() == 0, "open rollback");
        (e, calls) = opening(true, false, 900);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 910;
        close.minimumReturn = 200;
        calls = closePump(close, 950);
        authorize(close, calls);
        expectFailure(close, calls, hex"01");
        (uint128 amount, , uint256 nonce) = multiply.positions(address(safe));
        require(amount == 100 && nonce == 1 && yld.getPosition(rentalId()).user == address(safe), "close rollback");
    }

    function testExternalSettlementAndOverwriteWithoutHistory() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 900);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        uint256 first = rentalId();
        (, , uint256 openingNonce) = multiply.positions(address(safe));
        vm.warp(yld.getPosition(first).maturity);
        yld.close(first);
        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        authorize(close, "");
        expectFailure(close, "", hex"01");
        (uint128 amount, , uint256 settledNonce) = multiply.positions(address(safe));
        require(amount == 100 && settledNonce == openingNonce && safe.nonce() == openingNonce, "settled metadata");
        (e, calls) = opening(true, false, 900);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        (, , uint256 next) = multiply.positions(address(safe));
        require(next == safe.nonce() && next == openingNonce + 1 && rentalId() > first, "overwrite");
    }

    function testDirectOpenAndZeroPayoutClose() external {
        (YieldMultiply.Execution memory e, ) = opening(true, false, 900);
        token.mint(address(safe), 905);
        usdc.mint(address(safe), 9);
        e.flashAmount = 0;
        bytes memory calls = bytes.concat(
            approval(address(token), address(yld), 900),
            entry(address(yld), abi.encodeCall(yld.use, (pump, 900, 100, e.deadline, address(0)))),
            approval(address(token), address(yld), 0),
            entry(address(usdc), abi.encodeCall(IERC20.transfer, (address(this), 1009))),
            metadata(1014, 905, e.nonce + 1)
        );
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        require(usdc.allowance(address(this), address(multiply)) == 0, "direct funding approval consumed");
        uint256 id = rentalId();
        vm.warp(yld.getPosition(id).maturity);
        e = order(YieldMultiply.Kind.Close);
        calls = bytes.concat(entry(address(yld), abi.encodeCall(yld.close, (id))), metadata(0, 0, 0));
        authorize(e, calls);
        require(multiply.execute(e, calls, hex"01") == 0, "zero payout");
        (uint128 amount, , ) = multiply.positions(address(safe));
        require(amount == 0 && token.balanceOf(address(safe)) == 5, "retained token");
    }

    function testExpiredRentalsSettleAndPayAllUSD() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(true, false, 902);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        uint256 id = rentalId();
        vm.warp(yld.getPosition(id).maturity);
        e = order(YieldMultiply.Kind.Close);
        e.minimumReturn = 5;
        calls = bytes.concat(
            entry(address(yld), abi.encodeCall(yld.close, (id))),
            swap(token, usdc, 2, 4),
            metadata(0, 0, 0)
        );
        authorize(e, calls);
        expectFailure(e, calls, hex"01");
        require(token.balanceOf(address(safe)) == 2, "atomic rollback");
        e.minimumReturn = 4;
        authorize(e, calls);
        require(multiply.execute(e, calls, hex"01") == 4, "maturity payout");
        (uint128 amount, , ) = multiply.positions(address(safe));
        require(amount == 0, "account cleared");
    }

    function expectFailure(YieldMultiply.Execution memory e, bytes memory calls, bytes memory signature) private {
        (bool ok, ) = address(multiply).call(abi.encodeCall(multiply.execute, (e, calls, signature)));
        require(!ok, "unexpected execution success");
    }
}

contract MultiplyOwnerMock {
    address private immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes memory data, bytes memory signature) external view returns (bytes4) {
        return ECDSA.recover(keccak256(data), signature) == signer ? bytes4(0x20c13b0b) : bytes4(0);
    }

    function execute(address[] calldata targets, bytes[] calldata calls) external {
        require(msg.sender == signer && targets.length == calls.length, "owner");
        for (uint256 i; i < targets.length; ++i) {
            (bool ok, bytes memory result) = targets[i].call(calls[i]);
            if (!ok)
                assembly ("memory-safe") {
                    revert(add(result, 32), mload(result))
                }
        }
    }
}
