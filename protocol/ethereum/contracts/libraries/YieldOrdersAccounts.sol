// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {UNIT, Q128, MAX_ACCOUNTING_AMOUNT, MAX_PRINCIPAL, MAX_TIMESTAMP, SECONDS_PER_DAY} from "./Constants.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "./TickMath.sol";
import {ProductSumMath, Invariant} from "./ProductSumMath.sol";
import {Uint512} from "./Uint512.sol";
import {YieldMath} from "./YieldMath.sol";

/// @dev Shared storage and log types for Core and its immutable accounting library.
abstract contract YieldOrdersState {
    error InvalidInput();
    error AlreadyExists();
    error NotFound();
    error InsufficientLiquidity();
    error Slippage();
    error Expired();
    error Unauthorized();
    error InvalidState();
    error Cooldown();
    error UnsupportedToken();

    struct Pair {
        address token0;
        address token1;
        uint16 stepTicks;
        uint64 durationDays;
        bool exists;
        uint256 bitmap;
    }
    struct Sums {
        Uint512.Value asset;
        Uint512.Value yield;
        Uint512.Value quote;
    }
    struct Domain {
        uint256 P;
        uint128 scale;
        uint128 generation;
        Sums sums;
    }
    struct GenerationMeta {
        uint128 finalScale;
        bool finalized;
    }
    enum DomainKind {
        Active,
        Exit
    }
    struct Tick {
        uint256 pairId;
        uint8 direction;
        int32 priceTick;
        bool exists;
        uint256 priceX128;
        uint256 availableX36;
        uint256 workingSupply;
        uint256 exitWorkingX36;
        uint256 linkedPrincipalX36;
        uint256 totalShares;
        Uint512.Value linkedYieldSum;
        Domain active;
        Domain exit;
        Uint512.Value assetReserve;
        Uint512.Value quoteReserve;
        uint256 quoteEscrow;
        uint64 swaps;
        uint64 nextPositionSeq;
        uint64 settleCursor;
    }
    struct Snapshot {
        uint256 principalX36;
        uint256 P;
        uint128 scale;
        uint128 generation;
        Sums sums;
    }
    struct Account {
        Snapshot snapshot;
        Sums claims;
    }
    struct ProviderPosition {
        Account active;
        Account exit;
        uint128 creditX36;
        uint256 timestamp;
    }
    struct LinkedLeg {
        Uint512.Value checkpoint;
        Uint512.Value owedX36;
        uint128 creditX36;
        uint128 sumRemainder; // Fraction of one X36 quantum carried between checkpoints.
        Account exit;
    }
    struct LinkedPosition {
        uint256 shares;
        uint256 timestamp;
        LinkedLeg[2] legs;
    }
    struct ProviderRef {
        uint256 tickId;
        bool linked;
    }
    enum Status {
        INVALID,
        ACTIVE
    }
    struct Position {
        uint256 tickId;
        uint64 tickSeq;
        address user;
        Status status;
        uint256 assetAmount;
        uint256 quotePrincipal;
        uint256 fullTermYieldAsset;
        uint64 openedAt;
        uint64 maturity;
        uint128 originalAssetAmount;
    }
    struct PositionView {
        uint256 tickId;
        uint64 tickSeq;
        address user;
        Status status;
        uint256 assetAmount;
        uint256 quotePrincipal;
        uint256 fullTermYieldAsset;
        uint64 openedAt;
        uint64 maturity;
        uint256 originalAssetAmount;
        uint256 remainingYieldAsset;
    }
    struct RepayResult {
        uint256 grossYieldAsset;
        uint256 yieldFeeAsset;
        uint256 exitFillX36;
        YieldMath.Allocation fundedYieldX36;
    }
    struct SwapResult {
        uint256 quoteIn;
        uint256 assetOut;
        uint256 takerFee;
        YieldMath.Conversion conversion;
    }
    struct EarnLeg {
        uint256 tickId;
        uint256 principalX36;
        uint256 exitPrincipalX36;
        Sums exitClaimsX36;
        Uint512.Value activeQuoteX36;
        Uint512.Value outstandingYield;
        uint128 vestedCredit;
    }
    struct EarnPositionView {
        uint256 shares;
        uint256 timestamp;
        EarnLeg[] legs;
    }
    struct TickView {
        address asset;
        address quote;
        uint64 durationDays;
        uint256 priceX128;
        uint256 availableSupply;
        uint256 workingSupply;
        uint64 settleCursor;
        uint256 pairId;
        uint8 direction;
        int32 priceTick;
        uint256 availableX36;
        uint256 linkedPrincipalX36;
        uint256 regularPrincipalX36;
        uint256 exitWorkingX36;
        uint256 totalShares;
    }
    struct State {
        mapping(uint256 => Pair) pairs;
        mapping(uint256 => mapping(uint8 => mapping(int16 => uint256))) tickBitmap;
        mapping(uint256 => Position) _positions;
        mapping(address => Uint512.Value) _tokenLiability;
        mapping(uint256 => mapping(uint8 => mapping(uint128 => mapping(uint128 => Sums)))) scaleSums;
        mapping(uint256 => mapping(uint8 => mapping(uint128 => GenerationMeta))) generationMeta;
        mapping(uint256 => mapping(uint64 => uint256)) tickPositionId;
        mapping(uint256 => Tick) _ticks;
        mapping(uint256 => mapping(address => ProviderPosition)) _providers;
        mapping(address => ProviderRef[]) _earnRefs;
        mapping(address => mapping(uint256 => mapping(bool => uint256))) _earnIndex;
        mapping(address => uint256[]) _userPositions;
        mapping(uint256 => uint256) _userPositionIndexPlusOne;
        mapping(uint256 => mapping(address => LinkedPosition)) _linkedPositions;
        uint256 nextPositionId;
    }
    event PairCreated(
        uint256 indexed pairId,
        address indexed token0,
        address indexed token1,
        uint16 stepTicks,
        uint64 durationDays
    );
    event TickCreated(uint256 indexed tickId, uint256 indexed pairId, uint8 direction, int32 priceTick);
    event Supplied(
        uint256 indexed tickId,
        address indexed owner,
        bool linked,
        uint256 assetIn,
        uint256 ownershipOut,
        address referrer
    );
    event Withdrawn(
        uint256 indexed tickId,
        address indexed owner,
        bool linked,
        uint256 sharesBurned,
        uint256 assetPrincipalX36,
        uint256 quotePrincipalX36,
        uint256 assetExitX36,
        uint256 quoteExitX36,
        uint256 assetOut,
        uint256 quoteOut,
        Uint512.Value assetForfeitedX36,
        Uint512.Value quoteForfeitedX36
    );
    event Collected(uint256 indexed tickId, address indexed owner, bool linked, uint256 assetOut, uint256 quoteOut);
    event UseOpened(
        uint256 indexed positionId,
        uint256 indexed tickId,
        uint64 tickSeq,
        address indexed user,
        uint256 assetAmount,
        uint256 quotePrincipal,
        uint256 fullTermYieldAsset,
        uint256 openedAt,
        uint256 maturity,
        address referrer
    );
    event TermRepaid(
        uint256 indexed positionId,
        uint256 indexed tickId,
        uint64 tickSeq,
        address indexed user,
        uint256 assetPrincipal,
        uint256 quoteUnlocked,
        RepayResult settlement,
        uint256 remainingAssetPrincipal
    );
    event Closed(
        uint256 indexed positionId,
        uint256 indexed tickId,
        uint64 tickSeq,
        address user,
        address caller,
        uint256 quotePrincipal,
        YieldMath.Conversion conversion
    );
    event Swapped(
        uint256 indexed tickId,
        address indexed taker,
        uint256 assetInFromTick,
        SwapResult swap,
        address referrer
    );
    event DomainScaleChanged(
        uint256 indexed tickId,
        DomainKind indexed domain,
        uint128 generation,
        uint128 oldScale,
        uint128 newScale,
        uint256 newP
    );
    event DomainGenerationFinalized(
        uint256 indexed tickId,
        DomainKind indexed domain,
        uint128 generation,
        uint128 finalScale
    );
    event Flash(address indexed borrower, address indexed token, uint256 amount, uint256 fee);
    event ProtocolFeesCollected(address indexed token, uint256 amount);
}

/// @dev Provider and scalar accounting. Mutating entry points execute against Core's typed storage.
library YieldOrdersAccounts {
    using SafeERC20 for IERC20;
    using Uint512 for Uint512.Value;
    uint256 private constant P_PRECISION = ProductSumMath.P_PRECISION;
    uint256 private constant MAX_SCALE_SPAN = ProductSumMath.MAX_SCALE_SPAN;

    function _requireTick(
        YieldOrdersState.State storage self,
        uint256 id
    ) internal view returns (YieldOrdersState.Tick storage t) {
        t = self._ticks[id];
        if (!t.exists) {
            revert YieldOrdersState.NotFound();
        }
    }

    function _tokens(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t
    ) internal view returns (address asset, address quote) {
        YieldOrdersState.Pair storage pair = self.pairs[t.pairId];
        (asset, quote) = (pair.token0, pair.token1);
        if (t.direction == 1) (asset, quote) = (quote, asset);
    }

    function _setAvailable(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        uint256 next
    ) internal {
        uint256 previous = t.availableX36;
        t.availableX36 = next;
        if ((previous < UNIT) == (next < UNIT)) return;

        YieldOrdersState.Pair storage pair = self.pairs[t.pairId];
        (int16 word, uint8 bit) = TickMath.position(t.priceTick / int32(uint32(pair.stepTicks)));
        uint256 leaf = self.tickBitmap[t.pairId][t.direction][word];
        uint256 mask = 1 << bit;
        uint256 updated = next < UNIT ? leaf & ~mask : leaf | mask;
        self.tickBitmap[t.pairId][t.direction][word] = updated;

        if ((leaf == 0) != (updated == 0)) {
            uint256 summary = TickMath.summaryMask(t.direction, word);
            if (updated == 0) pair.bitmap &= ~summary;
            else pair.bitmap |= summary;
        }
    }

    function _bound(uint256 amount) internal pure {
        if (amount > MAX_ACCOUNTING_AMOUNT) {
            revert YieldOrdersState.InvalidInput();
        }
    }

    function _activeWorking(YieldOrdersState.Tick storage t) internal view returns (uint256) {
        return t.workingSupply * UNIT - t.exitWorkingX36;
    }

    function _activePrincipal(YieldOrdersState.Tick storage t) internal view returns (uint256) {
        return t.availableX36 + _activeWorking(t);
    }

    function _regularPrincipal(YieldOrdersState.Tick storage t) internal view returns (uint256) {
        return _activePrincipal(t) - t.linkedPrincipalX36;
    }

    function _counterpart(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t
    ) internal view returns (uint256 id, bool valid) {
        return TickMath.counterpart(t.pairId, t.direction, t.priceTick, self.pairs[t.pairId].stepTicks);
    }

    function _checkCapacity(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        uint256 incoming
    ) internal view {
        (uint256 opposite, bool valid) = _counterpart(self, t);
        uint256 reserved = valid ? self._ticks[opposite].quoteEscrow : 0;
        if (t.availableX36 + (t.workingSupply + reserved) * UNIT + incoming > MAX_PRINCIPAL)
            revert YieldOrdersState.InvalidInput();
    }

    function _quote(YieldOrdersState.Tick storage t, uint256 x) internal view returns (uint256 q) {
        q = Math.mulDiv(x, t.priceX128, Q128, Math.Rounding.Ceil);
        if (q == 0) {
            revert YieldOrdersState.InvalidInput();
        }
        _bound(q);
    }

    function _fullTermYield(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        uint256 assetAmount
    ) internal view returns (uint256 result) {
        if (assetAmount == 0 || assetAmount > t.availableX36 / UNIT) {
            revert YieldOrdersState.InsufficientLiquidity();
        }
        result = YieldMath.fullTermYield(
            t.availableX36,
            _activeWorking(t),
            self.pairs[t.pairId].durationDays,
            assetAmount
        );
        if (result == 0) {
            revert YieldOrdersState.InvalidInput();
        }
        _bound(result);
    }

    function _maturity(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t
    ) internal view returns (uint256 maturity) {
        if (block.timestamp > MAX_TIMESTAMP) {
            revert YieldOrdersState.InvalidInput();
        }
        uint256 duration = uint256(self.pairs[t.pairId].durationDays) * SECONDS_PER_DAY;
        maturity = block.timestamp + duration;
        if (maturity > MAX_TIMESTAMP) {
            revert YieldOrdersState.InvalidInput();
        }
    }

    function tokenLiability(
        YieldOrdersState.State storage self,
        address token
    ) internal view returns (uint256 backing) {
        (Uint512.Value memory whole, uint256 fraction) = self._tokenLiability[token].divWord(UNIT);
        return whole.narrow() + (fraction == 0 ? 0 : 1);
    }

    function _checkBacking(YieldOrdersState.State storage self, address token) internal view {
        (address flashToken, uint256 flashAmount) = flashCredit();
        uint256 total = tokenLiability(self, token);
        uint256 balance = IERC20(token).balanceOf(address(this));
        if (balance < total && (token != flashToken || total - balance > flashAmount)) revert Invariant();
    }

    function _applyLiability(
        YieldOrdersState.State storage self,
        address token,
        Uint512.Value memory previous,
        Uint512.Value memory current
    ) internal {
        self._tokenLiability[token] = self._tokenLiability[token].sub(previous).add(current);
    }

    struct Liabilities {
        Uint512.Value asset;
        Uint512.Value quote;
    }

    function _liabilities(YieldOrdersState.Tick storage t) internal view returns (Liabilities memory claims) {
        claims.asset = t.assetReserve.add(Uint512.from(t.availableX36));
        claims.quote = t.quoteReserve.add(Uint512.mul(t.quoteEscrow, UNIT));
    }

    function _updateTickLiabilities(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        Liabilities memory previous
    ) internal {
        Liabilities memory current = _liabilities(t);
        (address assetToken, address quoteToken) = _tokens(self, t);
        _applyLiability(self, assetToken, previous.asset, current.asset);
        _applyLiability(self, quoteToken, previous.quote, current.quote);
    }

    function _snapshotLiabilities(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        bool both,
        uint256 opposite
    ) internal view returns (Liabilities[2] memory previous) {
        previous[0] = _liabilities(t);
        if (both) previous[1] = _liabilities(self._ticks[opposite]);
    }

    function _reconcile(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        bool both,
        uint256 opposite,
        Liabilities[2] memory previous
    ) internal {
        if (both) _updateTickLiabilities(self, self._ticks[opposite], previous[1]);
        _updateTickLiabilities(self, t, previous[0]);
    }

    function _checkBackingPair(YieldOrdersState.State storage self, YieldOrdersState.Tick storage t) internal view {
        (address asset, address quote) = _tokens(self, t);
        _checkBacking(self, asset);
        _checkBacking(self, quote);
    }

    function _pull(IERC20 token, address from, uint256 amount) internal {
        uint256 beforeBalance = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        uint256 afterBalance = token.balanceOf(address(this));
        if (afterBalance < beforeBalance || afterBalance - beforeBalance < amount) {
            revert YieldOrdersState.UnsupportedToken();
        }
    }

    function _push(IERC20 token, address to, uint256 amount) internal {
        if (amount == 0) {
            return;
        }
        uint256 beforeTo = token.balanceOf(to);
        token.safeTransfer(to, amount);
        uint256 afterTo = token.balanceOf(to);
        if (afterTo < beforeTo || afterTo - beforeTo < amount) {
            revert YieldOrdersState.UnsupportedToken();
        }
    }

    function _persist(
        YieldOrdersState.State storage self,
        uint256 id,
        YieldOrdersState.DomainKind kind,
        YieldOrdersState.Domain storage d
    ) internal {
        self.scaleSums[id][uint8(kind)][d.generation][d.scale] = d.sums;
    }

    function _fund(
        YieldOrdersState.Domain storage d,
        uint256 principal,
        uint256 assetGain,
        uint256 yieldGain,
        uint256 quoteGain
    ) internal {
        if (principal == 0) {
            revert Invariant();
        }
        if (assetGain != 0) {
            d.sums.asset = d.sums.asset.add(ProductSumMath.fundingDelta(assetGain, d.P, principal));
        }
        if (yieldGain != 0) {
            d.sums.yield = d.sums.yield.add(ProductSumMath.fundingDelta(yieldGain, d.P, principal));
        }
        if (quoteGain != 0) {
            d.sums.quote = d.sums.quote.add(ProductSumMath.fundingDelta(quoteGain, d.P, principal));
        }
    }

    function _deplete(
        YieldOrdersState.State storage self,
        uint256 id,
        YieldOrdersState.DomainKind kind,
        YieldOrdersState.Domain storage d,
        uint256 beforePrincipal,
        uint256 afterPrincipal
    ) internal {
        if (afterPrincipal == 0) {
            _persist(self, id, kind, d);
            self.generationMeta[id][uint8(kind)][d.generation] = YieldOrdersState.GenerationMeta(d.scale, true);
            emit YieldOrdersState.DomainGenerationFinalized(id, kind, d.generation, d.scale);
            d.generation += 1;
            d.scale = 0;
            d.P = P_PRECISION;
            delete d.sums;
            return;
        }
        (uint256 newP, uint128 jump) = ProductSumMath.depletedProduct(d.P, beforePrincipal, afterPrincipal);
        if (jump != 0) {
            uint128 oldScale = d.scale;
            _persist(self, id, kind, d);
            d.scale += jump;
            delete d.sums;
            emit YieldOrdersState.DomainScaleChanged(id, kind, d.generation, oldScale, d.scale, newP);
        }
        d.P = newP;
    }

    function _syncAccount(
        YieldOrdersState.State storage self,
        uint256 id,
        YieldOrdersState.DomainKind kind,
        YieldOrdersState.Account memory account,
        YieldOrdersState.Domain storage domain
    ) internal view returns (YieldOrdersState.Account memory) {
        YieldOrdersState.Snapshot memory snap = account.snapshot;
        uint256 principal = snap.principalX36;
        if (principal != 0) {
            uint256 end = domain.scale;
            if (snap.generation != domain.generation) {
                YieldOrdersState.GenerationMeta storage meta = self.generationMeta[id][uint8(kind)][snap.generation];
                if (!meta.finalized) revert Invariant();
                end = meta.finalScale;
            }
            uint256 span = Math.min(end - snap.scale, MAX_SCALE_SPAN);
            Uint512.Value[19] memory asset;
            Uint512.Value[19] memory yield;
            Uint512.Value[19] memory quote;
            bool exit = kind == YieldOrdersState.DomainKind.Exit;
            for (uint256 i; i <= span; ++i) {
                uint128 scale = snap.scale + uint128(i);
                YieldOrdersState.Sums storage sums =
                    snap.generation == domain.generation && scale == domain.scale
                        ? domain.sums
                        : self.scaleSums[id][uint8(kind)][snap.generation][scale];
                if (exit) asset[i] = sums.asset;
                yield[i] = sums.yield;
                quote[i] = sums.quote;
            }
            if (exit) {
                asset[0] = asset[0].sub(snap.sums.asset);
                account.claims.asset = account.claims.asset.add(
                    ProductSumMath.accruedGainX36(principal, snap.P, span, asset)
                );
            }
            yield[0] = yield[0].sub(snap.sums.yield);
            quote[0] = quote[0].sub(snap.sums.quote);
            account.claims.yield = account.claims.yield.add(
                ProductSumMath.accruedGainX36(principal, snap.P, span, yield)
            );
            account.claims.quote = account.claims.quote.add(
                ProductSumMath.accruedGainX36(principal, snap.P, span, quote)
            );
            principal = ProductSumMath.principalX36(
                principal,
                snap.generation,
                snap.scale,
                snap.P,
                domain.generation,
                domain.scale,
                domain.P
            );
        }
        account.snapshot = YieldOrdersState.Snapshot(principal, domain.P, domain.scale, domain.generation, domain.sums);
        return account;
    }

    function _page(uint256[] storage list, uint256 offset, uint256 limit) internal view returns (uint256[] memory out) {
        if (offset >= list.length) {
            return new uint256[](0);
        }
        uint256 n = Math.min(limit, list.length - offset);
        out = new uint256[](n);
        for (uint256 i; i < n; ++i) out[i] = list[offset + i];
    }

    function _vesting(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        uint256 timestamp
    ) internal view returns (uint256 elapsed, uint256 duration) {
        duration = uint256(self.pairs[t.pairId].durationDays) * SECONDS_PER_DAY;
        elapsed = YieldMath.elapsed(block.timestamp, timestamp, duration);
    }

    function _linkedKey(
        YieldOrdersState.State storage self,
        uint256 id,
        YieldOrdersState.Tick storage t
    ) internal view returns (uint256 key) {
        (uint256 opposite, bool valid) = _counterpart(self, t);
        if (!valid || !self._ticks[opposite].exists) revert YieldOrdersState.NotFound();
        key = t.direction == 0 ? id : opposite;
    }

    function _linkedTicks(
        YieldOrdersState.State storage self,
        uint256 id
    ) internal view returns (uint256[2] memory ids) {
        YieldOrdersState.Tick storage t = _requireTick(self, id);
        (uint256 opposite, bool valid) = _counterpart(self, t);
        if (!valid || !self._ticks[opposite].exists) revert YieldOrdersState.NotFound();
        return t.direction == 0 ? [id, opposite] : [opposite, id];
    }

    function _pendingSettlement(YieldOrdersState.State storage self, uint256 id) internal view returns (bool) {
        YieldOrdersState.Tick storage t = self._ticks[id];
        if (t.settleCursor == t.nextPositionSeq) return false;
        uint256 positionId = self.tickPositionId[id][t.settleCursor];
        return positionId != 0 && self._positions[positionId].maturity <= block.timestamp;
    }

    // The Core clears both shared transient slots after exact repayment. A revert rolls back both slots.
    bytes32 private constant FLASH_TOKEN_SLOT = keccak256("yld.cx.v0.5.flash.token");
    bytes32 private constant FLASH_AMOUNT_SLOT = keccak256("yld.cx.v0.5.flash.amount");

    function flashCredit() internal view returns (address token, uint256 amount) {
        bytes32 tokenSlot = FLASH_TOKEN_SLOT;
        bytes32 amountSlot = FLASH_AMOUNT_SLOT;
        assembly ("memory-safe") {
            token := tload(tokenSlot)
            amount := tload(amountSlot)
        }
    }

    function setFlashCredit(address token, uint256 amount) internal {
        bytes32 tokenSlot = FLASH_TOKEN_SLOT;
        bytes32 amountSlot = FLASH_AMOUNT_SLOT;
        assembly ("memory-safe") {
            tstore(tokenSlot, token)
            tstore(amountSlot, amount)
        }
    }

    /// @dev The Core supplies pre-settlement domain principal and exact funding.
    function settleDomain(
        YieldOrdersState.State storage self,
        uint256 id,
        YieldOrdersState.DomainKind kind,
        uint256 before,
        uint256 fill,
        uint256 asset,
        uint256 yield,
        uint256 quote
    ) internal {
        YieldOrdersState.Tick storage t = self._ticks[id];
        YieldOrdersState.Domain storage domain = kind == YieldOrdersState.DomainKind.Exit ? t.exit : t.active;
        _fund(domain, before, asset, yield, quote);
        if (fill != 0) _deplete(self, id, kind, domain, before, before - fill);
    }

    function _sync(
        YieldOrdersState.State storage self,
        uint256 id,
        YieldOrdersState.Account storage account,
        bool exit
    ) private view returns (YieldOrdersState.Account memory) {
        YieldOrdersState.Tick storage t = self._ticks[id];
        return
            _syncAccount(
                self,
                id,
                exit ? YieldOrdersState.DomainKind.Exit : YieldOrdersState.DomainKind.Active,
                account,
                exit ? t.exit : t.active
            );
    }

    function _tracked(YieldOrdersState.Account memory account) private pure returns (bool) {
        return
            account.snapshot.principalX36 != 0 ||
            !account.claims.asset.isZero() ||
            !account.claims.quote.isZero() ||
            !account.claims.yield.isZero();
    }

    function _discover(YieldOrdersState.State storage self, uint256 id, bool linked, bool live) private {
        uint256 index = self._earnIndex[msg.sender][id][linked];
        YieldOrdersState.ProviderRef[] storage entries = self._earnRefs[msg.sender];
        if (live) {
            if (index != 0) return;
            entries.push(YieldOrdersState.ProviderRef(id, linked));
            self._earnIndex[msg.sender][id][linked] = entries.length;
        } else if (index != 0) {
            YieldOrdersState.ProviderRef memory last = entries[entries.length - 1];
            entries[index - 1] = last;
            self._earnIndex[msg.sender][last.tickId][last.linked] = index;
            entries.pop();
            delete self._earnIndex[msg.sender][id][linked];
        }
    }

    function _syncLinked(
        YieldOrdersState.State storage self,
        uint256[2] memory ids,
        YieldOrdersState.LinkedPosition storage p
    ) private view returns (YieldOrdersState.LinkedPosition memory q) {
        q.shares = p.shares;
        q.timestamp = p.timestamp;
        for (uint256 i; i < 2; ++i) {
            YieldOrdersState.LinkedLeg storage leg = p.legs[i];
            q.legs[i].checkpoint = self._ticks[ids[i]].linkedYieldSum;
            (Uint512.Value memory gained, uint128 dust) = ProductSumMath.accruedShares(
                q.shares,
                q.legs[i].checkpoint,
                leg.checkpoint,
                leg.sumRemainder
            );
            q.legs[i].owedX36 = leg.owedX36.add(gained);
            q.legs[i].sumRemainder = dust;
            q.legs[i].creditX36 = leg.creditX36;
            q.legs[i].exit = _sync(self, ids[i], leg.exit, true);
        }
    }

    function _saveLinked(
        YieldOrdersState.State storage self,
        uint256 key,
        YieldOrdersState.LinkedPosition memory p,
        bool burned
    ) private {
        YieldOrdersState.LinkedPosition storage stored = self._linkedPositions[key][msg.sender];
        stored.legs = p.legs;
        if (burned) stored.shares = p.shares;
        else stored.timestamp = p.timestamp;
        bool live = p.shares != 0;
        for (uint256 i; i < 2 && !live; ++i) {
            live = _tracked(p.legs[i].exit) || !p.legs[i].owedX36.isZero() || p.legs[i].creditX36 != 0;
        }
        _discover(self, key, true, live);
    }

    function supply(
        YieldOrdersState.State storage self,
        uint256 id,
        uint256[2] memory ids,
        uint256 amount,
        bool linked,
        uint256 minOwnershipOut,
        address referrer
    ) external returns (uint256 out) {
        _bound(amount);
        if (amount == 0) revert YieldOrdersState.InvalidInput();
        YieldOrdersState.Tick storage t = self._ticks[id];
        uint256 principal = amount * UNIT;
        _checkCapacity(self, t, principal);
        Liabilities memory previous = _liabilities(t);
        out = amount;
        if (linked) {
            YieldOrdersState.Tick storage opposite = self._ticks[ids[1 - t.direction]];
            if (!YieldMath.validPrices(t.priceX128, opposite.priceX128)) revert YieldOrdersState.InvalidInput();
            out = YieldMath.mint(
                amount,
                self._ticks[ids[0]].totalShares,
                t.linkedPrincipalX36,
                opposite.linkedPrincipalX36,
                opposite.priceX128
            );
        }
        if (out < minOwnershipOut) revert YieldOrdersState.Slippage();
        (address assetToken, ) = _tokens(self, t);
        _pull(IERC20(assetToken), msg.sender, amount);
        if (linked) {
            YieldOrdersState.LinkedPosition storage p = self._linkedPositions[ids[0]][msg.sender];
            for (uint256 i; i < 2; ++i) {
                YieldOrdersState.LinkedLeg storage leg = p.legs[i];
                Uint512.Value memory sum = self._ticks[ids[i]].linkedYieldSum;
                (Uint512.Value memory gained, uint128 dust) = ProductSumMath.accruedShares(
                    p.shares,
                    sum,
                    leg.checkpoint,
                    leg.sumRemainder
                );
                leg.owedX36 = leg.owedX36.add(gained);
                leg.sumRemainder = dust;
                leg.checkpoint = sum;
            }
            p.shares += out;
            p.timestamp = block.timestamp;
            self._ticks[ids[0]].totalShares += out;
            t.linkedPrincipalX36 += principal;
        } else {
            YieldOrdersState.ProviderPosition storage p = self._providers[id][msg.sender];
            YieldOrdersState.Account memory active = _sync(self, id, p.active, false);
            active.snapshot.principalX36 += principal;
            p.active = active;
            p.timestamp = block.timestamp;
        }
        _discover(self, ids[0], linked, true);
        _setAvailable(self, t, t.availableX36 + principal);
        _updateTickLiabilities(self, t, previous);
        _checkBackingPair(self, t);
        emit YieldOrdersState.Supplied(id, msg.sender, linked, amount, out, referrer);
    }

    struct Redemption {
        uint256 principal;
        uint256 working;
        uint256 asset;
        uint256 payout;
        Uint512.Value forfeitedX36;
    }

    function _redeem(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        YieldOrdersState.Account memory exit,
        uint256 principal
    ) private returns (Redemption memory r) {
        r.principal = principal;
        if (principal == 0) return r;
        uint256 available = YieldMath.proportional(principal, t.availableX36, _activePrincipal(t));
        r.asset = available / UNIT;
        r.payout = r.asset;
        r.working = principal - available;
        uint256 dust = available % UNIT;
        _setAvailable(self, t, t.availableX36 - available);
        t.exitWorkingX36 += r.working;
        exit.snapshot.principalX36 += r.working;
        if (dust != 0) {
            Uint512.Value memory value = Uint512.from(dust);
            exit.claims.asset = exit.claims.asset.add(value);
            t.assetReserve = t.assetReserve.add(value);
        }
    }

    function withdraw(
        YieldOrdersState.State storage self,
        uint256 id,
        uint256[2] memory ids,
        uint256 amount,
        bool linked,
        uint256 minAsset,
        uint256 minQuote
    ) external returns (uint256, uint256) {
        if (amount == 0) revert YieldOrdersState.InvalidInput();
        YieldOrdersState.Tick storage t = self._ticks[id];
        uint256 opposite = ids[1 - t.direction];
        Liabilities[2] memory previous = _snapshotLiabilities(self, t, linked, opposite);
        Redemption memory asset;
        Redemption memory quote;
        uint256 shares;
        if (linked) (asset, quote, shares) = _withdrawLinked(self, ids, t.direction, amount);
        else asset = _withdrawRegular(self, id, t, amount);
        if (asset.asset < minAsset || quote.asset < minQuote) revert YieldOrdersState.Slippage();
        _pay(self, t, linked, opposite, previous, asset.payout, quote.payout);
        emit YieldOrdersState.Withdrawn(
            id,
            msg.sender,
            linked,
            shares,
            asset.principal,
            quote.principal,
            asset.working,
            quote.working,
            asset.payout,
            quote.payout,
            asset.forfeitedX36,
            quote.forfeitedX36
        );
        return (asset.payout, quote.payout);
    }

    function _withdrawRegular(
        YieldOrdersState.State storage self,
        uint256 id,
        YieldOrdersState.Tick storage t,
        uint256 amount
    ) private returns (Redemption memory r) {
        YieldOrdersState.ProviderPosition storage p = self._providers[id][msg.sender];
        if (block.timestamp <= p.timestamp) revert YieldOrdersState.Cooldown();
        YieldOrdersState.Account memory active = _sync(self, id, p.active, false);
        YieldOrdersState.Account memory exit = _sync(self, id, p.exit, true);
        uint256 ownership = active.snapshot.principalX36;
        uint256 burn = YieldMath.regularBurn(amount, ownership);
        if (burn == 0) revert YieldOrdersState.InvalidInput();
        uint256 regularBefore = _regularPrincipal(t);
        r = _redeem(self, t, exit, burn);
        active.snapshot.principalX36 -= burn;
        (uint256 elapsed, uint256 duration) = _vesting(self, t, p.timestamp);
        (active.claims.yield, p.creditX36) = _redeemYield(
            t,
            r,
            active.claims.yield,
            p.creditX36,
            burn,
            ownership,
            elapsed,
            duration
        );
        p.active = active;
        p.exit = exit;
        if (regularBefore == burn) {
            _deplete(self, id, YieldOrdersState.DomainKind.Active, t.active, regularBefore, 0);
        }
        _discover(self, id, false, _tracked(active) || _tracked(exit) || p.creditX36 != 0);
    }

    function _withdrawLinked(
        YieldOrdersState.State storage self,
        uint256[2] memory ids,
        uint256 direction,
        uint256 amount
    ) private returns (Redemption memory, Redemption memory, uint256 burned) {
        YieldOrdersState.LinkedPosition memory p = _syncLinked(self, ids, self._linkedPositions[ids[0]][msg.sender]);
        if (block.timestamp <= p.timestamp) revert YieldOrdersState.Cooldown();
        burned = amount == type(uint256).max ? p.shares : amount;
        if (burned == 0 || burned > p.shares) revert YieldOrdersState.InvalidInput();
        YieldOrdersState.Tick storage canonical = self._ticks[ids[0]];
        (uint256 elapsed, uint256 duration) = _vesting(self, canonical, p.timestamp);
        Redemption[2] memory legs;
        for (uint256 i; i < 2; ++i) {
            YieldOrdersState.Tick storage t = self._ticks[ids[i]];
            uint256 principal = YieldMath.proportional(t.linkedPrincipalX36, burned, canonical.totalShares);
            YieldOrdersState.LinkedLeg memory leg = p.legs[i];
            legs[i] = _redeem(self, t, leg.exit, principal);
            t.linkedPrincipalX36 -= principal;
            (leg.owedX36, leg.creditX36) = _redeemYield(
                t,
                legs[i],
                leg.owedX36,
                leg.creditX36,
                burned,
                p.shares,
                elapsed,
                duration
            );
            // A full provider burn clears the checkpoint remainder. Its dust stays in the reserve.
            if (burned == p.shares) leg.sumRemainder = 0;
        }
        if ((legs[0].principal | legs[1].principal) == 0) revert YieldOrdersState.InvalidInput();
        p.shares -= burned;
        canonical.totalShares -= burned;
        _saveLinked(self, ids[0], p, true);
        return (legs[direction], legs[1 - direction], burned);
    }

    function _redeemYield(
        YieldOrdersState.Tick storage t,
        Redemption memory redemption,
        Uint512.Value memory owed,
        uint128 credit,
        uint256 burn,
        uint256 ownership,
        uint256 elapsed,
        uint256 duration
    ) private returns (Uint512.Value memory remaining, uint128 nextCredit) {
        uint256 paid;
        (remaining, nextCredit, redemption.forfeitedX36, paid) = YieldMath.withdrawYield(
            owed,
            credit,
            burn,
            ownership,
            elapsed,
            duration
        );
        t.assetReserve = t.assetReserve.sub(redemption.forfeitedX36.add(Uint512.mul(paid, UNIT)));
        redemption.payout += paid;
    }

    // Consume only whole-token payments from eligible streams, preserving each reserve's exact debit.
    function _collectLeg(
        YieldOrdersState.Tick storage t,
        YieldOrdersState.Tick storage opposite,
        YieldOrdersState.Account memory exit,
        YieldOrdersState.Account memory quote,
        Uint512.Value memory owed,
        uint128 credit,
        uint256 elapsed,
        uint256 duration,
        bool linked
    ) private returns (uint256 paid, Uint512.Value memory remainingOwed, uint128 remainingCredit) {
        Uint512.Value memory exitYield = exit.claims.yield.ratio(elapsed, duration);
        Uint512.Value memory active = YieldMath.eligible(owed, credit, elapsed, duration);
        Uint512.Value memory oppositeQuote;
        if (linked) oppositeQuote = quote.claims.quote;
        paid = YieldMath.collectable(exit.claims.asset, exitYield, active, oppositeQuote);
        Uint512.Value memory total = Uint512.mul(paid, UNIT);
        Uint512.Value memory debit = YieldMath.take(exit.claims.asset, total);
        exit.claims.asset = exit.claims.asset.sub(debit);
        Uint512.Value memory left = total.sub(debit);

        Uint512.Value memory quoteDebit = YieldMath.take(oppositeQuote, left);
        if (!quoteDebit.isZero()) {
            quote.claims.quote = quote.claims.quote.sub(quoteDebit);
            opposite.quoteReserve = opposite.quoteReserve.sub(quoteDebit);
        }
        left = left.sub(quoteDebit);
        debit = YieldMath.take(exitYield, left);
        exit.claims.yield = exit.claims.yield.sub(debit);
        left = left.sub(debit);
        t.assetReserve = t.assetReserve.sub(total.sub(quoteDebit));
        debit = YieldMath.take(Uint512.from(credit), left);
        return (paid, owed.sub(left.sub(debit)), credit - uint128(debit.lo));
    }

    function collect(
        YieldOrdersState.State storage self,
        uint256 id,
        uint256[2] memory ids,
        bool linked
    ) external returns (uint256 assetOut, uint256 quoteOut) {
        YieldOrdersState.Tick storage t = self._ticks[id];
        uint256 opposite = ids[1 - t.direction];
        Liabilities[2] memory previous = _snapshotLiabilities(self, t, linked, opposite);
        if (linked) {
            YieldOrdersState.LinkedPosition memory p = _syncLinked(
                self,
                ids,
                self._linkedPositions[ids[0]][msg.sender]
            );
            (uint256 elapsed, uint256 duration) = _vesting(self, t, p.timestamp);
            uint256[2] memory paid;
            for (uint256 i; i < 2; ++i) {
                YieldOrdersState.LinkedLeg memory leg = p.legs[i];
                (paid[i], leg.owedX36, leg.creditX36) = _collectLeg(
                    self._ticks[ids[i]],
                    self._ticks[ids[1 - i]],
                    leg.exit,
                    p.legs[1 - i].exit,
                    leg.owedX36,
                    leg.creditX36,
                    elapsed,
                    duration,
                    true
                );
            }
            p.timestamp = block.timestamp;
            _saveLinked(self, ids[0], p, false);
            (assetOut, quoteOut) = (paid[t.direction], paid[1 - t.direction]);
        } else {
            (assetOut, quoteOut) = _collectRegular(self, id, t);
        }
        _pay(self, t, linked, opposite, previous, assetOut, quoteOut);
        emit YieldOrdersState.Collected(id, msg.sender, linked, assetOut, quoteOut);
    }

    function _collectRegular(
        YieldOrdersState.State storage self,
        uint256 id,
        YieldOrdersState.Tick storage t
    ) private returns (uint256 asset, uint256 quote) {
        YieldOrdersState.ProviderPosition storage p = self._providers[id][msg.sender];
        YieldOrdersState.Account memory active = _sync(self, id, p.active, false);
        YieldOrdersState.Account memory exit = _sync(self, id, p.exit, true);
        (uint256 elapsed, uint256 duration) = _vesting(self, t, p.timestamp);
        (asset, active.claims.yield, p.creditX36) = _collectLeg(
            t,
            t,
            exit,
            active,
            active.claims.yield,
            p.creditX36,
            elapsed,
            duration,
            false
        );
        quote = YieldMath.whole(active.claims.quote.add(exit.claims.quote));
        Uint512.Value memory total = Uint512.mul(quote, UNIT);
        Uint512.Value memory debit = YieldMath.take(exit.claims.quote, total);
        exit.claims.quote = exit.claims.quote.sub(debit);
        debit = total.sub(debit);
        active.claims.quote = active.claims.quote.sub(debit);
        t.quoteReserve = t.quoteReserve.sub(total);
        p.active = active;
        p.exit = exit;
        p.timestamp = block.timestamp;
        _discover(self, id, false, _tracked(active) || _tracked(exit) || p.creditX36 != 0);
    }

    function _pay(
        YieldOrdersState.State storage self,
        YieldOrdersState.Tick storage t,
        bool linked,
        uint256 opposite,
        Liabilities[2] memory previous,
        uint256 asset,
        uint256 quote
    ) private {
        _reconcile(self, t, linked, opposite, previous);
        (address assetToken, address quoteToken) = _tokens(self, t);
        _push(IERC20(assetToken), msg.sender, asset);
        _push(IERC20(quoteToken), msg.sender, quote);
        _checkBackingPair(self, t);
    }

    function getEarnPosition(
        YieldOrdersState.State storage self,
        address owner,
        uint256 id,
        bool linked
    ) external view returns (YieldOrdersState.EarnPositionView memory q) {
        q.legs = new YieldOrdersState.EarnLeg[](linked ? 2 : 1);
        if (linked) {
            uint256[2] memory ids = _linkedTicks(self, id);
            YieldOrdersState.LinkedPosition memory p = _syncLinked(self, ids, self._linkedPositions[ids[0]][owner]);
            q.shares = p.shares;
            q.timestamp = p.timestamp;
            uint256 total = self._ticks[ids[0]].totalShares;
            for (uint256 i; i < 2; ++i) {
                YieldOrdersState.LinkedLeg memory leg = p.legs[i];
                uint256 principal = YieldMath.proportional(self._ticks[ids[i]].linkedPrincipalX36, p.shares, total);
                q.legs[i] = YieldOrdersState.EarnLeg(
                    ids[i],
                    principal,
                    leg.exit.snapshot.principalX36,
                    leg.exit.claims,
                    Uint512.from(0),
                    leg.owedX36,
                    leg.creditX36
                );
            }
        } else {
            _requireTick(self, id);
            YieldOrdersState.ProviderPosition storage p = self._providers[id][owner];
            YieldOrdersState.Account memory active = _sync(self, id, p.active, false);
            YieldOrdersState.Account memory exit = _sync(self, id, p.exit, true);
            q.timestamp = p.timestamp;
            q.legs[0] = YieldOrdersState.EarnLeg(
                id,
                active.snapshot.principalX36,
                exit.snapshot.principalX36,
                exit.claims,
                active.claims.quote,
                active.claims.yield,
                p.creditX36
            );
        }
    }
}
