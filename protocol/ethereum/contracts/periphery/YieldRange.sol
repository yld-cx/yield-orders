// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {YieldOrders} from "../YieldOrders.sol";
import {YieldOrdersState} from "../libraries/YieldOrdersAccounts.sol";
import {TickMath} from "../libraries/TickMath.sol";
import {Uint512} from "../libraries/Uint512.sol";
import {UNIT, MAX_ACCOUNTING_AMOUNT} from "../libraries/Constants.sol";
import {IMultiplySafe as IPositionSafe, IMultiplyMultiSend as IPositionMultiSend} from "./YieldMultiply.sol";

/// @notice Executes owner-authorized weekly linked strategies held by individual Safes.
contract YieldRange {
    using SafeERC20 for IERC20;
    using Uint512 for Uint512.Value;

    enum Kind {
        Open,
        Collect,
        Close,
        Recover
    }

    struct RangePosition {
        uint128 assetAmount;
        uint128 quoteAmount;
        uint256 initialValue;
        uint256 timestamp;
        uint256 nonce;
    }

    struct Execution {
        address account;
        address owner;
        uint256 pairId;
        address asset;
        address quote;
        uint256 nonce;
        uint256 deadline;
        uint128 assetAmount;
        uint128 quoteAmount;
        uint256 initialValue;
        Kind kind;
    }

    struct Step {
        uint8 direction;
        int32 priceTick;
        uint256 amount;
        uint256 minAssetOut;
        uint256 minQuoteOut;
        bool settleOnly;
    }

    struct Clearance {
        uint256 nonce;
        uint256 offset;
        bytes32 market;
        bool complete;
    }

    error InvalidExecution();
    error Unauthorized();
    error BalanceInvariant();
    error SafeExecutionFailed();
    error ClearanceRequired();

    event Opened(
        address indexed account,
        address indexed owner,
        uint256 indexed pairId,
        address asset,
        address quote,
        uint256 lifecycleNonce,
        uint128 assetAmount,
        uint128 quoteAmount,
        uint256 initialValue
    );
    event Managed(
        address indexed account,
        address indexed owner,
        uint256 indexed pairId,
        uint256 lifecycleNonce,
        Kind kind,
        uint256 assetPaid,
        uint256 quotePaid
    );
    event Finalized(address indexed account, address indexed owner, uint256 indexed pairId, uint256 lifecycleNonce);

    uint256 public constant MAX_RANGE_TICKS = 128;
    uint256 public constant SCAN_PAGE = 32;
    uint16 private constant GRID_STEP = TickMath.SPACING;
    uint64 private constant RENTAL_DAYS = 7;
    address private constant SENTINEL = address(1);
    uint256 private constant GUARD_SLOT = uint256(keccak256("guard_manager.guard.address"));
    uint256 private constant FALLBACK_SLOT = uint256(keccak256("fallback_manager.handler.address"));

    YieldOrders public immutable YLD;
    address public immutable MULTISEND;
    address private immutable SAFE_SINGLETON;
    bytes32 private immutable SAFE_SINGLETON_HASH;
    bytes32 private immutable SAFE_PROXY_HASH;
    bytes32 private immutable MULTISEND_HASH;

    mapping(address => RangePosition) public positions;
    mapping(address => bytes32) public markets;
    mapping(address => uint256) public analyticsNonce;
    mapping(address => Clearance) public clearance;
    bytes32 private transient authorization;
    bool private transient executing;
    uint256 private transient assetPaid;
    uint256 private transient quotePaid;

    constructor(address yld, address multiSend, address singleton, bytes32 proxyHash) {
        if (yld.code.length == 0 || multiSend.code.length == 0 || singleton.code.length == 0 || proxyHash == bytes32(0))
            revert InvalidExecution();
        YLD = YieldOrders(yld);
        MULTISEND = multiSend;
        SAFE_SINGLETON = singleton;
        SAFE_SINGLETON_HASH = singleton.codehash;
        SAFE_PROXY_HASH = proxyHash;
        MULTISEND_HASH = multiSend.codehash;
    }

    function _verifySafe(address account, address owner, uint256 nonce) private view {
        if (
            owner <= SENTINEL ||
            owner == account ||
            owner == address(this) ||
            account.codehash != SAFE_PROXY_HASH ||
            SAFE_SINGLETON.codehash != SAFE_SINGLETON_HASH ||
            MULTISEND.codehash != MULTISEND_HASH
        ) revert Unauthorized();
        IPositionSafe safe = IPositionSafe(account);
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

    function marketHash(uint256 pairId, address asset, address quote) public pure returns (bytes32) {
        return keccak256(abi.encode(pairId, asset, quote));
    }

    function _market(Execution calldata order) private view returns (address token0, bytes32 market) {
        address token1;
        uint16 step;
        uint64 days_;
        bool exists;
        (token0, token1, step, days_, exists, ) = YLD.pairs(order.pairId);
        if (
            !exists ||
            step != GRID_STEP ||
            days_ != RENTAL_DAYS ||
            !((order.asset == token0 && order.quote == token1) || (order.asset == token1 && order.quote == token0))
        ) revert InvalidExecution();
        market = marketHash(order.pairId, order.asset, order.quote);
        bytes32 stored = markets[order.account];
        if (stored != bytes32(0) && stored != market) revert InvalidExecution();
    }

    function _context(Execution calldata order, bytes32 planHash) private view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), order, planHash));
    }

    function _call(address target, bytes memory data) private pure returns (bytes memory) {
        return abi.encodePacked(uint8(0), target, uint256(0), uint256(data.length), data);
    }

    function _approve(address token, address spender, uint256 amount) private pure returns (bytes memory) {
        return _call(token, abi.encodeCall(IERC20.approve, (spender, amount)));
    }

    /// @dev The signed batch can create ticks safely even if another transaction creates them first.
    function ensureLinkedTicks(uint256 pairId, uint8 direction, int32 priceTick) external {
        _ensureTick(pairId, direction, priceTick);
        _ensureTick(pairId, 1 - direction, int32(uint32(GRID_STEP)) - priceTick);
    }

    function _ensureTick(uint256 pairId, uint8 direction, int32 priceTick) private {
        try YLD.getTick(TickMath.tickId(pairId, direction, priceTick)) returns (YieldOrders.TickView memory) {
            return;
        } catch (bytes memory reason) {
            if (bytes4(reason) != YieldOrdersState.NotFound.selector) {
                assembly ("memory-safe") {
                    revert(add(reason, 32), mload(reason))
                }
            }
        }
        YLD.createTick(pairId, direction, priceTick);
    }

    /// @notice Exact MultiSend calldata to authorize at the execution nonce.
    function safeData(Execution calldata order, Step[] calldata steps) public view returns (bytes memory) {
        (address token0, ) = _market(order);
        if (steps.length > MAX_RANGE_TICKS) revert InvalidExecution();
        bool opening = order.kind == Kind.Open;
        if (opening && steps.length == 0) revert InvalidExecution();
        bytes memory batch;
        address core = address(YLD);
        if (opening) {
            batch = bytes.concat(
                _approve(order.asset, core, order.assetAmount),
                _approve(order.quote, core, order.quoteAmount)
            );
        }
        uint256 assetTotal;
        uint256 quoteTotal;
        int256 previous = type(int256).min;
        for (uint256 i; i < steps.length; ++i) {
            Step calldata step = steps[i];
            if (
                step.direction > 1 ||
                (!opening && step.direction != 0) ||
                !TickMath.validGridPrice(step.priceTick, GRID_STEP) ||
                !TickMath.validGridPrice(int32(uint32(GRID_STEP)) - step.priceTick, GRID_STEP)
            ) revert InvalidExecution();
            int256 sortKey = int256(uint256(step.direction)) * (1 << 32) + step.priceTick;
            if (sortKey <= previous) revert InvalidExecution();
            previous = sortKey;
            uint256 id = TickMath.tickId(order.pairId, step.direction, step.priceTick);
            if (opening) {
                if (
                    step.amount == 0 ||
                    step.amount > MAX_ACCOUNTING_AMOUNT ||
                    step.minAssetOut == 0 ||
                    step.minQuoteOut != 0 ||
                    step.settleOnly
                ) revert InvalidExecution();
                if ((step.direction == 0) == (order.asset == token0)) assetTotal += step.amount;
                else quoteTotal += step.amount;
                batch = bytes.concat(
                    batch,
                    _call(
                        address(this),
                        abi.encodeCall(this.ensureLinkedTicks, (order.pairId, step.direction, step.priceTick))
                    ),
                    _call(
                        core,
                        abi.encodeCall(
                            YieldOrders.supply,
                            (id, step.amount, true, step.minAssetOut, order.deadline, address(0))
                        )
                    )
                );
            } else if (order.kind == Kind.Close) {
                if (step.amount != 0 || step.settleOnly) revert InvalidExecution();
                batch = bytes.concat(
                    batch,
                    _call(
                        core,
                        abi.encodeCall(
                            YieldOrders.withdraw,
                            (id, type(uint256).max, true, step.minAssetOut, step.minQuoteOut, order.deadline)
                        )
                    )
                );
            } else {
                if (step.amount != 0 || step.minAssetOut != 0 || step.minQuoteOut != 0) revert InvalidExecution();
                if (step.settleOnly) {
                    uint256 opposite = TickMath.tickId(order.pairId, 1, int32(uint32(GRID_STEP)) - step.priceTick);
                    batch = bytes.concat(
                        batch,
                        _call(core, abi.encodeCall(YieldOrders.settle, (id))),
                        _call(core, abi.encodeCall(YieldOrders.settle, (opposite)))
                    );
                } else {
                    batch = bytes.concat(batch, _call(core, abi.encodeCall(YieldOrders.collect, (id, true))));
                }
            }
        }
        if (opening) {
            if (assetTotal != order.assetAmount || quoteTotal != order.quoteAmount) revert InvalidExecution();
            batch = bytes.concat(batch, _approve(order.asset, core, 0), _approve(order.quote, core, 0));
        } else {
            if (
                order.assetAmount != 0 ||
                order.quoteAmount != 0 ||
                order.initialValue != 0 ||
                (steps.length == 0 && order.kind != Kind.Recover)
            ) revert InvalidExecution();
            batch = bytes.concat(
                batch,
                _approve(order.asset, core, 0),
                _approve(order.quote, core, 0),
                _approve(order.asset, address(this), type(uint256).max),
                _approve(order.quote, address(this), type(uint256).max)
            );
        }
        batch = bytes.concat(
            batch,
            _call(address(this), abi.encodeCall(this.settle, (order, keccak256(abi.encode(steps)))))
        );
        if (!opening) {
            batch = bytes.concat(
                batch,
                _approve(order.asset, address(this), 0),
                _approve(order.quote, address(this), 0)
            );
        }
        return abi.encodeCall(IPositionMultiSend.multiSend, (batch));
    }

    function execute(
        Execution calldata order,
        Step[] calldata steps,
        bytes calldata signature
    ) external returns (uint256 assetOut, uint256 quoteOut) {
        if (executing || msg.sender != order.owner) revert Unauthorized();
        if (block.timestamp > order.deadline) revert InvalidExecution();
        executing = true;
        _verifySafe(order.account, order.owner, order.nonce);
        (, bytes32 market) = _market(order);
        bytes memory data = safeData(order, steps);
        bool opening = order.kind == Kind.Open;
        uint256 executorAsset = IERC20(order.asset).balanceOf(address(this));
        uint256 executorQuote = IERC20(order.quote).balanceOf(address(this));
        if (opening) {
            if (positions[order.account].nonce != 0 || !_scanAtNonce(order, market, order.nonce))
                revert ClearanceRequired();
            _fund(order.asset, order.owner, order.account, order.assetAmount);
            _fund(order.quote, order.owner, order.account, order.quoteAmount);
        }
        authorization = _context(order, keccak256(abi.encode(steps)));
        if (
            !IPositionSafe(order.account).execTransaction(
                MULTISEND,
                0,
                data,
                1,
                0,
                0,
                0,
                address(0),
                payable(address(0)),
                signature
            )
        ) revert SafeExecutionFailed();
        if (authorization != bytes32(0)) revert SafeExecutionFailed();

        uint256 nonce = order.nonce + 1;
        _verifySafe(order.account, order.owner, nonce);
        _verifyBalances(order.asset, order.account);
        _verifyBalances(order.quote, order.account);
        if (
            IERC20(order.asset).balanceOf(address(this)) != executorAsset ||
            IERC20(order.quote).balanceOf(address(this)) != executorQuote
        ) revert BalanceInvariant();
        delete clearance[order.account];
        if (opening) {
            positions[order.account] = RangePosition(
                order.assetAmount,
                order.quoteAmount,
                order.initialValue,
                block.timestamp,
                nonce
            );
            markets[order.account] = market;
            analyticsNonce[order.account] = nonce;
            emit Opened(
                order.account,
                order.owner,
                order.pairId,
                order.asset,
                order.quote,
                nonce,
                order.assetAmount,
                order.quoteAmount,
                order.initialValue
            );
        } else {
            uint256 previous = analyticsNonce[order.account];
            if (order.kind == Kind.Close) analyticsNonce[order.account] = type(uint256).max;
            else if (previous != type(uint256).max) {
                analyticsNonce[order.account] = previous == order.nonce && previous != 0 ? nonce : 0;
            }
            (assetOut, quoteOut) = (assetPaid, quotePaid);
            delete assetPaid;
            delete quotePaid;
            emit Managed(
                order.account,
                order.owner,
                order.pairId,
                positions[order.account].nonce,
                order.kind,
                assetOut,
                quoteOut
            );
            _advanceClearance(order, market, nonce);
        }
        executing = false;
    }

    function _fund(address token, address owner, address account, uint256 amount) private {
        IERC20 erc20 = IERC20(token);
        if (erc20.balanceOf(account) != 0) revert BalanceInvariant();
        if (amount == 0) return;
        uint256 beforeBalance = erc20.balanceOf(owner);
        if (erc20.allowance(owner, address(this)) != amount) revert BalanceInvariant();
        erc20.safeTransferFrom(owner, account, amount);
        if (
            erc20.balanceOf(account) != amount ||
            erc20.balanceOf(owner) != beforeBalance - amount ||
            erc20.allowance(owner, address(this)) != 0
        ) revert BalanceInvariant();
    }

    function _verifyBalances(address token, address account) private view {
        IERC20 erc20 = IERC20(token);
        if (
            erc20.balanceOf(account) != 0 ||
            erc20.allowance(account, address(this)) != 0 ||
            erc20.allowance(account, address(YLD)) != 0
        ) revert BalanceInvariant();
    }

    function settle(Execution calldata order, bytes32 planHash) external {
        if (!executing || msg.sender != order.account || authorization != _context(order, planHash))
            revert Unauthorized();
        delete authorization;
        if (order.kind != Kind.Open) {
            assetPaid = _pay(order.asset, order.account, order.owner);
            quotePaid = _pay(order.quote, order.account, order.owner);
        }
    }

    function _pay(address token, address account, address owner) private returns (uint256 amount) {
        IERC20 erc20 = IERC20(token);
        amount = erc20.balanceOf(account);
        if (amount != 0) {
            uint256 beforeBalance = erc20.balanceOf(owner);
            erc20.safeTransferFrom(account, owner, amount);
            if (erc20.balanceOf(owner) != beforeBalance + amount) revert BalanceInvariant();
        }
    }

    /// @notice Advance bounded verification of a cleared account without changing its Safe nonce.
    function verifyClearance(Execution calldata order) external returns (bool) {
        if (executing || msg.sender != order.owner) revert Unauthorized();
        executing = true;
        _verifySafe(order.account, order.owner, order.nonce);
        (, bytes32 market) = _market(order);
        bool complete = _advanceClearance(order, market, order.nonce);
        executing = false;
        return complete;
    }

    function _advanceClearance(Execution calldata order, bytes32 market, uint256 nonce) private returns (bool) {
        if (
            IERC20(order.asset).balanceOf(order.account) != 0 ||
            IERC20(order.quote).balanceOf(order.account) != 0 ||
            !_scanAtNonce(order, market, nonce)
        ) return false;
        uint256 lifecycle = positions[order.account].nonce;
        if (lifecycle != 0) {
            delete positions[order.account];
            delete markets[order.account];
            delete analyticsNonce[order.account];
            emit Finalized(order.account, order.owner, order.pairId, lifecycle);
        }
        return true;
    }

    function _scanAtNonce(Execution calldata order, bytes32 market, uint256 nonce) private returns (bool) {
        Clearance storage proof = clearance[order.account];
        if (proof.nonce != nonce || proof.market != market) {
            proof.nonce = nonce;
            proof.market = market;
            proof.offset = 0;
            proof.complete = false;
        }
        if (YLD.getUsePositions(order.account, 0, 1).length != 0) return false;
        if (proof.complete) return true;
        uint256 offset = proof.offset;
        YieldOrders.ProviderRef[] memory refs = YLD.getEarnPositions(order.account, offset, SCAN_PAGE);
        for (uint256 i; i < refs.length; ++i) {
            if (
                !refs[i].linked ||
                YLD.getTick(refs[i].tickId).pairId != order.pairId ||
                !_insignificant(YLD.getEarnPosition(order.account, refs[i].tickId, true))
            ) {
                proof.offset = offset + i;
                return false;
            }
        }
        // With no shares or working principal, those references cannot earn more without a Safe transaction.
        proof.offset = offset + refs.length;
        proof.complete = refs.length < SCAN_PAGE;
        return proof.complete;
    }

    function _insignificant(YieldOrders.EarnPositionView memory position) private pure returns (bool) {
        if (position.shares != 0) return false;
        for (uint256 i; i < 2; ++i) {
            YieldOrders.EarnLeg memory leg = position.legs[i];
            if (leg.exitPrincipalX36 != 0) return false;
            Uint512.Value memory claim = leg
                .exitClaimsX36
                .asset
                .add(leg.exitClaimsX36.yield)
                .add(position.legs[1 - i].exitClaimsX36.quote)
                .add(leg.outstandingYield)
                .add(Uint512.from(leg.vestedCredit));
            if (claim.hi != 0 || claim.lo >= UNIT) return false;
        }
        return true;
    }
}
