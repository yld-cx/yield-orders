// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {YieldMultiply, IMultiplyMultiSend} from "../periphery/YieldMultiply.sol";
import {MockERC20, ReentrantToken} from "./MockERC20.sol";
import {ResolverMorphoMock} from "./YieldResolver.t.sol";

interface MultiplyVm {
    function warp(uint256 time) external;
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
    uint256 public nonce;
    bytes32 public approved;
    bool public fail;

    constructor(address owner_) {
        owner = owner_;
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
    mapping(address => uint160) public permitted;

    function swap(IERC20 input, MockERC20 output, uint256 pay, uint256 receive_) external {
        input.transferFrom(msg.sender, address(this), pay);
        output.mint(msg.sender, receive_);
    }

    function approve(address, address spender, uint160 amount, uint48) external {
        require(spender == address(this), "router");
        permitted[msg.sender] = amount;
    }

    function execute(bytes calldata commands, bytes[] calldata inputs, uint256) external {
        for (uint256 i; i < commands.length; ++i) {
            (address recipient, uint256 amount, uint256 limit, address[] memory path, bool payer, ) = abi.decode(
                inputs[i],
                (address, uint256, uint256, address[], bool, uint256[])
            );
            if (commands[i] == 0x09) {
                require(payer && amount <= limit && amount <= permitted[msg.sender], "exact output");
                permitted[msg.sender] -= uint160(amount);
                IERC20(path[0]).transferFrom(msg.sender, address(this), amount);
                MockERC20(path[1]).mint(recipient, amount);
            } else {
                require(commands[i] == 0x08 && !payer && amount * 2 >= limit, "prefunded swap");
                IERC20(path[0]).transfer(address(1), amount);
                MockERC20(path[1]).mint(recipient, amount * 2);
            }
        }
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
        safe = new MultiplySafeMock(address(this));
        router = new MultiplySwapMock();
        multiply = new YieldMultiply(address(yld), address(morpho), address(usdc), address(batch));
        uint256 pair = yld.createPair(address(usdc), address(token));
        uint8 direction = address(usdc) < address(token) ? 0 : 1;
        pump = yld.createTick(pair, direction, 0, 7);
        secondPump = yld.createTick(pair, direction, 1, 7);
        dump = yld.createTick(pair, 1 - direction, 0, 7);
        usdc.mint(address(this), 100_000);
        token.mint(address(this), 100_000);
        usdc.approve(address(yld), 60_000);
        token.approve(address(yld), 30_000);
        yld.supply(pump, 30_000, address(0));
        yld.supply(secondPump, 30_000, address(0));
        yld.supply(dump, 30_000, address(0));
        usdc.mint(address(morpho), 100_000);
        usdc.mint(address(multiply), 123);
        usdc.approve(address(safe), 100_000);
    }

    function order(YieldMultiply.Kind kind) private view returns (YieldMultiply.Execution memory e) {
        e.account = address(safe);
        e.owner = address(this);
        e.token = address(token);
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
        uint256 u = usdc.balanceOf(address(safe)) - (e.prefunded ? e.funding : e.recoveryUSDC);
        bytes memory funding =
            !e.prefunded && e.funding != 0
                ? entry(address(usdc), abi.encodeCall(IERC20.transferFrom, (e.owner, e.account, e.funding)))
                : bytes("");
        bytes memory packed = bytes.concat(
            entry(address(multiply), abi.encodeCall(multiply.confirmContext, (multiply.contextHash(e)))),
            funding,
            entry(
                address(multiply),
                abi.encodeCall(multiply.confirmFunding, (u + e.funding + e.flashAmount + e.recoveryUSDC))
            ),
            calls,
            approval(address(usdc), address(multiply), type(uint256).max),
            entry(address(multiply), abi.encodeCall(multiply.finish, (e, u))),
            approval(address(usdc), address(multiply), 0)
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
        YieldMultiply.Kind side,
        bool two,
        uint256 received
    ) private view returns (YieldMultiply.Execution memory e, bytes memory calls) {
        e = order(side);
        e.funding = 100;
        e.flashAmount = 900;
        bool long = side == YieldMultiply.Kind.Pump;
        bytes memory trade = bytes.concat(
            entry(address(multiply), abi.encodeCall(multiply.measureSwap, (e, false))),
            long ? swap(usdc, token, 1000, received) : swap(token, usdc, 1000, received),
            entry(address(multiply), abi.encodeCall(multiply.measureSwap, (e, true)))
        );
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
        calls = long ? bytes.concat(trade, rentals) : bytes.concat(rentals, trade);
    }

    function closePump(YieldMultiply.Execution memory e, uint256 receive_) private view returns (bytes memory) {
        uint256[] memory ids = yld.getUsePositions(address(safe), 0, 8);
        bytes[] memory repayments = new bytes[](ids.length);
        uint256 locked;
        for (uint256 i; i < ids.length; ++i) {
            repayments[i] = abi.encodeCall(yld.repay, (ids[i], 100));
            locked += yld.getPosition(ids[i]).quotePrincipal;
        }
        return
            bytes.concat(
                approval(address(usdc), address(yld), e.flashAmount),
                entry(address(yld), abi.encodeCall(yld.multicall, (repayments))),
                approval(address(usdc), address(yld), 0),
                swap(token, usdc, locked + e.recoveryToken, receive_)
            );
    }

    function testFlashOpenAcrossTicksAndPayoutAfterRepay() external {
        ReentrantToken unrelated = new ReentrantToken();
        unrelated.mint(address(safe), 51);
        (YieldMultiply.Execution memory open, bytes memory calls) = opening(YieldMultiply.Kind.Pump, true, 1800);
        authorize(open, calls);
        usdc.arm(address(multiply), abi.encodeCall(multiply.execute, (open, calls, hex"01")));
        require(multiply.execute(open, calls, hex"01") == 0, "opening payout");
        require(usdc.attempted() && !usdc.succeeded(), "reentrancy");
        (uint128 amount, uint128 size, uint256 index) = multiply.positions(address(safe));
        require(amount == 100 && size == 1000 && index == 2, "accounting");
        require(yld.getUsePositions(address(safe), 0, 8).length == 2, "multi-tick");

        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 910;
        close.minimumReturn = 200;
        close.recoveryToken = token.balanceOf(address(safe));
        require(close.recoveryToken > 800, "partial Pump locking");
        usdc.mint(address(safe), 51);
        calls = closePump(close, 1200);
        authorize(close, calls);
        uint256 before = usdc.balanceOf(address(this));
        uint256 returned = multiply.execute(close, calls, hex"01");
        require(returned == usdc.balanceOf(address(this)) - before && returned > 200, "payout");
        require(usdc.balanceOf(address(safe)) == 51, "unrelated safe USDC");
        require(token.balanceOf(address(safe)) == 0, "all Pump exposure sold");
        require(unrelated.balanceOf(address(safe)) == 51, "unrelated ERC20");
        require(usdc.balanceOf(address(multiply)) == 123, "executor balance");
        require(usdc.balanceOf(address(morpho)) == 100_000, "flash exact");
        require(usdc.allowance(address(multiply), address(morpho)) == 0, "flash approval");
        require(usdc.allowance(address(safe), address(multiply)) == 0, "safe approval");
        (amount, size, index) = multiply.positions(address(safe));
        require(amount == 0 && size == 0 && index == 0, "clear accounting");
    }

    function testDumpReserveAndLosingClose() external {
        (YieldMultiply.Execution memory open, bytes memory calls) = opening(YieldMultiply.Kind.Dump, false, 980);
        authorize(open, calls);
        multiply.execute(open, calls, hex"01");
        (uint128 amount, uint128 size, uint256 index) = multiply.positions(address(safe));
        require(amount == 100 && size == 980 && index == 1 && usdc.balanceOf(address(safe)) == 80, "dump accounting");
        usdc.mint(address(safe), 51);
        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 940;
        close.recoveryUSDC = 80;
        close.minimumReturn = 59;
        calls = bytes.concat(
            swap(usdc, token, 1020, 1001),
            approval(address(token), address(yld), 1001),
            entry(address(yld), abi.encodeCall(yld.repay, (index, 1))),
            approval(address(token), address(yld), 0)
        );
        authorize(close, calls);
        require(multiply.execute(close, calls, hex"01") == 60, "losing close");
        require(usdc.balanceOf(address(safe)) == 51, "unrelated USDC");
    }

    function testDumpSwapsVariableSurplusBeforePayout() external {
        (YieldMultiply.Execution memory open, bytes memory calls) = opening(YieldMultiply.Kind.Dump, false, 980);
        authorize(open, calls);
        multiply.execute(open, calls, hex"01");
        (, , uint256 index) = multiply.positions(address(safe));
        token.mint(address(router), 51);
        uint256 routerBalance = token.balanceOf(address(router));
        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 940;
        close.recoveryUSDC = 80;
        close.minimumReturn = 658;
        address[] memory path = new address[](2);
        path[0] = address(token);
        path[1] = address(usdc);
        YieldMultiply.SurplusSwap memory sale = YieldMultiply.SurplusSwap(
            address(router),
            abi.encode(path),
            new uint256[](0),
            350,
            700,
            false
        );
        calls = bytes.concat(
            swap(usdc, token, 1020, 1300),
            approval(address(token), address(yld), 1001),
            entry(address(yld), abi.encodeCall(yld.repay, (index, 1))),
            approval(address(token), address(yld), 0),
            approval(address(token), address(multiply), 350),
            entry(address(multiply), abi.encodeCall(multiply.sellSurplus, (close, sale))),
            approval(address(token), address(multiply), 0)
        );
        authorize(close, calls);
        require(multiply.execute(close, calls, hex"01") == 658, "surplus included in payout");
        require(token.balanceOf(address(router)) == routerBalance, "router inventory preserved");
        require(token.balanceOf(address(safe)) == 0, "safe ready to reuse");
    }

    function testDumpBuysOnlyActualRepaymentAcrossQuotedLegs() external {
        (YieldMultiply.Execution memory open, bytes memory calls) = opening(YieldMultiply.Kind.Dump, false, 980);
        authorize(open, calls);
        multiply.execute(open, calls, hex"01");
        (, , uint256 index) = multiply.positions(address(safe));
        YieldOrders.Position memory rental = yld.getPosition(index);
        vm.warp(rental.openedAt + 3 days);

        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 1_040 - 80;
        close.recoveryUSDC = 80;
        address[] memory path = new address[](2);
        path[0] = address(usdc);
        path[1] = address(token);
        YieldMultiply.RepaymentLeg[] memory legs = new YieldMultiply.RepaymentLeg[](2);
        legs[0] = YieldMultiply.RepaymentLeg(abi.encode(path), new uint256[](0), 500, 500, false);
        legs[1] = YieldMultiply.RepaymentLeg(abi.encode(path), new uint256[](0), 540, 540, false);
        calls = bytes.concat(
            approval(address(usdc), address(multiply), 1_040),
            entry(
                address(multiply),
                abi.encodeCall(multiply.buyRepayment, (close, address(router), address(router), legs))
            ),
            approval(address(usdc), address(multiply), 0),
            approval(address(token), address(yld), 1_040),
            entry(address(yld), abi.encodeCall(yld.repay, (index, 40))),
            approval(address(token), address(yld), 0)
        );
        authorize(close, calls);
        uint256 payout = multiply.execute(close, calls, hex"01");
        require(payout > 40 && payout < 80, "used actual accrued repayment");
        require(token.balanceOf(address(safe)) == 0, "no repayment surplus");
        require(usdc.balanceOf(address(multiply)) == 123, "executor principal");
        require(usdc.allowance(address(multiply), address(router)) == 0, "executor approval restored");
        require(router.permitted(address(multiply)) == 0, "permit cleared");
    }

    function testCloseRejectsUnconvertedToken() external {
        (YieldMultiply.Execution memory open, bytes memory calls) = opening(YieldMultiply.Kind.Pump, false, 901);
        authorize(open, calls);
        multiply.execute(open, calls, hex"01");
        (, , uint256 index) = multiply.positions(address(safe));
        vm.warp(yld.getPosition(index).maturity);
        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.recoveryToken = 1;
        calls = entry(address(yld), abi.encodeCall(yld.close, (index)));
        authorize(close, calls);
        expectFailure(close, calls, hex"01");
        require(yld.getPosition(index).user == address(safe), "failed Close leaves rental intact");
        require(token.balanceOf(address(safe)) == 1, "failed Close leaves proceeds intact");
    }

    function testUnauthorizedAndChangedContext() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(YieldMultiply.Kind.Pump, false, 900);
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
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(YieldMultiply.Kind.Pump, false, 900);
        e.funding = uint256(type(uint128).max) + 1;
        expectFailure(e, calls, hex"01");
        e.funding = 100;
        authorize(e, calls);
        safe.forceFailure();
        expectFailure(e, calls, hex"01");
        require(safe.nonce() == 0, "nonce rollback");
        vm.warp(e.deadline + 1);
        expectFailure(e, calls, hex"01");
        require(usdc.balanceOf(address(morpho)) == 100_000, "flash restored");
    }

    function testInsufficientFlashAndMinimumReturnRollback() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(YieldMultiply.Kind.Dump, false, 899);
        authorize(e, calls);
        expectFailure(e, calls, hex"01");
        require(yld.getUsePositions(address(safe), 0, 8).length == 0 && safe.nonce() == 0, "open rollback");
        (e, calls) = opening(YieldMultiply.Kind.Pump, false, 900);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 910;
        close.minimumReturn = 200;
        calls = closePump(close, 950);
        authorize(close, calls);
        expectFailure(close, calls, hex"01");
        (uint128 amount, , uint256 index) = multiply.positions(address(safe));
        require(amount == 100 && index == 1 && yld.getPosition(index).user == address(safe), "close rollback");
    }

    function testExternalSettlementAndOverwriteWithoutHistory() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(YieldMultiply.Kind.Pump, false, 900);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        (, , uint256 first) = multiply.positions(address(safe));
        vm.warp(yld.getPosition(first).maturity);
        yld.close(first);
        (uint128 amount, , ) = multiply.positions(address(safe));
        require(amount == 100, "stale accounting survives");
        (e, calls) = opening(YieldMultiply.Kind.Pump, false, 900);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        (, , uint256 next) = multiply.positions(address(safe));
        require(next > first && yld.getPosition(next).user == address(safe), "overwrite");
    }

    function testPrefundedExecution() external {
        usdc.transfer(address(safe), 100);
        (YieldMultiply.Execution memory e, ) = opening(YieldMultiply.Kind.Pump, false, 900);
        e.prefunded = true;
        bytes memory calls = bytes.concat(
            entry(address(multiply), abi.encodeCall(multiply.measureSwap, (e, false))),
            swap(usdc, token, 1000, 900),
            entry(address(multiply), abi.encodeCall(multiply.measureSwap, (e, true))),
            approval(address(token), address(yld), 900),
            entry(address(yld), abi.encodeCall(yld.use, (pump, 900, 100, e.deadline, address(0)))),
            approval(address(token), address(yld), 0)
        );
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        (uint128 amount, , ) = multiply.positions(address(safe));
        require(amount == 100, "prefunding");
    }

    function testManualPositionAccountRentalInvalidatesIndex() external {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(YieldMultiply.Kind.Pump, false, 900);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");

        token.mint(address(safe), 100);
        safe.direct(address(token), abi.encodeCall(IERC20.approve, (address(yld), 100)));
        safe.direct(address(yld), abi.encodeCall(yld.use, (pump, 100, 100, e.deadline, address(0))));
        require(yld.getUsePositions(address(safe), 0, 8).length == 2, "manual rental");

        YieldMultiply.Execution memory close = order(YieldMultiply.Kind.Close);
        close.flashAmount = 1100;
        calls = closePump(close, 1200);
        authorize(close, calls);
        expectFailure(close, calls, hex"01");
    }

    function testMatureClosePaysResidualsAtomically() external {
        _matureClose(false);
    }

    function testCloseAfterExternalSettlementPaysResiduals() external {
        _matureClose(true);
    }

    function _matureClose(bool settleExternally) private {
        (YieldMultiply.Execution memory e, bytes memory calls) = opening(YieldMultiply.Kind.Pump, false, 902);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
        (, , uint256 index) = multiply.positions(address(safe));
        vm.warp(yld.getPosition(index).maturity);
        if (settleExternally) yld.close(index);

        e = order(YieldMultiply.Kind.Close);
        e.recoveryToken = 2;
        e.minimumReturn = 5;
        calls = swap(token, usdc, 2, 4);
        if (!settleExternally) calls = bytes.concat(entry(address(yld), abi.encodeCall(yld.close, (index))), calls);
        authorize(e, calls);
        expectFailure(e, calls, hex"01");
        (uint128 committed, , ) = multiply.positions(address(safe));
        require(committed == 100 && token.balanceOf(address(safe)) == 2, "atomic rollback");

        e.minimumReturn = 4;
        authorize(e, calls);
        require(multiply.execute(e, calls, hex"01") == 4, "maturity payout");
        require(yld.getUsePositions(address(safe), 0, 8).length == 0, "rentals settled");
        (committed, , ) = multiply.positions(address(safe));
        require(committed == 0, "account cleared");
        require(token.balanceOf(address(safe)) == 0 && usdc.balanceOf(address(safe)) == 0, "ready to reuse");
        require(token.allowance(address(safe), address(multiply)) == 0, "TOKEN approval cleanup");

        (e, calls) = opening(YieldMultiply.Kind.Pump, false, 900);
        authorize(e, calls);
        multiply.execute(e, calls, hex"01");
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
