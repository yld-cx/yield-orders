// SPDX-License-Identifier: MIT
// YOLO — Yield Orders License Onchain © yld.cx
pragma solidity ^0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Multicall} from "@openzeppelin/contracts/utils/Multicall.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IYieldEvents} from "./interfaces/IYieldEvents.sol";
import {IYieldOrdersFlashCallback} from "./interfaces/IYieldOrdersFlashCallback.sol";
import {Uint512} from "./libraries/Uint512.sol";
import {PriceGrid} from "./libraries/PriceGrid.sol";
import {TimeGrid} from "./libraries/TimeGrid.sol";
import {ProductSum, Provider, Credits, Ticket, Funding} from "./libraries/ProductSum.sol";
import {YieldMath} from "./libraries/YieldMath.sol";
import {YieldEngine} from "./libraries/YieldEngine.sol";
import "./Constants.sol";
import "./interfaces/YieldTypes.sol";

contract YieldOrders is Multicall, ReentrancyGuard, IYieldEvents {
    using SafeERC20 for IERC20;

    struct FlashContext {
        address initiator;
        address token;
        address recipient;
        address callback;
        uint256 amount;
        uint256 fee;
    }

    struct CellData {
        uint256 shares;
        uint256[2] available;
        uint256[2] working;
        uint256[2] pending;
        uint256[2] locked;
        Uint512.Value[2] index;
        uint256[2] dueAsset;
        uint256[2] dueQuote;
        uint256[2] limitAvailable;
        uint256[2] limitWorking;
        uint256[2] latestGeneration;
    }

    struct OwnershipData {
        uint256 shares;
        uint256[2] available;
        uint256[2] working;
        Uint512.Value[2] index;
        Uint512.Value proceedsIndex;
        bool completed;
    }

    struct ProviderData {
        Provider account;
        uint256[2] availablePrincipalX36;
        uint256[2] workingPrincipalX36;
        uint256[2] fundedYieldX36;
        uint256[2] eligibleYieldX36;
        uint256 proceedsX36;
        uint256 proceedsRemainder;
    }

    address public immutable FEE_TO;
    YieldEngine.State private state;
    FlashContext private context;

    constructor(address feeTo) {
        if (feeTo == address(0) || feeTo == address(this)) revert InvalidInput();
        FEE_TO = feeTo;
    }

    function createMarket(address a, address b) external nonReentrant returns (bytes32 id) {
        if (a == b || a.code.length == 0 || b.code.length == 0) revert InvalidInput();
        (address token0, address token1) = a < b ? (a, b) : (b, a);
        id = keccak256(abi.encode(token0, token1));
        MarketData storage data = state.markets[id].data;
        if (data.tokens[0] != address(0)) revert InvalidInput();
        data.tokens = [token0, token1];
        emit MarketCreated(id, token0, token1);
    }

    function provide(
        bytes32 market,
        int24 lower,
        Allocation[] calldata allocations,
        bool exitOnConversion,
        uint256 deadline
    ) external nonReentrant returns (uint256[2] memory raw) {
        checkDeadline(deadline);
        raw = YieldEngine.allocate(state, msg.sender, market, lower, allocations, exitOnConversion);
        address[2] memory pair = state.markets[market].data.tokens;
        pull(pair[0], msg.sender, raw[0]);
        pull(pair[1], msg.sender, raw[1]);
        if (raw[0] != 0) checkBacking(pair[0]);
        if (raw[1] != 0) checkBacking(pair[1]);
    }

    function swap(
        bytes32 market,
        uint8 direction,
        uint256 amount,
        SwapLimits calldata limits,
        uint256 deadline
    ) external nonReentrant returns (TradeResult memory result) {
        checkDeadline(deadline);
        YieldMath.validateSwap(direction, amount, limits);
        result = YieldEngine.executeSwap(state, market, direction, amount, limits);
        if (
            result.asset == 0 ||
            result.asset < limits.minAsset ||
            (limits.exactOutput ? result.asset != amount : (!limits.partialFill && result.quote != amount))
        ) {
            revert InsufficientLiquidity();
        }
        MarketData storage m = state.markets[market].data;
        pull(m.tokens[1 - direction], msg.sender, result.quote);
        push(m.tokens[direction], msg.sender, result.asset);
        checkPair(m.tokens);
        emit Swapped(market, msg.sender, direction, result.asset, result.quote, m.refTick);
    }

    function rent(
        bytes32 market,
        uint8 direction,
        uint256 amount,
        RentLimits calldata limits,
        uint256 deadline
    ) external nonReentrant returns (uint256 id, TradeResult memory result) {
        checkDeadline(deadline);
        (id, result) = openOrder(market, direction, amount, limits);
        address[2] memory pair = state.markets[market].data.tokens;
        pull(pair[1 - direction], msg.sender, result.quote);
        push(pair[direction], msg.sender, result.asset);
        checkPair(pair);
        emitOpening(id, state.orders[id], result);
    }

    function openOrder(
        bytes32 market,
        uint8 direction,
        uint256 amount,
        RentLimits calldata limits
    ) private returns (uint256 id, TradeResult memory result) {
        YieldMath.validateRent(direction, amount, limits);
        id = ++state.lastOrder;
        Order storage order = state.orders[id];
        order.owner = msg.sender;
        order.market = market;
        order.direction = direction;
        order.start = clock();
        order.end = order.start + uint64(TERM);
        result = YieldEngine.openRental(state, id, amount, limits);
        if (result.asset == 0 || result.asset < limits.minAsset || (!limits.partialFill && result.asset != amount)) {
            revert InsufficientLiquidity();
        }
        state.rentIds[msg.sender].push(id);
    }

    function emitOpening(uint256 id, Order storage order, TradeResult memory result) private {
        emit RentOpened(
            id,
            order.market,
            order.owner,
            order.direction,
            order.end,
            result.asset,
            result.quote,
            result.yieldAmount
        );
    }

    function repay(
        uint256 id,
        uint256 amount,
        uint256 maxYield,
        uint256 deadline
    ) external nonReentrant returns (Payment memory payment) {
        checkDeadline(deadline);
        Order storage order = ownedOrder(id);
        payment = YieldEngine.repayLegs(state, order, amount, maxYield);
        address[2] memory pair = state.markets[order.market].data.tokens;
        pull(pair[order.direction], msg.sender, payment.asset + payment.yieldAmount);
        push(pair[1 - order.direction], msg.sender, payment.quote);
        checkBacking(pair[order.direction]);
        if (payment.quote != 0) checkBacking(pair[1 - order.direction]);
        emit Repaid(id, payment.asset, payment.quote, payment.yieldAmount);
    }

    function renew(
        uint256 id,
        uint256 amount,
        RentLimits calldata limits,
        uint256 maxAdditionalQuote,
        uint256 maxAccruedYield,
        uint256 deadline
    ) external nonReentrant returns (uint256 newId, TradeResult memory result) {
        checkDeadline(deadline);
        Order storage order = ownedOrder(id);
        if (block.timestamp <= order.start || limits.partialFill) revert InvalidInput();
        Payment memory payment = YieldEngine.repayLegs(state, order, amount, maxAccruedYield);
        (newId, result) = openOrder(order.market, order.direction, amount, limits);
        address[2] memory pair = state.markets[order.market].data.tokens;
        address quote = pair[1 - order.direction];
        pull(pair[order.direction], msg.sender, payment.yieldAmount);
        if (result.quote > payment.quote) {
            uint256 additional = result.quote - payment.quote;
            if (additional > maxAdditionalQuote) revert LimitExceeded();
            pull(quote, msg.sender, additional);
        } else {
            push(quote, msg.sender, payment.quote - result.quote);
        }
        checkPair(pair);
        Order storage replacement = state.orders[newId];
        emit Repaid(id, payment.asset, payment.quote, payment.yieldAmount);
        emitOpening(newId, replacement, result);
        emit Renewed(id, newId, amount, replacement.end);
    }

    function ownedOrder(uint256 id) private view returns (Order storage order) {
        order = state.orders[id];
        if (order.owner != msg.sender) revert Unauthorized();
    }

    function exit(
        bytes32 market,
        int24 lower,
        OwnershipRef calldata ownership,
        uint256 shares,
        uint256[2] calldata minImmediateX36,
        uint256 deadline
    ) external nonReentrant returns (uint256[2] memory tickets) {
        checkDeadline(deadline);
        tickets = YieldEngine.reserveExit(
            state,
            msg.sender,
            market,
            PriceGrid.cellAt(lower),
            ownership,
            shares,
            minImmediateX36
        );
    }

    function withdraw(
        bytes32 market,
        int24 lower,
        address owner,
        uint256[] calldata tickets,
        OwnershipRef[] calldata ownership,
        address recipient,
        uint8 tokenMask,
        uint256[2] calldata minimum
    ) external nonReentrant returns (uint256[2] memory amounts) {
        uint16 id = PriceGrid.cellAt(lower);
        if (
            owner != msg.sender &&
            (recipient != msg.sender ||
                requireMarket(market).cells[id].accounts.credits[owner].exitRecipient != msg.sender)
        ) {
            revert Unauthorized();
        }
        amounts = YieldEngine.claim(state, market, id, owner, tickets, ownership, tokenMask, false, false, true);
        payClaims(market, recipient, tokenMask, minimum, amounts);
        emit Withdrawn(market, owner, recipient, lower, amounts[0], amounts[1]);
    }

    function setExitRecipient(bytes32 market, int24 lower, address recipient) external nonReentrant {
        if (recipient == address(this)) revert InvalidInput();
        requireMarket(market).cells[PriceGrid.cellAt(lower)].accounts.credits[msg.sender].exitRecipient = recipient;
        emit ExitRecipientSet(market, msg.sender, lower, recipient);
    }

    function collect(
        bytes32 market,
        int24 lower,
        uint256[] calldata tickets,
        OwnershipRef[] calldata ownership,
        bool active,
        bool principal,
        address recipient,
        uint8 tokenMask,
        uint256[2] calldata minimum
    ) external nonReentrant returns (uint256[2] memory amounts) {
        amounts = YieldEngine.claim(
            state,
            market,
            PriceGrid.cellAt(lower),
            msg.sender,
            tickets,
            ownership,
            tokenMask,
            true,
            active,
            principal
        );
        payClaims(market, recipient, tokenMask, minimum, amounts);
        emit Collected(market, msg.sender, recipient, lower, amounts[0], amounts[1]);
    }

    function payClaims(
        bytes32 market,
        address recipient,
        uint8 tokenMask,
        uint256[2] calldata minimum,
        uint256[2] memory amounts
    ) private {
        if (recipient == address(0) || recipient == address(this)) revert InvalidInput();
        address[2] memory pair = state.markets[market].data.tokens;
        for (uint8 dir; dir < 2; ++dir) {
            if (tokenMask & (1 << dir) == 0 && minimum[dir] != 0) revert InvalidInput();
            if (amounts[dir] < minimum[dir]) revert LimitExceeded();
            if (amounts[dir] == 0) continue;
            state.liability[pair[dir]] -= amounts[dir] * UNIT;
            push(pair[dir], recipient, amounts[dir]);
        }
        // Check paying tokens after both transfers, including any external token side effects.
        for (uint8 dir; dir < 2; ++dir) {
            if (amounts[dir] != 0) checkBacking(pair[dir]);
        }
    }

    function sync(bytes32 market, int24 lower) external nonReentrant {
        YieldEngine.syncCell(state, market, PriceGrid.cellAt(lower));
    }

    function fund(address token, address to, uint256 amount) external nonReentrant {
        if (token == address(0) || to == address(0) || to == msg.sender || amount == 0) revert InvalidInput();
        transferExact(token, msg.sender, to, amount);
        if (to == address(this)) checkBacking(token);
    }

    function flash(address token, uint256 amount, address recipient, address callback, bytes calldata data) external {
        uint256 fee = YieldMath.fee(amount, FLASH_FEE_BPS);
        beginFlash(token, amount, fee, recipient, callback);
        IYieldOrdersFlashCallback(callback).onYieldOrdersFlash(msg.sender, token, amount, fee, data);
        endFlash();
        emit Flash(msg.sender, token, recipient, amount, fee);
    }

    function beginFlash(
        address token,
        uint256 amount,
        uint256 fee,
        address recipient,
        address callback
    ) private nonReentrant {
        if (context.initiator != address(0)) revert InvalidState();
        if (
            token.code.length == 0 ||
            amount == 0 ||
            amount > type(uint256).max - fee ||
            recipient == address(0) ||
            recipient == address(this) ||
            callback.code.length == 0 ||
            callback == address(this)
        ) revert InvalidInput();
        checkBacking(token);
        context = FlashContext(msg.sender, token, recipient, callback, amount, fee);
        push(token, recipient, amount);
        checkBacking(token);
    }

    function endFlash() private nonReentrant {
        FlashContext memory loan = context;
        pull(loan.token, loan.initiator, loan.amount + loan.fee);
        delete context;
        checkBacking(loan.token);
    }

    function collectFees(address token) external nonReentrant returns (uint256 amount) {
        if (token.code.length == 0 || context.initiator != address(0)) revert InvalidState();
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 required = Math.ceilDiv(state.liability[token], UNIT);
        if (balance < required) revert InvalidState();
        amount = balance - required;
        push(token, FEE_TO, amount);
        checkBacking(token);
        emit FeesCollected(token, amount);
    }

    function pull(address token, address payer, uint256 amount) private {
        transferExact(token, payer, address(this), amount);
    }

    function push(address token, address recipient, uint256 amount) private {
        transferExact(token, address(this), recipient, amount);
    }

    function transferExact(address token, address from, address to, uint256 amount) private {
        if (amount == 0) return;
        IERC20 erc20 = IERC20(token);
        uint256 beforeFrom = erc20.balanceOf(from);
        uint256 beforeTo = erc20.balanceOf(to);
        if (beforeFrom < amount) revert InsufficientLiquidity();
        if (from == address(this)) erc20.safeTransfer(to, amount);
        else erc20.safeTransferFrom(from, to, amount);
        if (erc20.balanceOf(from) != beforeFrom - amount || erc20.balanceOf(to) != beforeTo + amount) {
            revert UnsupportedToken();
        }
    }

    function checkPair(address[2] memory pair) private view {
        checkBacking(pair[0]);
        checkBacking(pair[1]);
    }

    function checkBacking(address token) private view {
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 required = Math.ceilDiv(state.liability[token], UNIT);
        if (balance < required && (context.token != token || context.amount < required - balance))
            revert InvalidState();
    }

    function flashContext() external view returns (FlashContext memory) {
        return context;
    }

    function tokenLiabilityX36(address token) external view returns (uint256) {
        return state.liability[token];
    }

    function marketState(bytes32 market) external view returns (MarketData memory) {
        return requireMarket(market).data;
    }

    function cellState(bytes32 market, int24 lower) external view returns (CellData memory data) {
        YieldEngine.Cell storage cell = requireMarket(market).cells[PriceGrid.cellAt(lower)];
        data.shares = cell.accounts.range.shares;
        data.index = cell.accounts.range.index;
        uint64 nowTime = clock();
        for (uint8 dir; dir < 2; ++dir) {
            YieldEngine.Side storage side = cell.sides[dir];
            data.available[dir] = side.available;
            data.working[dir] = side.working;
            data.pending[dir] = side.pending;
            data.locked[dir] = side.locked;
            data.limitAvailable[dir] = side.limitAvailable;
            data.limitWorking[dir] = side.limitWorking;
            data.latestGeneration[dir] = cell.accounts.limits[dir].latest;
            (data.dueAsset[dir], data.dueQuote[dir]) = TimeGrid.due(side.maturities, nowTime);
        }
    }

    function nextAvailable(
        bytes32 market,
        uint8 dir,
        int24 fromLower,
        bool ascending
    ) external view returns (bool found, int24 lower) {
        if (dir > 1) revert InvalidInput();
        uint16 id;
        (found, id) = PriceGrid.next(requireMarket(market).book, dir, PriceGrid.cellAt(fromLower), ascending);
        if (found) lower = PriceGrid.boundary(id, 1);
    }

    function ownershipState(
        bytes32 market,
        int24 lower,
        OwnershipRef calldata ref
    ) external view returns (OwnershipData memory) {
        return ownershipData(requireMarket(market).cells[PriceGrid.cellAt(lower)], ref);
    }

    function ownershipData(
        YieldEngine.Cell storage cell,
        OwnershipRef calldata ref
    ) private view returns (OwnershipData memory data) {
        ProductSum.Ownership storage pool = ProductSum.ownership(cell.accounts, ref);
        data.shares = pool.shares;
        data.index = pool.index;
        data.proceedsIndex = pool.proceedsIndex;
        data.completed = pool.completed;
        if (data.completed) return data;
        if (ref.domain == 0) {
            for (uint8 dir; dir < 2; ++dir) {
                YieldEngine.Side storage side = cell.sides[dir];
                data.available[dir] = side.available - side.limitAvailable;
                data.working[dir] = side.working - side.pending - side.limitWorking;
            }
        } else {
            uint8 dir = ref.domain - 1;
            data.available[dir] = cell.sides[dir].limitAvailable;
            data.working[dir] = cell.sides[dir].limitWorking;
        }
    }

    function providerState(
        bytes32 market,
        int24 lower,
        address owner,
        OwnershipRef calldata ref
    ) external view returns (ProviderData memory data) {
        YieldEngine.Cell storage cell = requireMarket(market).cells[PriceGrid.cellAt(lower)];
        OwnershipData memory pool = ownershipData(cell, ref);
        Provider memory p = ProductSum.ownership(cell.accounts, ref).providers[owner];
        data.account = p;
        uint256 age = ProductSum.vestingAge(p.timestamp, block.timestamp);
        for (uint8 dir; dir < 2; ++dir) {
            if (p.shares != 0 && !pool.completed) {
                data.availablePrincipalX36[dir] = ProductSum.shareOf(pool.available[dir], p.shares, pool.shares);
                data.workingPrincipalX36[dir] = ProductSum.shareOf(pool.working[dir], p.shares, pool.shares);
            }
            (uint256 earned, ) = ProductSum.earned(pool.index[dir], p.checkpoint[dir], p.shares, p.remainder[dir]);
            data.fundedYieldX36[dir] = p.owed[dir] + earned;
            data.eligibleYieldX36[dir] = ProductSum.eligibleYield(data.fundedYieldX36[dir], p.completedPaid[dir], age);
        }
        if (ref.domain != 0) {
            (data.proceedsX36, data.proceedsRemainder) = ProductSum.earned(
                pool.proceedsIndex,
                p.proceedsCheckpoint,
                p.shares,
                p.proceedsRemainder
            );
            data.proceedsX36 += p.proceeds;
        }
    }

    function creditState(bytes32 market, int24 lower, address owner) external view returns (Credits memory) {
        return requireMarket(market).cells[PriceGrid.cellAt(lower)].accounts.credits[owner];
    }

    /// @notice Insertion-order owner references, including accounts with zero shares.
    function getProvidePositions(
        address owner,
        uint256 offset,
        uint256 limit
    ) external view returns (ProviderRef[] memory page) {
        ProviderRef[] storage refs = state.provideRefs[owner];
        uint256 count = pageLength(refs.length, offset, limit);
        page = new ProviderRef[](count);
        for (uint256 i; i < count; ++i) page[i] = refs[offset + i];
    }

    /// @notice Insertion-order Rent IDs, including resolved and expired orders.
    function getRentPositions(address owner, uint256 offset, uint256 limit) external view returns (uint256[] memory) {
        return idPage(state.rentIds[owner], offset, limit);
    }

    /// @notice Insertion-order FIFO tickets across ownership domains and directions in one cell.
    function getExitTickets(
        address owner,
        bytes32 market,
        int24 lower,
        uint256 offset,
        uint256 limit
    ) external view returns (uint256[] memory) {
        return idPage(requireMarket(market).cells[PriceGrid.cellAt(lower)].exitTicketIds[owner], offset, limit);
    }

    function idPage(uint256[] storage ids, uint256 offset, uint256 limit) private view returns (uint256[] memory page) {
        uint256 count = pageLength(ids.length, offset, limit);
        page = new uint256[](count);
        for (uint256 i; i < count; ++i) page[i] = ids[offset + i];
    }

    function pageLength(uint256 length, uint256 offset, uint256 limit) private pure returns (uint256) {
        return offset < length ? Math.min(limit, length - offset) : 0;
    }

    function tokenWorkingX36(address token) external view returns (uint256) {
        return state.workingByToken[token];
    }

    /// @notice Remaining amounts after expiry report historical unpaid amounts.
    function orderState(uint256 id) external view returns (OrderState memory data) {
        Order storage order = state.orders[id];
        bool live = block.timestamp < order.end && order.remainingAsset != 0;
        return
            OrderState(
                order.owner,
                order.start,
                order.end,
                order.direction,
                order.market,
                order.cursor,
                order.legs.length,
                order.remainingAsset,
                order.remainingQuote,
                live,
                live ? order.remainingQuote : 0
            );
    }

    function orderLegs(uint256 id, uint256 offset, uint256 count) external view returns (Leg[] memory legs) {
        Order storage order = state.orders[id];
        count = pageLength(order.legs.length, offset, count);
        legs = new Leg[](count);
        for (uint256 i; i < count; ++i) legs[i] = order.legs[offset + i];
    }

    function ticketState(uint256 id) external view returns (Ticket memory) {
        return state.ticketsById[id];
    }

    function fundingCount(bytes32 market, int24 lower, uint8 dir) external view returns (uint256) {
        return requireMarket(market).cells[PriceGrid.cellAt(lower)].accounts.exits[dir].funding.length;
    }

    function fundingRecord(
        bytes32 market,
        int24 lower,
        uint8 dir,
        uint256 ordinal
    ) external view returns (Funding memory) {
        return requireMarket(market).cells[PriceGrid.cellAt(lower)].accounts.exits[dir].funding[ordinal];
    }

    function materializedTicket(uint256 id) external view returns (Funding memory delta, Uint512.Value memory end) {
        Ticket storage t = state.ticketsById[id];
        if (t.owner == address(0)) revert InvalidInput();
        return ProductSum.funded(state.markets[t.market].cells[t.cell].accounts.exits[t.direction], t);
    }
    function requireMarket(bytes32 id) private view returns (YieldEngine.Market storage market) {
        market = state.markets[id];
        if (market.data.tokens[0] == address(0)) revert InvalidInput();
    }

    function clock() private view returns (uint64) {
        if (block.timestamp > type(uint64).max - TERM) revert InvalidState();
        return uint64(block.timestamp);
    }

    function checkDeadline(uint256 time) private view {
        if (block.timestamp > time) revert LimitExceeded();
    }
}
