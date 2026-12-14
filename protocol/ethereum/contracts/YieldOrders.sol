// SPDX-License-Identifier: MIT
// YOLO — Yield Orders License Onchain © yld.cx
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Multicall} from "@openzeppelin/contracts/utils/Multicall.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IYieldOrdersFlashCallback} from "./interfaces/IYieldOrdersFlashCallback.sol";
import {TickMath} from "./libraries/TickMath.sol";
import {ProductSumMath, Invariant} from "./libraries/ProductSumMath.sol";
import {Uint512} from "./libraries/Uint512.sol";
import {YieldOrdersAccounts as Accounts, YieldOrdersState} from "./libraries/YieldOrdersAccounts.sol";
import {
    UNIT,
    MAX_DURATION_DAYS,
    MAX_PRINCIPAL,
    YIELD_FEE_DIVISOR,
    TRADE_FEE_DIVISOR,
    FLASH_FEE_DIVISOR
} from "./libraries/Constants.sol";
import {YieldMath} from "./libraries/YieldMath.sol";

/// @notice yld.cx v0.5 exact-tick, fixed-term Product-Sum liquidity protocol.
contract YieldOrders is Multicall, ReentrancyGuard, YieldOrdersState {
    using SafeERC20 for IERC20;
    using Uint512 for Uint512.Value;
    address public immutable FEE_TO;

    State internal state;

    constructor(address feeTo) {
        if (feeTo == address(0) || feeTo == address(this)) {
            revert InvalidInput();
        }
        FEE_TO = feeTo;
        state.nextPositionId = 1;
    }

    function _pair(
        address a,
        address b,
        uint16 stepTicks,
        uint64 durationDays
    ) internal pure returns (uint256 id, address token0, address token1) {
        if (a == address(0) || b == address(0) || a == b) {
            revert InvalidInput();
        }
        (token0, token1) = a < b ? (a, b) : (b, a);
        id = uint256(keccak256(abi.encode(token0, token1, stepTicks, durationDays)));
    }

    function getPair(
        address a,
        address b,
        uint16 stepTicks,
        uint64 durationDays
    ) external view returns (uint256 pairId, address token0, address token1, bool exists) {
        (pairId, token0, token1) = _pair(a, b, stepTicks, durationDays);
        exists = state.pairs[pairId].exists;
    }

    function createPair(
        address a,
        address b,
        uint16 stepTicks,
        uint64 durationDays
    ) external nonReentrant returns (uint256 id) {
        if (stepTicks != TickMath.SPACING || durationDays == 0 || durationDays > MAX_DURATION_DAYS)
            revert InvalidInput();
        address token0;
        address token1;
        (id, token0, token1) = _pair(a, b, stepTicks, durationDays);
        if (state.pairs[id].exists) {
            revert AlreadyExists();
        }
        state.pairs[id] = Pair(token0, token1, stepTicks, durationDays, true, 0);
        emit PairCreated(id, token0, token1, stepTicks, durationDays);
    }

    function createTick(uint256 pairId, uint8 direction, int32 priceTick) external nonReentrant returns (uint256 id) {
        Pair storage p = state.pairs[pairId];
        if (!p.exists) {
            revert NotFound();
        }
        if (direction > 1 || !TickMath.validGridPrice(priceTick, p.stepTicks)) revert InvalidInput();
        id = TickMath.tickId(pairId, direction, priceTick);
        if (state._ticks[id].exists) {
            revert AlreadyExists();
        }
        uint160 sqrtPriceX96 = TickMath.getSqrtRatioAtTick(int24(priceTick));
        Tick storage t = state._ticks[id];
        t.pairId = pairId;
        t.direction = direction;
        t.priceTick = priceTick;
        t.priceX128 = Math.mulDiv(uint256(sqrtPriceX96), uint256(sqrtPriceX96), 1 << 64);
        t.active.P = ProductSumMath.P_PRECISION;
        t.exit.P = ProductSumMath.P_PRECISION;
        t.exists = true;
        emit TickCreated(id, pairId, direction, priceTick);
    }

    function getTick(uint256 id) external view returns (TickView memory q) {
        Tick storage t = Accounts._requireTick(state, id);
        (address asset, address quote) = Accounts._tokens(state, t);
        q = TickView(
            asset,
            quote,
            state.pairs[t.pairId].durationDays,
            t.priceX128,
            t.availableX36 / UNIT,
            t.workingSupply,
            t.settleCursor,
            t.pairId,
            t.direction,
            t.priceTick,
            t.availableX36,
            t.linkedPrincipalX36,
            Accounts._regularPrincipal(t),
            t.exitWorkingX36,
            t.totalShares
        );
    }

    function getDomain(uint256 id, DomainKind kind) external view returns (Domain memory) {
        Tick storage t = Accounts._requireTick(state, id);
        return kind == DomainKind.Active ? t.active : t.exit;
    }

    function tokenLiability(address token) public view returns (uint256 backing) {
        return Accounts.tokenLiability(state, token);
    }

    function tokenLiabilityX36(address token) external view returns (Uint512.Value memory) {
        return state._tokenLiability[token];
    }

    function collectProtocolFees(address token, uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidInput();
        (address flashToken, ) = Accounts.flashCredit();
        if (flashToken != address(0)) revert InvalidState();
        Accounts._push(IERC20(token), FEE_TO, amount);
        Accounts._checkBacking(state, token);
        emit ProtocolFeesCollected(token, amount);
    }

    function flash(address token, uint256 amount, bytes calldata data) external {
        uint256 fee = YieldMath.fee(amount, FLASH_FEE_DIVISOR);
        _flashStart(IERC20(token), amount);
        uint256 repayAmount = amount + fee;
        IYieldOrdersFlashCallback(msg.sender).onYieldOrdersFlash(token, amount, repayAmount, data);
        _flashFinish(IERC20(token), repayAmount);
        emit Flash(msg.sender, token, amount, fee);
    }

    function _flashStart(IERC20 token, uint256 amount) private nonReentrant {
        if (address(token) == address(0) || amount == 0) revert InvalidInput();
        (address flashToken, ) = Accounts.flashCredit();
        if (flashToken != address(0)) revert InvalidState();
        uint256 balance = token.balanceOf(address(this));
        if (balance < amount) revert InsufficientLiquidity();
        if (balance < Accounts.tokenLiability(state, address(token))) revert Invariant();

        Accounts.setFlashCredit(address(token), amount);
        uint256 recipientBalance = token.balanceOf(msg.sender);
        token.safeTransfer(msg.sender, amount);
        if (
            token.balanceOf(address(this)) != balance - amount ||
            token.balanceOf(msg.sender) != recipientBalance + amount
        ) revert UnsupportedToken();
    }

    function _flashFinish(IERC20 token, uint256 repayAmount) private nonReentrant {
        (address flashToken, ) = Accounts.flashCredit();
        if (flashToken != address(token)) revert InvalidState();
        uint256 balance = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), repayAmount);
        if (token.balanceOf(address(this)) != balance + repayAmount) revert UnsupportedToken();

        Accounts.setFlashCredit(address(0), 0);
        Accounts._checkBacking(state, address(token));
    }

    function getEarnPositions(
        address owner,
        uint256 offset,
        uint256 limit
    ) external view returns (ProviderRef[] memory out) {
        ProviderRef[] storage entries = state._earnRefs[owner];
        if (offset >= entries.length) return out;
        uint256 n = Math.min(limit, entries.length - offset);
        out = new ProviderRef[](n);
        for (uint256 i; i < n; ++i) out[i] = entries[offset + i];
    }
    function getUsePositions(address owner, uint256 offset, uint256 limit) external view returns (uint256[] memory) {
        return Accounts._page(state._userPositions[owner], offset, limit);
    }
    function getPosition(uint256 id) external view returns (PositionView memory) {
        Position memory p = state._positions[id];
        if (p.status != Status.ACTIVE) revert NotFound();
        return PositionView(
            p.tickId,
            p.tickSeq,
            p.user,
            p.status,
            p.assetAmount,
            p.quotePrincipal,
            p.fullTermYieldAsset,
            p.openedAt,
            p.maturity,
            p.originalAssetAmount,
            block.timestamp < p.maturity ? _repayYield(p, p.assetAmount) : 0
        );
    }
    function settle(uint256 id) external nonReentrant {
        _settleTick(id);
        Accounts._checkBackingPair(state, state._ticks[id]);
    }

    function _prepare(uint256 id, bool linked) private returns (uint256[2] memory ids) {
        if (linked) ids = Accounts._linkedTicks(state, id);
        else ids[0] = id;
        _settleTick(ids[0]);
        if (linked) _settleTick(ids[1]);
    }
    function supply(
        uint256 id,
        uint256 amount,
        bool linked,
        uint256 minOwnershipOut,
        uint256 deadline,
        address referrer
    ) external nonReentrant returns (uint256 ownershipOut) {
        if (block.timestamp > deadline) revert Expired();
        uint256[2] memory ids = _prepare(id, linked);
        return Accounts.supply(state, id, ids, amount, linked, minOwnershipOut, referrer);
    }
    function withdraw(
        uint256 id,
        uint256 amount,
        bool linked,
        uint256 minAssetOut,
        uint256 minQuoteOut,
        uint256 deadline
    ) external nonReentrant returns (uint256 assetOut, uint256 quoteOut) {
        if (block.timestamp > deadline) revert Expired();
        uint256[2] memory ids = _prepare(id, linked);
        return Accounts.withdraw(state, id, ids, amount, linked, minAssetOut, minQuoteOut);
    }
    function collect(uint256 id, bool linked) external nonReentrant returns (uint256 assetOut, uint256 quoteOut) {
        return Accounts.collect(state, id, _prepare(id, linked), linked);
    }
    function pendingSettlement(uint256 id) external view returns (bool) {
        return Accounts._pendingSettlement(state, id);
    }

    function use(
        uint256 id,
        uint256 assetAmount,
        uint256 maxFullTermYieldAsset,
        uint256 deadline,
        address referrer
    ) external nonReentrant returns (uint256 positionId) {
        return _use(id, assetAmount, maxFullTermYieldAsset, deadline, referrer);
    }

    function repay(
        uint256 positionId,
        uint256 assetAmount,
        uint256 maxYieldAsset
    ) external nonReentrant returns (uint256 assetPaid, uint256 quoteUnlocked) {
        return _repay(positionId, assetAmount, maxYieldAsset);
    }

    function swap(
        uint256 id,
        uint256 assetAmount,
        uint256 maxQuoteIn,
        uint256 minAssetOut,
        uint256 deadline,
        address referrer
    ) external nonReentrant returns (uint256 quoteIn, uint256 assetOut) {
        return _swap(id, assetAmount, maxQuoteIn, minAssetOut, deadline, referrer);
    }

    function close(uint256 positionId) external nonReentrant {
        _closeTerm(positionId);
    }

    function getEarnPosition(address owner, uint256 id, bool linked) external view returns (EarnPositionView memory) {
        return Accounts.getEarnPosition(state, owner, id, linked);
    }
    function quoteUse(
        uint256 id,
        uint256 assetAmount
    ) external view returns (uint256 quotePrincipal, uint256 fullTermYieldAsset) {
        Tick storage t = Accounts._requireTick(state, id);
        quotePrincipal = Accounts._quote(t, assetAmount);
        fullTermYieldAsset = Accounts._fullTermYield(state, t, assetAmount);
    }

    function pairs(
        uint256 id
    )
        external
        view
        returns (address token0, address token1, uint16 stepTicks, uint64 durationDays, bool exists, uint256 bitmap)
    {
        Pair storage p = state.pairs[id];
        return (p.token0, p.token1, p.stepTicks, p.durationDays, p.exists, p.bitmap);
    }

    function tickBitmap(uint256 pairId, uint8 direction, int16 word) external view returns (uint256) {
        return state.tickBitmap[pairId][direction][word];
    }

    function tickPositionId(uint256 id, uint64 seq) external view returns (uint256) {
        return state.tickPositionId[id][seq];
    }

    function scaleSums(uint256 id, uint8 kind, uint128 generation, uint128 scale) external view returns (Sums memory) {
        return state.scaleSums[id][kind][generation][scale];
    }

    function generationMeta(
        uint256 id,
        uint8 kind,
        uint128 generation
    ) external view returns (uint128 finalScale, bool finalized) {
        GenerationMeta storage m = state.generationMeta[id][kind][generation];
        return (m.finalScale, m.finalized);
    }

    function nextPositionId() external view returns (uint256) {
        return state.nextPositionId;
    }
    function _convertActive(
        uint256 id,
        Tick storage t,
        YieldMath.Conversion memory result,
        bool reserveCapacity,
        uint256 opposite
    ) private {
        uint256 regular = result.fillX36.regular;
        uint256 linked = result.fillX36.linked;
        if (regular != 0) {
            uint256 before = Accounts._regularPrincipal(t);
            uint256 proceeds = result.proceedsX36.regular;
            Accounts.settleDomain(state, id, DomainKind.Active, before, regular, 0, 0, proceeds);
        }
        t.quoteReserve = t.quoteReserve.add(Uint512.from(result.proceedsX36.regular + result.proceedsX36.exit));
        if (linked != 0) {
            Tick storage destination = state._ticks[opposite];
            uint256 proceeds = result.proceedsX36.linked;
            if (reserveCapacity) Accounts._checkCapacity(state, destination, proceeds);
            t.linkedPrincipalX36 -= linked;
            destination.linkedPrincipalX36 += proceeds;
            Accounts._setAvailable(state, destination, destination.availableX36 + proceeds);
        }
    }

    function _addUsePosition(address owner, uint256 positionId) internal {
        state._userPositions[owner].push(positionId);
        state._userPositionIndexPlusOne[positionId] = state._userPositions[owner].length;
    }

    function _removeUsePosition(address owner, uint256 positionId) internal {
        uint256 indexPlusOne = state._userPositionIndexPlusOne[positionId];
        if (indexPlusOne == 0) revert Invariant();
        uint256[] storage list = state._userPositions[owner];
        uint256 last = list[list.length - 1];
        list[indexPlusOne - 1] = last;
        state._userPositionIndexPlusOne[last] = indexPlusOne;
        list.pop();
        delete state._userPositionIndexPlusOne[positionId];
    }

    function _removePosition(uint256 positionId, Position memory p) internal {
        _removeUsePosition(p.user, positionId);
        delete state.tickPositionId[p.tickId][p.tickSeq];
        delete state._positions[positionId];
    }

    function _settleTick(uint256 id) internal {
        _settleOne(id, Accounts._requireTick(state, id));
    }

    function _settleOne(uint256 id, Tick storage t) internal {
        if (t.settleCursor == t.nextPositionSeq) {
            return;
        }
        uint256 positionId = state.tickPositionId[id][t.settleCursor];
        if (positionId == 0) {
            t.settleCursor += 1;
            return;
        }
        Position storage p = state._positions[positionId];
        if (p.status != Status.ACTIVE) revert Invariant();
        if (block.timestamp < p.maturity) {
            return;
        }
        _close(positionId, p, t);
        t.settleCursor += 1;
    }

    function _use(
        uint256 id,
        uint256 assetAmount,
        uint256 maxFullTermYieldAsset,
        uint256 deadline,
        address referrer
    ) internal returns (uint256 positionId) {
        if (assetAmount == 0) revert InvalidInput();
        Tick storage t = Accounts._requireTick(state, id);
        _settleOne(id, t);
        if (block.timestamp > deadline) {
            revert Expired();
        }
        uint256 fullYield = Accounts._fullTermYield(state, t, assetAmount);
        uint256 quotePrincipal = Accounts._quote(t, assetAmount);
        if (fullYield > maxFullTermYieldAsset) {
            revert Slippage();
        }
        uint256 maturity = Accounts._maturity(state, t);
        (uint256 opposite, bool valid) = Accounts._counterpart(state, t);
        if (valid) {
            Tick storage destination = state._ticks[opposite];
            if (
                destination.availableX36 + (destination.workingSupply + t.quoteEscrow + quotePrincipal) * UNIT >
                MAX_PRINCIPAL
            ) revert InvalidInput();
        }
        Accounts.Liabilities memory previous = Accounts._liabilities(t);
        (address assetToken, address quoteToken) = Accounts._tokens(state, t);
        Accounts._pull(IERC20(quoteToken), msg.sender, quotePrincipal);
        positionId = state.nextPositionId++;
        uint64 seq = t.nextPositionSeq++;
        state.tickPositionId[id][seq] = positionId;
        state._positions[positionId] = Position(
            id,
            seq,
            msg.sender,
            Status.ACTIVE,
            assetAmount,
            quotePrincipal,
            fullYield,
            uint64(block.timestamp),
            uint64(maturity),
            uint128(assetAmount)
        );
        _addUsePosition(msg.sender, positionId);
        Accounts._setAvailable(state, t, t.availableX36 - assetAmount * UNIT);
        t.workingSupply += assetAmount;
        t.quoteEscrow += quotePrincipal;
        Accounts._updateTickLiabilities(state, t, previous);
        Accounts._push(IERC20(assetToken), msg.sender, assetAmount);
        Accounts._checkBackingPair(state, t);
        emit UseOpened(
            positionId,
            id,
            seq,
            msg.sender,
            assetAmount,
            quotePrincipal,
            fullYield,
            block.timestamp,
            maturity,
            referrer
        );
    }

    function _repayYield(Position memory p, uint256 assetAmount) private view returns (uint256) {
        return
            YieldMath.accruedRepayYield(
                p.fullTermYieldAsset,
                assetAmount,
                p.originalAssetAmount,
                block.timestamp - p.openedAt,
                p.maturity - p.openedAt
            );
    }

    function _repay(
        uint256 positionId,
        uint256 assetAmount,
        uint256 maxYieldAsset
    ) internal returns (uint256 assetPaid, uint256 quoteUnlocked) {
        if (assetAmount == 0) revert InvalidInput();
        Position memory p = state._positions[positionId];
        if (p.status != Status.ACTIVE || block.timestamp >= p.maturity) revert InvalidState();
        if (p.user != msg.sender) revert Unauthorized();
        Tick storage t = state._ticks[p.tickId];
        bool cursorTarget = p.tickSeq == t.settleCursor;
        if (!cursorTarget) _settleOne(p.tickId, t);

        assetAmount = Math.min(assetAmount, p.assetAmount);
        RepayResult memory q;
        q.grossYieldAsset = _repayYield(p, assetAmount);
        if (q.grossYieldAsset > maxYieldAsset) revert Slippage();
        q.yieldFeeAsset = YieldMath.fee(q.grossYieldAsset, YIELD_FEE_DIVISOR);
        uint256 fill = assetAmount * UNIT;
        uint256 oldExit = t.exitWorkingX36;
        q.exitFillX36 = Math.min(fill, oldExit);
        q.fundedYieldX36 = YieldMath.yieldAllocation(
            (q.grossYieldAsset - q.yieldFeeAsset) * UNIT,
            fill,
            q.exitFillX36,
            t.linkedPrincipalX36,
            Accounts._activePrincipal(t)
        );
        YieldMath.Allocation memory yield = q.fundedYieldX36;
        Accounts.Liabilities memory previous = Accounts._liabilities(t);
        (address assetToken, address quoteToken) = Accounts._tokens(state, t);
        assetPaid = assetAmount + q.grossYieldAsset;
        quoteUnlocked = Math.mulDiv(p.quotePrincipal, assetAmount, p.assetAmount);
        Accounts._pull(IERC20(assetToken), msg.sender, assetPaid);
        if (q.exitFillX36 != 0) {
            Accounts.settleDomain(
                state,
                p.tickId,
                DomainKind.Exit,
                oldExit,
                q.exitFillX36,
                q.exitFillX36,
                yield.exit,
                0
            );
        }
        if (yield.regular != 0)
            Accounts.settleDomain(
                state,
                p.tickId,
                DomainKind.Active,
                Accounts._regularPrincipal(t),
                0,
                0,
                yield.regular,
                0
            );
        if (yield.linked != 0) {
            uint256 key = Accounts._linkedKey(state, p.tickId, t);
            t.linkedYieldSum = t.linkedYieldSum.add(
                ProductSumMath.fundingDelta(yield.linked, UNIT, state._ticks[key].totalShares)
            );
        }
        t.workingSupply -= assetAmount;
        t.exitWorkingX36 -= q.exitFillX36;
        Accounts._setAvailable(state, t, t.availableX36 + fill - q.exitFillX36);
        t.assetReserve = t.assetReserve.add(Uint512.from(q.exitFillX36 + yield.exit + yield.regular + yield.linked));
        t.quoteEscrow -= quoteUnlocked;
        Accounts._updateTickLiabilities(state, t, previous);
        uint256 remaining = p.assetAmount - assetAmount;
        if (remaining == 0) {
            _removePosition(positionId, p);
            if (cursorTarget) t.settleCursor += 1;
        } else {
            Position storage position = state._positions[positionId];
            position.assetAmount = remaining;
            position.quotePrincipal = p.quotePrincipal - quoteUnlocked;
        }
        Accounts._push(IERC20(quoteToken), msg.sender, quoteUnlocked);
        Accounts._checkBackingPair(state, t);
        emit TermRepaid(positionId, p.tickId, p.tickSeq, p.user, assetAmount, quoteUnlocked, q, remaining);
    }

    function _swap(
        uint256 id,
        uint256 assetAmount,
        uint256 maxQuoteIn,
        uint256 minAssetOut,
        uint256 deadline,
        address referrer
    ) internal returns (uint256 quoteIn, uint256 assetOut) {
        SwapResult memory q;
        if (block.timestamp > deadline) revert Expired();
        Tick storage t = Accounts._requireTick(state, id);
        _settleOne(id, t);
        if (assetAmount == 0 || assetAmount > t.availableX36 / UNIT) revert InsufficientLiquidity();
        q.quoteIn = Accounts._quote(t, assetAmount);
        q.takerFee = YieldMath.fee(assetAmount, TRADE_FEE_DIVISOR);
        q.assetOut = assetAmount - q.takerFee;
        if (q.quoteIn > maxQuoteIn || q.assetOut < minAssetOut) revert Slippage();
        if (t.swaps == type(uint64).max) revert InvalidState();
        ++t.swaps;
        uint256 fill = assetAmount * UNIT;
        q.conversion = YieldMath.quoteConversion(
            fill,
            0,
            q.quoteIn * UNIT,
            t.linkedPrincipalX36,
            Accounts._activePrincipal(t)
        );
        (address assetToken, address quoteToken) = Accounts._tokens(state, t);
        Accounts._pull(IERC20(quoteToken), msg.sender, q.quoteIn);
        bool both = q.conversion.fillX36.linked != 0;
        uint256 opposite;
        if (both) (opposite, ) = Accounts._counterpart(state, t);
        Accounts.Liabilities[2] memory previous = Accounts._snapshotLiabilities(state, t, both, opposite);
        _convertActive(id, t, q.conversion, true, opposite);
        Accounts._setAvailable(state, t, t.availableX36 - fill);
        Accounts._reconcile(state, t, both, opposite, previous);
        Accounts._push(IERC20(assetToken), msg.sender, q.assetOut);
        Accounts._checkBackingPair(state, t);
        emit Swapped(id, msg.sender, assetAmount, q, referrer);
        return (q.quoteIn, q.assetOut);
    }

    function _close(uint256 positionId, Position storage position, Tick storage t) internal {
        if (position.status != Status.ACTIVE || block.timestamp < position.maturity) revert InvalidState();
        Position memory p = position;
        uint256 fill = p.assetAmount * UNIT;
        uint256 oldExit = t.exitWorkingX36;
        uint256 exit = Math.min(fill, oldExit);
        YieldMath.Conversion memory q = YieldMath.quoteConversion(
            fill,
            exit,
            p.quotePrincipal * UNIT,
            t.linkedPrincipalX36,
            Accounts._activePrincipal(t)
        );
        bool both = q.fillX36.linked != 0;
        uint256 opposite;
        if (both) (opposite, ) = Accounts._counterpart(state, t);
        Accounts.Liabilities[2] memory previous = Accounts._snapshotLiabilities(state, t, both, opposite);
        _convertActive(p.tickId, t, q, false, opposite);
        if (exit != 0) {
            Accounts.settleDomain(state, p.tickId, DomainKind.Exit, oldExit, exit, 0, 0, q.proceedsX36.exit);
        }
        t.workingSupply -= p.assetAmount;
        t.exitWorkingX36 -= exit;
        t.quoteEscrow -= p.quotePrincipal;
        _removePosition(positionId, p);
        Accounts._reconcile(state, t, both, opposite, previous);
        Accounts._checkBackingPair(state, t);
        emit Closed(positionId, p.tickId, p.tickSeq, p.user, msg.sender, p.quotePrincipal, q);
    }
    function _closeTerm(uint256 positionId) internal {
        Position storage p = state._positions[positionId];
        if (p.status != Status.ACTIVE) {
            revert InvalidState();
        }
        Tick storage t = state._ticks[p.tickId];
        bool cursorTarget = p.tickSeq == t.settleCursor;
        if (!cursorTarget) {
            _settleOne(p.tickId, t);
        }
        _close(positionId, p, t);
        if (cursorTarget) t.settleCursor += 1;
    }
}
