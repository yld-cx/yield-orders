// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {YieldMath} from "../libraries/YieldMath.sol";

interface IMultiplyMorpho {
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
}

interface IMultiplySafe {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
    function nonce() external view returns (uint256);
    function execTransaction(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address payable refundReceiver,
        bytes calldata signatures
    ) external returns (bool);
}

interface IMultiplyMultiSend {
    function multiSend(bytes calldata transactions) external payable;
}

interface IMultiplyRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

interface IMultiplyPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// @notice Executes single-owner Safe transactions bound to a specific Multiply operation.
contract YieldMultiply {
    using SafeERC20 for IERC20;

    enum Kind {
        Pump,
        Dump,
        Close
    }

    struct MultiplyPosition {
        uint128 amount;
        uint128 size;
        uint256 index;
    }

    struct Execution {
        address account;
        address owner;
        address token;
        uint256 nonce;
        uint256 deadline;
        uint256 flashAmount;
        uint256 funding;
        uint256 minimumReturn;
        uint256 recoveryUSDC;
        uint256 recoveryToken;
        Kind kind;
        bool prefunded;
    }

    struct Context {
        Execution order;
        bytes transactions;
        bytes signature;
        uint256 executorBaseline;
        uint256 usdcBaseline;
    }

    struct RepaymentLeg {
        bytes path;
        uint256[] hopFloors;
        uint256 amountOut;
        uint256 maximumIn;
        bool v3;
    }

    struct SurplusSwap {
        address router;
        bytes path;
        uint256[] hopFloors;
        uint256 quotedAmount;
        uint256 minimumOut;
        bool v3;
    }

    error InvalidExecution();
    error Unauthorized();
    error BalanceInvariant();
    error SafeExecutionFailed();
    error MinimumReturn();

    event Opened(address indexed account, uint256 amount, uint256 size, uint256 index);
    event Paid(address indexed account, address indexed owner, uint256 amount);

    uint256 public constant MAX_RENTALS = 8;
    uint256 private constant TERM = 7 days;
    YieldOrders public immutable YLD;
    address public immutable MORPHO;
    IERC20 public immutable USDC;
    address public immutable MULTISEND;

    mapping(address => MultiplyPosition) public positions;

    // 0 idle, 1 awaiting Morpho, 2 executing Safe, 3 finished Safe, 4 awaiting collection.
    uint256 private transient phase;
    bytes32 private transient callbackHash;
    bytes32 private transient activeContext;
    address private transient activeAccount;
    uint256 private transient checkpoint;
    uint256 private transient swapUSDC;
    uint256 private transient swapToken;
    uint256 private transient openingSize;
    uint256 private transient openingToken;
    uint256 private transient payout;

    constructor(address yld, address morpho, address usdc, address multiSend) {
        if (yld.code.length == 0 || morpho.code.length == 0 || usdc.code.length == 0 || multiSend.code.length == 0)
            revert InvalidExecution();
        YLD = YieldOrders(yld);
        MORPHO = morpho;
        USDC = IERC20(usdc);
        MULTISEND = multiSend;
    }

    /// The Safe signs the exact MultiSend bytes, including this hash in the first call.
    function contextHash(Execution calldata order) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), address(USDC), order));
    }

    function execute(
        Execution calldata order,
        bytes calldata transactions,
        bytes calldata signature
    ) external returns (uint256 returnAmount) {
        if (phase != 0) revert Unauthorized();
        if (
            order.account == address(this) ||
            order.owner == order.account ||
            order.owner == address(this) ||
            order.token == address(USDC) ||
            order.token.code.length == 0 ||
            block.timestamp > order.deadline ||
            transactions.length > 32_768
        ) revert InvalidExecution();
        phase = 2;
        IMultiplySafe safe = IMultiplySafe(order.account);
        address[] memory owners = safe.getOwners();
        if (owners.length != 1 || owners[0] != order.owner || safe.getThreshold() != 1 || safe.nonce() != order.nonce)
            revert Unauthorized();

        bool opening = _opening(order.kind);
        uint256[] memory ids = _rentalIds(order.account);
        uint256 accountUSDC = USDC.balanceOf(order.account);
        uint256 accountToken = IERC20(order.token).balanceOf(order.account);
        if (opening) {
            if (
                ids.length != 0 ||
                order.funding == 0 ||
                order.funding > type(uint128).max ||
                order.recoveryUSDC != 0 ||
                order.recoveryToken != 0 ||
                order.minimumReturn != 0 ||
                accountToken != 0 ||
                accountUSDC != (order.prefunded ? order.funding : 0)
            ) revert InvalidExecution();
        } else {
            MultiplyPosition memory position = positions[order.account];
            if (
                order.funding != 0 ||
                order.prefunded ||
                position.amount == 0 ||
                position.size == 0 ||
                order.recoveryUSDC > accountUSDC ||
                order.recoveryToken != accountToken
            ) revert InvalidExecution();
            if (ids.length != 0) {
                (uint256 latest, uint256 reserve) = _validateRentals(order, ids, false);
                if (position.index != latest || order.recoveryUSDC != (reserve < accountUSDC ? reserve : accountUSDC))
                    revert InvalidExecution();
            } else if (order.flashAmount != 0 || order.recoveryUSDC != accountUSDC) {
                revert InvalidExecution();
            }
        }

        Context memory context = Context({
            order: order,
            transactions: transactions,
            signature: signature,
            executorBaseline: USDC.balanceOf(address(this)),
            usdcBaseline: accountUSDC - (order.prefunded ? order.funding : order.recoveryUSDC)
        });
        activeAccount = order.account;
        activeContext = contextHash(order);
        if (order.flashAmount == 0) {
            _executeSafe(context);
        } else {
            bytes memory data = abi.encode(context);
            callbackHash = keccak256(data);
            phase = 1;
            IMultiplyMorpho(MORPHO).flashLoan(address(USDC), order.flashAmount, data);
            if (phase != 4) revert Unauthorized();
            USDC.forceApprove(MORPHO, 0);
        }
        if (USDC.balanceOf(address(this)) != context.executorBaseline) revert BalanceInvariant();
        returnAmount = payout;
        delete payout;
        delete activeAccount;
        delete activeContext;
        delete callbackHash;
        delete checkpoint;
        delete swapUSDC;
        delete swapToken;
        delete openingSize;
        delete openingToken;
        phase = 0;
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        if (msg.sender != MORPHO || phase != 1 || callbackHash != keccak256(data)) revert Unauthorized();
        Context memory c = abi.decode(data, (Context));
        if (assets != c.order.flashAmount || USDC.balanceOf(address(this)) != c.executorBaseline + assets)
            revert BalanceInvariant();
        phase = 2;
        USDC.safeTransfer(c.order.account, assets);
        _executeSafe(c);
        if (USDC.balanceOf(address(this)) != c.executorBaseline + assets) revert BalanceInvariant();
        USDC.forceApprove(MORPHO, assets);
        phase = 4;
    }

    /// This call is automatically prepended to the Safe transaction.
    function confirmContext(bytes32 hash) external {
        if (phase != 2 || msg.sender != activeAccount || hash != activeContext || checkpoint != 0)
            revert Unauthorized();
        checkpoint = 1;
    }

    /// The two calls surround the opening swap and measure its actual token deltas.
    function measureSwap(Execution calldata order, bool afterSwap) external {
        if (phase != 2 || msg.sender != activeAccount || contextHash(order) != activeContext || !_opening(order.kind))
            revert Unauthorized();
        uint256 usdc = USDC.balanceOf(msg.sender);
        uint256 token = IERC20(order.token).balanceOf(msg.sender);
        if (!afterSwap && checkpoint == 1) {
            swapUSDC = usdc;
            swapToken = token;
            checkpoint = 2;
        } else if (afterSwap && checkpoint == 2) {
            openingSize = order.kind == Kind.Pump ? swapUSDC - usdc : usdc - swapUSDC;
            openingToken = order.kind == Kind.Pump ? token - swapToken : swapToken - token;
            checkpoint = 3;
        } else revert InvalidExecution();
    }

    function _call(address target, bytes memory data) private pure returns (bytes memory) {
        return abi.encodePacked(uint8(0), target, uint256(0), uint256(data.length), data);
    }

    function _executeSafe(Context memory c) private {
        Execution memory order = c.order;
        bool opening = _opening(order.kind);
        bytes memory funding;
        if (opening && !order.prefunded) {
            funding = _call(
                address(USDC),
                abi.encodeCall(IERC20.transferFrom, (order.owner, order.account, order.funding))
            );
        }
        bytes memory transactions = bytes.concat(
            _call(address(this), abi.encodeCall(this.confirmContext, (activeContext))),
            funding,
            _call(
                address(this),
                abi.encodeCall(
                    this.confirmFunding,
                    (c.usdcBaseline + order.funding + order.flashAmount + order.recoveryUSDC)
                )
            ),
            c.transactions,
            _call(address(USDC), abi.encodeCall(IERC20.approve, (address(this), type(uint256).max))),
            _call(address(this), abi.encodeCall(this.finish, (order, c.usdcBaseline))),
            _call(address(USDC), abi.encodeCall(IERC20.approve, (address(this), 0)))
        );
        if (
            !IMultiplySafe(order.account).execTransaction(
                MULTISEND,
                0,
                abi.encodeCall(IMultiplyMultiSend.multiSend, (transactions)),
                1,
                0,
                0,
                0,
                address(0),
                payable(address(0)),
                c.signature
            )
        ) revert SafeExecutionFailed();
        if (
            phase != 3 ||
            USDC.allowance(order.account, address(this)) != 0 ||
            (!opening && IERC20(order.token).allowance(order.account, address(this)) != 0) ||
            IMultiplySafe(order.account).nonce() != order.nonce + 1
        ) revert BalanceInvariant();
    }

    // The expected balance is signed inside MultiSend. A changed baseline invalidates authorization.
    function confirmFunding(uint256 expected) external view {
        if (phase != 2 || msg.sender != activeAccount || checkpoint != 1) revert Unauthorized();
        if (USDC.balanceOf(msg.sender) != expected) revert BalanceInvariant();
    }

    function _checkClosingCall(Execution calldata order) private view {
        if (
            phase != 2 ||
            msg.sender != activeAccount ||
            contextHash(order) != activeContext ||
            order.kind != Kind.Close ||
            checkpoint != 1
        ) revert Unauthorized();
    }

    /// Buy the exact shortfall at execution time using the signed routes and spending limits.
    function buyRepayment(
        Execution calldata order,
        address router,
        address permit2,
        RepaymentLeg[] calldata legs
    ) external {
        _checkClosingCall(order);
        uint256 debt;
        uint256[] memory ids = _rentalIds(order.account);
        for (uint256 i; i < ids.length; ++i) {
            YieldOrders.Position memory p = YLD.getPosition(ids[i]);
            if (p.maturity <= block.timestamp) continue;
            if (YLD.getTick(p.tickId).asset != order.token) revert InvalidExecution();
            debt +=
                p.assetAmount +
                YieldMath.accruedRepayYield(
                    p.fullTermYieldAsset,
                    block.timestamp - p.openedAt,
                    p.maturity - p.openedAt
                );
        }
        IERC20 token = IERC20(order.token);
        uint256 tokenBefore = token.balanceOf(order.account);
        if (tokenBefore >= debt) return;
        uint256 shortfall = debt - tokenBefore;

        uint256 capacity;
        uint256 maximumIn;
        uint256 count;
        while (capacity < shortfall && count < legs.length) {
            capacity += legs[count].amountOut;
            maximumIn += legs[count].maximumIn;
            ++count;
        }
        if (capacity < shortfall || maximumIn == 0 || maximumIn > type(uint160).max) revert InvalidExecution();
        bytes memory commands = new bytes(count);
        bytes[] memory inputs = new bytes[](count);
        uint256 remaining = shortfall;
        for (uint256 i; i < count; ++i) {
            RepaymentLeg calldata leg = legs[i];
            uint256 amountOut = remaining < leg.amountOut ? remaining : leg.amountOut;
            commands[i] = leg.v3 ? bytes1(0x01) : bytes1(0x09);
            inputs[i] =
                leg.v3
                    ? abi.encode(order.account, amountOut, leg.maximumIn, leg.path, true, leg.hopFloors)
                    : abi.encode(
                        order.account,
                        amountOut,
                        leg.maximumIn,
                        abi.decode(leg.path, (address[])),
                        true,
                        leg.hopFloors
                    );
            remaining -= amountOut;
        }

        uint256 baseline = USDC.balanceOf(address(this));
        USDC.safeTransferFrom(order.account, address(this), maximumIn);
        if (USDC.balanceOf(address(this)) != baseline + maximumIn) revert BalanceInvariant();
        USDC.forceApprove(permit2, maximumIn);
        IMultiplyPermit2(permit2).approve(address(USDC), router, uint160(maximumIn), uint48(block.timestamp));
        IMultiplyRouter(router).execute(commands, inputs, order.deadline);
        IMultiplyPermit2(permit2).approve(address(USDC), router, 0, 0);
        USDC.forceApprove(permit2, 0);
        uint256 unused = USDC.balanceOf(address(this)) - baseline;
        if (unused > maximumIn || token.balanceOf(order.account) != debt) revert BalanceInvariant();
        if (unused != 0) USDC.safeTransfer(order.account, unused);
    }

    /// Sell the exact-input fallback's variable surplus after all repayments.
    function sellSurplus(Execution calldata order, SurplusSwap calldata swap) external {
        _checkClosingCall(order);
        IERC20 token = IERC20(order.token);
        uint256 amount = token.balanceOf(order.account);
        if (amount == 0) return;
        if (amount > swap.quotedAmount || swap.minimumOut == 0 || _rentalIds(order.account).length != 0)
            revert InvalidExecution();
        uint256 minimum = (swap.minimumOut * amount) / swap.quotedAmount;
        if (minimum == 0) minimum = 1;
        uint256 routerBaseline = token.balanceOf(swap.router);
        token.safeTransferFrom(order.account, swap.router, amount);
        if (token.balanceOf(swap.router) != routerBaseline + amount) revert BalanceInvariant();
        uint256 beforeUSDC = USDC.balanceOf(order.account);
        bytes[] memory inputs = new bytes[](1);
        inputs[0] =
            swap.v3
                ? abi.encode(order.account, amount, minimum, swap.path, false, swap.hopFloors)
                : abi.encode(order.account, amount, minimum, abi.decode(swap.path, (address[])), false, swap.hopFloors);
        IMultiplyRouter(swap.router).execute(abi.encodePacked(swap.v3 ? uint8(0) : uint8(8)), inputs, order.deadline);
        if (USDC.balanceOf(order.account) < beforeUSDC + minimum || token.balanceOf(swap.router) != routerBaseline)
            revert BalanceInvariant();
    }

    function finish(Execution calldata order, uint256 usdcBaseline) external {
        if (phase != 2 || msg.sender != activeAccount || contextHash(order) != activeContext) revert Unauthorized();
        phase = 3;
        IERC20 token = IERC20(order.token);
        uint256 available = USDC.balanceOf(order.account) - usdcBaseline - order.flashAmount;
        uint256[] memory ids = _rentalIds(order.account);
        if (_opening(order.kind)) {
            if (checkpoint != 3 || openingSize == 0 || openingSize > type(uint128).max) revert InvalidExecution();
            (uint256 index, uint256 reserve) = _validateRentals(order, ids, true);
            if (available != reserve) revert BalanceInvariant();
            positions[order.account] = MultiplyPosition(uint128(order.funding), uint128(openingSize), index);
            emit Opened(order.account, order.funding, openingSize, index);
            usdcBaseline += reserve;
            available = 0;
        } else {
            if (checkpoint != 1 || ids.length != 0 || token.balanceOf(order.account) != 0) revert InvalidExecution();
        }
        if (order.flashAmount != 0) USDC.safeTransferFrom(order.account, address(this), order.flashAmount);
        if (available < order.minimumReturn) revert MinimumReturn();
        if (available != 0) {
            uint256 before = USDC.balanceOf(order.owner);
            USDC.safeTransferFrom(order.account, order.owner, available);
            if (USDC.balanceOf(order.owner) != before + available) revert BalanceInvariant();
        }
        if (USDC.balanceOf(order.account) != usdcBaseline) revert BalanceInvariant();
        if (!_opening(order.kind)) delete positions[order.account];
        payout = available;
        emit Paid(order.account, order.owner, available);
    }

    function _opening(Kind kind) private pure returns (bool) {
        return kind == Kind.Pump || kind == Kind.Dump;
    }

    function _rentalIds(address account) private view returns (uint256[] memory ids) {
        ids = YLD.getUsePositions(account, 0, MAX_RENTALS + 1);
        if (ids.length > MAX_RENTALS) revert InvalidExecution();
    }

    function _validateRentals(
        Execution calldata order,
        uint256[] memory ids,
        bool opening
    ) private view returns (uint256 latest, uint256 reserve) {
        bool pump = order.kind == Kind.Pump;
        uint256 exposure;
        uint256 rentalUSDC;
        bool matured;
        for (uint256 i; i < ids.length; ++i) {
            uint256 id = ids[i];
            YieldOrders.Position memory p = YLD.getPosition(id);
            YieldOrders.TickView memory t = YLD.getTick(p.tickId);
            if (i == 0 && !opening) pump = t.asset == address(USDC);
            if (
                p.user != order.account ||
                p.status != YieldOrders.Status.ACTIVE ||
                t.asset != (pump ? address(USDC) : order.token) ||
                t.quote != (pump ? order.token : address(USDC)) ||
                p.maturity - p.openedAt != TERM ||
                (opening && p.openedAt != block.timestamp)
            ) revert InvalidExecution();
            if (id > latest) latest = id;
            exposure += pump ? p.quotePrincipal : p.assetAmount;
            rentalUSDC += pump ? p.assetAmount : p.quotePrincipal;
            matured = matured || p.maturity <= block.timestamp;
        }
        if (latest == 0) revert InvalidExecution();
        if (opening && (pump ? exposure > openingToken : exposure != openingToken)) revert InvalidExecution();
        MultiplyPosition memory stored = positions[order.account];
        uint256 amount = opening ? order.funding : stored.amount;
        uint256 size = opening ? openingSize : stored.size;
        uint256 inflows = amount + (pump ? rentalUSDC : size);
        uint256 outflows = pump ? size : rentalUSDC;
        if (inflows >= outflows) reserve = inflows - outflows;
        else if (!matured) revert BalanceInvariant();
    }
}
