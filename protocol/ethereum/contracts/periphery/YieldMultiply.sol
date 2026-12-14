// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PeripheryDependencies as Dependencies} from "./Dependencies.sol";
import {YieldOrders} from "../YieldOrders.sol";

interface IMultiplyMorpho {
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
}

interface IMultiplySafe {
    function masterCopy() external view returns (address);
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
    function nonce() external view returns (uint256);
    function getModulesPaginated(address start, uint256 size) external view returns (address[] memory, address);
    function getStorageAt(uint256 offset, uint256 length) external view returns (bytes memory);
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

/// @notice Executes a user-authorized Position Account strategy and accounts for its USD proceeds.
abstract contract YieldMultiplyBase {
    using SafeERC20 for IERC20;

    enum Kind {
        Open,
        Close
    }

    /// @dev Position metadata by the owning account.
    struct MultiplyPosition {
        /// Initial committed capital in raw USD token units.
        uint128 amount;
        /// Initial exposure in raw USD token units.
        uint128 size;
        /// Position Account nonce after the opening transaction.
        uint256 nonce;
    }

    struct Execution {
        address account;
        address owner;
        uint256 nonce;
        uint256 deadline;
        uint256 flashAmount;
        uint256 funding;
        uint256 minimumReturn;
        uint16 rentalCount;
        Kind kind;
    }

    struct Context {
        Execution order;
        bytes transactions;
        bytes signature;
        uint256 executorBaseline;
        uint256 fundedBalance;
    }

    error InvalidExecution();
    error Unauthorized();
    error BalanceInvariant();
    error SafeExecutionFailed();
    error MinimumReturn();

    event Paid(address indexed account, address indexed owner, uint256 amount);

    address private constant SENTINEL = address(1);
    uint256 private constant GUARD_SLOT = uint256(keccak256("guard_manager.guard.address"));
    uint256 private constant FALLBACK_SLOT = uint256(keccak256("fallback_manager.handler.address"));
    YieldOrders public immutable YLD;
    address public immutable MORPHO;
    IERC20 public immutable USDC;
    address public immutable MULTISEND;
    address private immutable SAFE_SINGLETON;
    bytes32 private immutable SAFE_SINGLETON_HASH;
    bytes32 private immutable SAFE_PROXY_HASH;
    bytes32 private immutable MULTISEND_HASH;

    mapping(address => MultiplyPosition) public positions;

    // 0 idle, 1 awaiting Morpho, 2 executing Safe, 3 settled.
    uint256 private transient phase;
    bytes32 private transient authorizationHash;
    uint256 private transient payout;

    constructor(address yld, address morpho, address usd, address multiSend, address singleton, bytes32 proxyHash) {
        if (
            yld.code.length == 0 ||
            morpho.code.length == 0 ||
            usd.code.length == 0 ||
            multiSend.code.length == 0 ||
            singleton.code.length == 0 ||
            proxyHash == bytes32(0)
        ) revert InvalidExecution();
        YLD = YieldOrders(yld);
        MORPHO = morpho;
        USDC = IERC20(usd);
        MULTISEND = multiSend;
        SAFE_SINGLETON = singleton;
        SAFE_SINGLETON_HASH = singleton.codehash;
        SAFE_PROXY_HASH = proxyHash;
        MULTISEND_HASH = multiSend.codehash;
    }

    /// @notice Set the caller's position metadata. Pass all zeros to clear it.
    function setPosition(uint128 amount, uint128 size, uint256 nonce) external {
        positions[msg.sender] = MultiplyPosition(amount, size, nonce);
    }

    function contextHash(Execution calldata order) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), address(USDC), order));
    }

    function execute(
        Execution calldata order,
        bytes calldata transactions,
        bytes calldata signature
    ) external returns (uint256 returned) {
        if (phase != 0) revert Unauthorized();
        if (
            block.timestamp > order.deadline ||
            order.owner == address(this) ||
            order.owner == order.account ||
            order.owner <= SENTINEL
        ) revert InvalidExecution();
        if (order.funding != 0 && msg.sender != order.owner) revert Unauthorized();
        phase = 2;
        _verifySafe(order.account, order.owner, order.nonce);

        bool hasRentals = YLD.getUsePositions(order.account, 0, 1).length != 0;
        if (order.kind == Kind.Open) {
            if (order.rentalCount == 0 || order.minimumReturn != 0 || hasRentals) revert InvalidExecution();
        } else if (!hasRentals || order.funding != 0 || order.rentalCount != 0) {
            revert InvalidExecution();
        }

        uint256 executorBaseline = USDC.balanceOf(address(this));
        if (order.funding != 0) {
            if (USDC.allowance(order.owner, address(this)) != order.funding) revert BalanceInvariant();
            USDC.safeTransferFrom(order.owner, order.account, order.funding);
        }
        uint256 fundedBalance = USDC.balanceOf(order.account);
        Context memory context = Context(order, transactions, signature, executorBaseline, fundedBalance);
        if (order.flashAmount == 0) {
            _executeSafe(context);
        } else {
            bytes memory data = abi.encode(context);
            authorizationHash = keccak256(data);
            phase = 1;
            IMultiplyMorpho(MORPHO).flashLoan(address(USDC), order.flashAmount, data);
            USDC.forceApprove(MORPHO, 0);
        }
        if (
            phase != 3 ||
            USDC.balanceOf(address(this)) != executorBaseline ||
            (order.funding != 0 && USDC.allowance(order.owner, address(this)) != 0)
        ) revert BalanceInvariant();
        returned = payout;
        delete payout;
        delete authorizationHash;
        phase = 0;
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        if (msg.sender != MORPHO || phase != 1 || authorizationHash != keccak256(data)) revert Unauthorized();
        Context memory c = abi.decode(data, (Context));
        if (assets != c.order.flashAmount || USDC.balanceOf(address(this)) != c.executorBaseline + assets)
            revert BalanceInvariant();
        phase = 2;
        USDC.safeTransfer(c.order.account, assets);
        _executeSafe(c);
        if (USDC.balanceOf(address(this)) != c.executorBaseline + assets) revert BalanceInvariant();
        USDC.forceApprove(MORPHO, assets);
    }

    /// The signed batch can assert any balance it relies on.
    function confirmBalance(address token, uint256 expected) external view {
        if (IERC20(token).balanceOf(msg.sender) != expected) revert BalanceInvariant();
    }

    function _verifySafe(address account, address owner, uint256 nonce) private view {
        if (
            account.codehash != SAFE_PROXY_HASH ||
            SAFE_SINGLETON.codehash != SAFE_SINGLETON_HASH ||
            MULTISEND.codehash != MULTISEND_HASH
        ) revert Unauthorized();
        IMultiplySafe safe = IMultiplySafe(account);
        if (safe.masterCopy() != SAFE_SINGLETON || safe.getThreshold() != 1 || safe.nonce() != nonce)
            revert Unauthorized();
        address[] memory owners = safe.getOwners();
        (address[] memory modules, address next) = safe.getModulesPaginated(SENTINEL, 1);
        if (
            owners.length != 1 ||
            owners[0] != owner ||
            modules.length != 0 ||
            next != SENTINEL ||
            abi.decode(safe.getStorageAt(GUARD_SLOT, 1), (uint256)) != 0 ||
            abi.decode(safe.getStorageAt(FALLBACK_SLOT, 1), (uint256)) != 0
        ) revert Unauthorized();
    }

    function _call(address target, bytes memory data) private pure returns (bytes memory) {
        return abi.encodePacked(uint8(0), target, uint256(0), uint256(data.length), data);
    }

    function _executeSafe(Context memory c) private {
        Execution memory order = c.order;
        authorizationHash = keccak256(abi.encode(block.chainid, address(this), address(USDC), order));
        bytes memory approval;
        bytes memory cleanup;
        if (order.flashAmount != 0 || order.kind == Kind.Close) {
            approval = _call(address(USDC), abi.encodeCall(IERC20.approve, (address(this), type(uint256).max)));
            cleanup = _call(address(USDC), abi.encodeCall(IERC20.approve, (address(this), 0)));
        }
        bytes memory batch = bytes.concat(
            _call(
                address(this),
                abi.encodeCall(this.confirmBalance, (address(USDC), c.fundedBalance + order.flashAmount))
            ),
            c.transactions,
            approval,
            _call(address(this), abi.encodeCall(this.settle, (order))),
            cleanup
        );
        if (
            !IMultiplySafe(order.account).execTransaction(
                MULTISEND,
                0,
                abi.encodeCall(IMultiplyMultiSend.multiSend, (batch)),
                1,
                0,
                0,
                0,
                address(0),
                payable(address(0)),
                c.signature
            )
        ) revert SafeExecutionFailed();
        if (phase != 3 || USDC.allowance(order.account, address(this)) != 0) revert BalanceInvariant();
        _verifySafe(order.account, order.owner, order.nonce + 1);
    }

    function settle(Execution calldata order) external {
        if (phase != 2 || msg.sender != order.account || contextHash(order) != authorizationHash) revert Unauthorized();
        phase = 3;
        uint256 available = USDC.balanceOf(order.account);
        if (available < order.flashAmount) revert BalanceInvariant();
        if (order.flashAmount != 0) USDC.safeTransferFrom(order.account, address(this), order.flashAmount);

        if (order.kind == Kind.Open) {
            if (YLD.getUsePositions(order.account, 0, uint256(order.rentalCount) + 1).length != order.rentalCount)
                revert InvalidExecution();
            return;
        }

        if (YLD.getUsePositions(order.account, 0, 1).length != 0) revert InvalidExecution();
        available -= order.flashAmount;
        if (available < order.minimumReturn) revert MinimumReturn();
        if (available != 0) {
            uint256 before = USDC.balanceOf(order.owner);
            USDC.safeTransferFrom(order.account, order.owner, available);
            if (USDC.balanceOf(order.owner) != before + available) revert BalanceInvariant();
        }
        payout = available;
        emit Paid(order.account, order.owner, available);
    }
}

contract YieldMultiply is YieldMultiplyBase {
    constructor()
        YieldMultiplyBase(
            Dependencies.CORE,
            Dependencies.morpho(),
            Dependencies.usdToken(),
            Dependencies.MULTISEND,
            Dependencies.SINGLETON,
            Dependencies.PROXY_HASH
        )
    {}
}
