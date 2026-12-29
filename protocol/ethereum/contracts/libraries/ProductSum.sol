// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Uint512} from "./Uint512.sol";
import {YieldMath} from "./YieldMath.sol";
import "../Constants.sol";
import {InvalidInput, InvalidState, LimitExceeded, Unauthorized} from "../interfaces/YieldTypes.sol";

struct Funding {
    Uint512.Value end;
    Uint512.Value asset;
    Uint512.Value quote;
    Uint512.Value yieldAmount;
}

struct Ticket {
    address owner;
    uint64 deadline;
    uint64 age;
    uint16 cell;
    uint8 direction;
    bytes32 market;
    Uint512.Value start;
    Uint512.Value end;
    Uint512.Value processed;
    uint256 vestedProcessed;
    uint256 forfeitedProcessed;
}

struct Provider {
    address exitRecipient;
    uint256 shares;
    uint64 timestamp;
    Uint512.Value[2] checkpoint;
    uint256[2] remainder;
    uint256[2] owed;
    uint256[2] vested;
    uint256[2] principal;
}

library ProductSum {
    using Uint512 for Uint512.Value;

    struct Queue {
        Uint512.Value issued;
        Funding[] funding;
    }

    struct Ownership {
        uint256 shares;
        Uint512.Value[2] index;
        mapping(address => Provider) providers;
        Queue[2] exits;
    }

    struct Burn {
        uint256[2] immediate;
        uint256[2] pending;
        uint256[2] forfeited;
        uint64 age;
    }

    struct Settlement {
        uint256 exitPrincipal;
        uint256 exitAsset;
        uint256 exitQuote;
        uint256 exitYield;
        uint256 activeAsset;
        uint256 activeQuote;
        uint256 activeYield;
    }

    function split(
        uint256 principal,
        uint256 grossQuote,
        uint256 yieldX36,
        uint256 pending,
        bool matures
    ) internal pure returns (Settlement memory values) {
        values.exitPrincipal = Math.min(pending, principal);
        if (matures) {
            uint256 exitGross = Math.mulDiv(grossQuote, values.exitPrincipal, principal);
            values.exitQuote = YieldMath.conversionNet(exitGross, EXIT_FEE_BPS);
            values.activeQuote = YieldMath.conversionNet(grossQuote - exitGross, ACTIVE_FEE_BPS);
        } else {
            values.exitAsset = values.exitPrincipal;
            values.activeAsset = principal - values.exitAsset;
            values.exitYield = Math.mulDiv(yieldX36, values.exitPrincipal, principal);
            values.activeYield = yieldX36 - values.exitYield;
        }
    }

    function mint(
        Ownership storage cell,
        address owner,
        uint256[2] memory raw,
        uint256[2] calldata minimum,
        uint256[2] memory principal,
        int24[2] memory valuationTicks,
        uint64 nowTime
    ) internal returns (uint256) {
        Provider storage p = cell.providers[owner];
        checkpoint(cell, p);
        for (uint8 dir; dir < 2; ++dir) {
            if (raw[dir] == 0) {
                if (minimum[dir] != 0) revert LimitExceeded();
                continue;
            }
            uint256 shares = mintAmount(cell.shares, raw[dir], principal[dir], principal[1 - dir], valuationTicks[dir]);
            if (shares == 0 || shares < minimum[dir] || cell.shares + shares > MAX_TOTAL_SHARES) revert LimitExceeded();
            p.shares += shares;
            if (p.shares < SHARE_UNIT) revert LimitExceeded();
            cell.shares += shares;
            principal[dir] += raw[dir] * UNIT;
        }
        p.timestamp = nowTime;
        return p.shares;
    }

    function mintAmount(
        uint256 supply,
        uint256 raw,
        uint256 own,
        uint256 opposite,
        int24 tick
    ) private pure returns (uint256) {
        if (supply == 0) return raw * SHARE_UNIT;
        Uint512.Value memory value = Uint512.from(own);
        if (opposite != 0) value = value.add(YieldMath.convertUp(YieldMath.priceAt(tick), opposite));
        if (value.isZero()) revert InvalidState();
        Uint512.Value memory numerator = Uint512.mul(raw * UNIT, supply);
        if (numerator.gte(value.mulSmall(MAX_TOTAL_SHARES - supply + 1))) revert LimitExceeded();
        return numerator.div(value);
    }

    function shareOf(uint256 amount, uint256 shares, uint256 supply) internal pure returns (uint256) {
        return Math.mulDiv(amount, shares, supply);
    }

    function burn(
        Ownership storage cell,
        address owner,
        uint256 shares,
        uint256[2] memory available,
        uint256[2] memory working,
        uint256[2] calldata minimum,
        uint64 nowTime
    ) internal returns (Burn memory result) {
        Provider storage p = cell.providers[owner];
        if (shares == 0 || shares > p.shares || nowTime == p.timestamp) revert InvalidInput();
        uint256 remaining = p.shares - shares;
        if (remaining != 0 && remaining < SHARE_UNIT) revert LimitExceeded();
        checkpoint(cell, p);
        result.age = uint64(vestingAge(p.timestamp, nowTime));
        for (uint8 dir; dir < 2; ++dir) {
            uint256 attributable = shareOf(p.owed[dir], shares, p.shares);
            uint256 vested = vestedAt(attributable, result.age);
            p.owed[dir] -= attributable;
            p.vested[dir] += vested;
            result.forfeited[dir] = attributable - vested;
            if (remaining == 0) p.remainder[dir] = 0;
            uint256 immediate = shareOf(available[dir], shares, cell.shares);
            if (immediate < minimum[dir]) revert LimitExceeded();
            p.principal[dir] += immediate;
            result.immediate[dir] = immediate;
            result.pending[dir] = shareOf(working[dir], shares, cell.shares);
        }
        p.shares = remaining;
        cell.shares -= shares;
        if (cell.shares == 0) delete cell.index;
    }

    function gain(Ownership storage cell, uint8 dir, uint256 yieldX36) private {
        if (yieldX36 == 0) return;
        (Uint512.Value memory increment, ) = Uint512.mul(yieldX36, INDEX_SCALE).divWord(cell.shares);
        cell.index[dir] = cell.index[dir].add(increment);
    }

    function vestingAge(uint256 timestamp, uint256 nowTime) internal pure returns (uint256) {
        return Math.min(TERM, nowTime - timestamp);
    }

    function vestedAt(uint256 owed, uint256 age) internal pure returns (uint256) {
        return Math.mulDiv(owed, age, TERM);
    }

    function earned(
        Uint512.Value memory current,
        Uint512.Value memory prior,
        uint256 shares,
        uint256 remainder
    ) internal pure returns (uint256 amount, uint256 residual) {
        if (shares == 0) return (0, 0);
        Uint512.Value memory numerator = current.sub(prior).mulSmall(shares).add(Uint512.from(remainder));
        (amount, residual) = Uint512.divPair(numerator.hi, numerator.lo, INDEX_SCALE);
    }

    function checkpoint(Ownership storage cell, Provider storage p) private {
        for (uint8 dir; dir < 2; ++dir) {
            Uint512.Value memory index = cell.index[dir];
            (uint256 amount, uint256 remainder) = earned(index, p.checkpoint[dir], p.shares, p.remainder[dir]);
            p.owed[dir] += amount;
            p.remainder[dir] = remainder;
            p.checkpoint[dir] = index;
        }
    }

    function debit(
        Ownership storage cell,
        address owner,
        uint8 mask,
        bool collect,
        bool active,
        bool principal,
        uint64 nowTime
    ) private returns (uint256[2] memory raw) {
        Provider storage p = cell.providers[owner];
        uint256 age = vestingAge(p.timestamp, nowTime);
        if (active) checkpoint(cell, p);
        for (uint8 dir; dir < 2; ++dir) {
            if (mask & (1 << dir) == 0) continue;
            uint256 eligible = active ? vestedAt(p.owed[dir], age) : 0;
            uint256 credit = collect ? p.vested[dir] : 0;
            raw[dir] = (credit + eligible + (principal ? p.principal[dir] : 0)) / UNIT;
            uint256 payout = raw[dir] * UNIT;
            uint256 fromCredit = Math.min(credit, payout);
            uint256 fromActive = Math.min(eligible, payout - fromCredit);
            p.vested[dir] -= fromCredit;
            p.owed[dir] -= fromActive;
            p.principal[dir] -= payout - fromCredit - fromActive;
        }
        if (active && p.shares != 0 && age < TERM) p.timestamp = nowTime;
    }

    function issue(
        Queue storage queue,
        Ticket storage ticket,
        bytes32 market,
        uint16 id,
        uint8 dir,
        address owner,
        uint256 pending,
        uint64 age,
        uint64 deadline
    ) internal {
        ticket.owner = owner;
        ticket.deadline = deadline;
        ticket.age = age;
        ticket.cell = id;
        ticket.direction = dir;
        ticket.market = market;
        ticket.start = queue.issued;
        ticket.end = ticket.start.add(Uint512.from(pending));
        ticket.processed = ticket.start;
        queue.issued = ticket.end;
    }

    function ticketVesting(
        uint256 vestedProcessed,
        uint256 forfeitedProcessed,
        uint256 newYield,
        uint256 age
    ) internal pure returns (uint256 newVested, uint256 newForfeited) {
        uint256 total = vestedProcessed + forfeitedProcessed + newYield;
        uint256 vested = vestedAt(total, age);
        newVested = vested - vestedProcessed;
        newForfeited = total - vested - forfeitedProcessed;
    }

    function crystallize(Ownership storage cell, Ticket storage t) private returns (uint256 forfeited) {
        (Funding memory delta, Uint512.Value memory end) = funded(cell.exits[t.direction], t);
        if (t.processed.gte(end)) return 0;
        t.processed = end;
        Provider storage p = cell.providers[t.owner];
        p.principal[t.direction] += delta.asset.narrow();
        p.principal[1 - t.direction] += delta.quote.narrow();
        uint256 vested;
        (vested, forfeited) = ticketVesting(t.vestedProcessed, t.forfeitedProcessed, delta.yieldAmount.narrow(), t.age);
        p.vested[t.direction] += vested;
        t.vestedProcessed += vested;
        t.forfeitedProcessed += forfeited;
    }

    function fund(
        Ownership storage cell,
        uint8 dir,
        uint256 principal,
        uint256 grossQuote,
        uint256 yieldX36,
        uint256 pending,
        bool matures
    ) internal returns (Settlement memory allocation, uint256 ordinal) {
        allocation = split(principal, grossQuote, yieldX36, pending, matures);
        if (allocation.exitPrincipal != 0) {
            Queue storage queue = cell.exits[dir];
            ordinal = queue.funding.length;
            append(queue, allocation.exitPrincipal, allocation.exitAsset, allocation.exitQuote, allocation.exitYield);
        }
        gain(cell, dir, allocation.activeYield);
    }

    struct Claim {
        bytes32 market;
        uint16 cell;
        address owner;
        uint8 mask;
        bool collectYield;
        bool active;
        bool principal;
        uint64 nowTime;
    }

    function claim(
        Ownership storage cell,
        mapping(uint256 => Ticket) storage allTickets,
        uint256[] calldata selected,
        Claim memory request
    ) internal returns (uint256[2] memory raw, uint256[2] memory forfeited) {
        for (uint256 i; i < selected.length; ++i) {
            Ticket storage t = allTickets[selected[i]];
            if (t.owner != request.owner || t.market != request.market || t.cell != request.cell) revert Unauthorized();
            forfeited[t.direction] += crystallize(cell, t);
        }
        raw = debit(
            cell,
            request.owner,
            request.mask,
            request.collectYield,
            request.active,
            request.principal,
            request.nowTime
        );
    }

    // The FIFO ledger indexes cumulative funding by retired pending principal.

    function tail(Queue storage queue) internal view returns (Funding memory value) {
        uint256 count = queue.funding.length;
        if (count != 0) value = queue.funding[count - 1];
    }

    function append(
        Queue storage queue,
        uint256 principal,
        uint256 asset,
        uint256 quote,
        uint256 yieldAmount
    ) internal returns (Uint512.Value memory end) {
        Funding memory prior = tail(queue);
        end = prior.end.add(Uint512.from(principal));
        queue.funding.push(
            Funding(
                end,
                prior.asset.add(Uint512.from(asset)),
                prior.quote.add(Uint512.from(quote)),
                prior.yieldAmount.add(Uint512.from(yieldAmount))
            )
        );
    }

    function funded(
        Queue storage queue,
        Ticket storage t
    ) internal view returns (Funding memory delta, Uint512.Value memory end) {
        end = tail(queue).end;
        if (!end.gte(t.processed)) return (delta, t.processed);
        if (end.gte(t.end)) end = t.end;
        if (t.processed.gte(end)) return (delta, end);
        Funding memory upper = prefix(queue, end);
        Funding memory lower = prefix(queue, t.processed);
        delta.asset = upper.asset.sub(lower.asset);
        delta.quote = upper.quote.sub(lower.quote);
        delta.yieldAmount = upper.yieldAmount.sub(lower.yieldAmount);
    }

    function prefix(Queue storage queue, Uint512.Value memory z) internal view returns (Funding memory) {
        Funding memory prior;
        if (z.isZero()) return prior;
        uint256 hi = queue.funding.length - 1;
        Funding memory last = queue.funding[hi];
        if (z.gte(last.end)) {
            if (!last.end.gte(z)) revert InvalidState();
            return last;
        }
        uint256 lo;
        // A lower-bound search halves the uint256 ordinal interval on every step.
        while (lo < hi) {
            uint256 mid = lo + (hi - lo) / 2;
            if (queue.funding[mid].end.gte(z)) hi = mid;
            else lo = mid + 1;
        }
        Funding memory record = queue.funding[lo];
        if (lo != 0) prior = queue.funding[lo - 1];
        uint256 width = record.end.sub(prior.end).narrow();
        uint256 offset = z.sub(prior.end).narrow();
        return
            Funding(
                z,
                interpolate(prior.asset, record.asset, offset, width),
                interpolate(prior.quote, record.quote, offset, width),
                interpolate(prior.yieldAmount, record.yieldAmount, offset, width)
            );
    }

    function interpolate(
        Uint512.Value memory a,
        Uint512.Value memory b,
        uint256 offset,
        uint256 width
    ) private pure returns (Uint512.Value memory) {
        return a.add(Uint512.from(Math.mulDiv(b.sub(a).narrow(), offset, width)));
    }
}
