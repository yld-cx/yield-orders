// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Uint512} from "./Uint512.sol";
import {YieldMath} from "./YieldMath.sol";
import "../Constants.sol";
import {InvalidInput, InvalidState, LimitExceeded, Unauthorized, OwnershipRef} from "../interfaces/YieldTypes.sol";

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
    OwnershipRef ownership;
}

struct Provider {
    uint256 shares;
    uint64 timestamp;
    bool registered;
    Uint512.Value[2] checkpoint;
    uint256[2] remainder;
    uint256[2] owed;
    uint256[2] completedPaid;
    Uint512.Value proceedsCheckpoint;
    uint256 proceedsRemainder;
    uint256 proceeds;
}

struct Credits {
    address exitRecipient;
    uint256[2] vested;
    uint256[2] principal;
    uint256[2] proceedsRemainder;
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
        Uint512.Value proceedsIndex;
        bool completed;
    }

    struct Limit {
        uint256 latest;
        mapping(uint256 => Ownership) generations;
    }

    struct Accounts {
        Ownership range;
        Limit[2] limits;
        mapping(address => Credits) credits;
        Queue[2] exits;
    }

    function ownership(
        Accounts storage accounts,
        OwnershipRef memory ref
    ) internal view returns (Ownership storage pool) {
        if (ref.domain == 0 && ref.generation == 0) return accounts.range;
        if (ref.domain == 0 || ref.domain > 2 || ref.generation == 0) revert InvalidInput();
        Limit storage limit = accounts.limits[ref.domain - 1];
        if (ref.generation > limit.latest) revert InvalidInput();
        return limit.generations[ref.generation];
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
        uint256 limitPrincipal;
        uint256 rangePrincipal;
        uint256 limitQuote;
        uint256 rangeQuote;
        uint256 limitYield;
        uint256 rangeYield;
    }

    function splitQuote(
        uint256 grossQuote,
        uint256 limitPrincipal,
        uint256 principal
    ) internal pure returns (uint256 limitQuote, uint256 rangeQuote) {
        if (principal == 0) return (0, 0);
        uint256 limitGross = Math.mulDiv(grossQuote, limitPrincipal, principal);
        limitQuote = YieldMath.conversionNet(limitGross, LIMIT_FEE_BPS);
        rangeQuote = YieldMath.conversionNet(grossQuote - limitGross, ACTIVE_FEE_BPS);
    }

    function split(
        uint256 principal,
        uint256 grossQuote,
        uint256 yieldX36,
        uint256 pending,
        uint256 limitWorking,
        uint256 activeWorking,
        bool matures
    ) internal pure returns (Settlement memory values) {
        values.exitPrincipal = Math.min(pending, principal);
        uint256 active = principal - values.exitPrincipal;
        if (active != 0) values.limitPrincipal = Math.mulDiv(active, limitWorking, activeWorking);
        values.rangePrincipal = active - values.limitPrincipal;
        if (matures) {
            uint256 exitGross = Math.mulDiv(grossQuote, values.exitPrincipal, principal);
            values.exitQuote = YieldMath.conversionNet(exitGross, EXIT_FEE_BPS);
            (values.limitQuote, values.rangeQuote) = splitQuote(grossQuote - exitGross, values.limitPrincipal, active);
        } else {
            values.exitAsset = values.exitPrincipal;
            values.exitYield = Math.mulDiv(yieldX36, values.exitPrincipal, principal);
            uint256 activeYield = yieldX36 - values.exitYield;
            if (active != 0) values.limitYield = Math.mulDiv(activeYield, values.limitPrincipal, active);
            values.rangeYield = activeYield - values.limitYield;
        }
    }

    function mint(
        Ownership storage cell,
        address owner,
        uint256[2] memory raw,
        uint256[2] calldata minimum,
        uint256[2] memory principal,
        int24[2] memory valuationTicks,
        uint256 budget,
        uint64 nowTime
    ) public {
        Provider storage p = cell.providers[owner];
        checkpoint(cell, p);
        for (uint8 dir; dir < 2; ++dir) {
            if (raw[dir] == 0) {
                if (minimum[dir] != 0) revert LimitExceeded();
                continue;
            }
            uint256 shares = mintAmount(
                cell.shares,
                raw[dir],
                principal[dir],
                principal[1 - dir],
                valuationTicks[dir],
                budget
            );
            if (shares == 0 || shares < minimum[dir] || cell.shares + shares > budget) revert LimitExceeded();
            p.shares += shares;
            if (p.shares < SHARE_UNIT) revert LimitExceeded();
            cell.shares += shares;
            principal[dir] += raw[dir] * UNIT;
        }
        p.timestamp = nowTime;
    }

    function mintLimit(
        Ownership storage pool,
        address owner,
        uint256 raw,
        uint256 minimum,
        uint256 principal,
        uint256 budget,
        uint64 nowTime
    ) public {
        Provider storage p = pool.providers[owner];
        checkpoint(pool, p);
        checkpointProceeds(pool, p);
        uint256 shares = mintAmount(pool.shares, raw, principal, 0, 0, budget);
        if (shares == 0 || shares < minimum || pool.shares + shares > budget) revert LimitExceeded();
        p.shares += shares;
        if (p.shares < SHARE_UNIT) revert LimitExceeded();
        pool.shares += shares;
        p.timestamp = nowTime;
    }

    function mintAmount(
        uint256 supply,
        uint256 raw,
        uint256 own,
        uint256 opposite,
        int24 tick,
        uint256 budget
    ) private pure returns (uint256) {
        if (supply == 0) return raw * SHARE_UNIT;
        Uint512.Value memory value = Uint512.from(own);
        if (opposite != 0) value = value.add(YieldMath.convertUp(YieldMath.priceAt(tick), opposite));
        if (value.isZero()) revert InvalidState();
        Uint512.Value memory numerator = Uint512.mul(raw * UNIT, supply);
        if (numerator.gte(value.mulSmall(budget - supply + 1))) revert LimitExceeded();
        return numerator.div(value);
    }

    function shareOf(uint256 amount, uint256 shares, uint256 supply) internal pure returns (uint256) {
        return Math.mulDiv(amount, shares, supply);
    }

    function burn(
        Ownership storage cell,
        Credits storage credits,
        address owner,
        uint256 shares,
        uint256[2] memory available,
        uint256[2] memory working,
        uint256[2] calldata minimum,
        uint64 nowTime,
        bool limit
    ) public returns (Burn memory result) {
        Provider storage p = cell.providers[owner];
        if (cell.completed || shares == 0 || shares > p.shares || nowTime == p.timestamp) revert InvalidInput();
        uint256 remaining = p.shares - shares;
        if (remaining != 0 && remaining < SHARE_UNIT) revert LimitExceeded();
        checkpoint(cell, p);
        if (limit) checkpointProceeds(cell, p);
        result.age = uint64(vestingAge(p.timestamp, nowTime));
        for (uint8 dir; dir < 2; ++dir) {
            uint256 attributable = shareOf(p.owed[dir], shares, p.shares);
            uint256 vested = vestedAt(attributable, result.age);
            p.owed[dir] -= attributable;
            credits.vested[dir] += vested;
            result.forfeited[dir] = attributable - vested;
            if (remaining == 0) p.remainder[dir] = 0;
            uint256 immediate = shareOf(available[dir], shares, cell.shares);
            if (immediate < minimum[dir]) revert LimitExceeded();
            credits.principal[dir] += immediate;
            result.immediate[dir] = immediate;
            result.pending[dir] = shareOf(working[dir], shares, cell.shares);
        }
        p.shares = remaining;
        cell.shares -= shares;
        if (!limit && cell.shares == 0) delete cell.index;
    }

    function accrue(Uint512.Value storage index, uint256 amount, uint256 shares) private {
        if (amount == 0) return;
        (Uint512.Value memory increment, ) = Uint512.mul(amount, INDEX_SCALE).divWord(shares);
        Uint512.Value memory next = index.add(increment);
        index.hi = next.hi;
        index.lo = next.lo;
    }

    function convert(Ownership storage pool, uint256 quote) public {
        accrue(pool.proceedsIndex, quote, pool.shares);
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
        if (shares == 0) return (0, remainder);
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

    function checkpointProceeds(Ownership storage pool, Provider storage p) private {
        (uint256 amount, uint256 remainder) = earned(
            pool.proceedsIndex,
            p.proceedsCheckpoint,
            p.shares,
            p.proceedsRemainder
        );
        p.proceeds += amount;
        p.proceedsRemainder = remainder;
        p.proceedsCheckpoint = pool.proceedsIndex;
    }

    function eligibleYield(uint256 owed, uint256 completedPaid, uint256 age) internal pure returns (uint256) {
        return vestedAt(owed + completedPaid, age) - completedPaid;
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
        uint64 deadline,
        OwnershipRef memory ref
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
        ticket.ownership = ref;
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

    function crystallize(
        Accounts storage accounts,
        Credits storage credits,
        Ticket storage t
    ) private returns (uint256 forfeited) {
        (Funding memory delta, Uint512.Value memory end) = funded(accounts.exits[t.direction], t);
        if (t.processed.gte(end)) return 0;
        t.processed = end;
        credits.principal[t.direction] += delta.asset.narrow();
        credits.principal[1 - t.direction] += delta.quote.narrow();
        uint256 vested;
        (vested, forfeited) = ticketVesting(t.vestedProcessed, t.forfeitedProcessed, delta.yieldAmount.narrow(), t.age);
        credits.vested[t.direction] += vested;
        t.vestedProcessed += vested;
        t.forfeitedProcessed += forfeited;
    }

    function fund(
        Accounts storage accounts,
        uint8 dir,
        uint256 principal,
        uint256 grossQuote,
        uint256 yieldX36,
        uint256 pending,
        uint256 limitWorking,
        uint256 activeWorking,
        bool matures
    ) public returns (Settlement memory allocation, uint256 ordinal) {
        allocation = split(principal, grossQuote, yieldX36, pending, limitWorking, activeWorking, matures);
        if (allocation.exitPrincipal != 0) {
            Queue storage queue = accounts.exits[dir];
            ordinal = queue.funding.length;
            append(queue, allocation.exitPrincipal, allocation.exitAsset, allocation.exitQuote, allocation.exitYield);
        }
        accrue(accounts.range.index[dir], allocation.rangeYield, accounts.range.shares);
        if (allocation.limitYield != 0 || allocation.limitQuote != 0) {
            Limit storage limit = accounts.limits[dir];
            Ownership storage pool = limit.generations[limit.latest];
            accrue(pool.index[dir], allocation.limitYield, pool.shares);
            accrue(pool.proceedsIndex, allocation.limitQuote, pool.shares);
        }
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

    function validateClaimOrder(OwnershipRef[] calldata refs) internal pure {
        for (uint256 i = 1; i < refs.length; ++i) {
            OwnershipRef calldata previous = refs[i - 1];
            OwnershipRef calldata current = refs[i];
            if (
                current.domain < previous.domain ||
                (current.domain == previous.domain && current.generation <= previous.generation)
            ) revert InvalidInput();
        }
    }

    function claim(
        Accounts storage accounts,
        mapping(uint256 => Ticket) storage allTickets,
        uint256[] calldata selected,
        OwnershipRef[] calldata refs,
        Claim memory request
    ) public returns (uint256[2] memory raw, uint256[2] memory forfeited) {
        validateClaimOrder(refs);
        Credits storage credits = accounts.credits[request.owner];
        for (uint256 i; i < selected.length; ++i) {
            Ticket storage t = allTickets[selected[i]];
            if (t.owner != request.owner || t.market != request.market || t.cell != request.cell) revert Unauthorized();
            forfeited[t.direction] += crystallize(accounts, credits, t);
        }
        uint256[2][] memory eligible = new uint256[2][](request.active ? refs.length : 0);
        uint256[2] memory total;
        for (uint256 i; i < refs.length; ++i) {
            OwnershipRef calldata ref = refs[i];
            Ownership storage pool = ownership(accounts, ref);
            Provider storage p = pool.providers[request.owner];
            if (!p.registered) revert Unauthorized();
            if (request.principal && ref.domain != 0) poolProceeds(pool, p, credits, 2 - ref.domain);
            if (!request.active) continue;
            checkpoint(pool, p);
            uint256 age = vestingAge(p.timestamp, request.nowTime);
            if (pool.completed) {
                for (uint8 dir; dir < 2; ++dir) {
                    if (request.mask & (1 << dir) == 0) continue;
                    uint256 vested = eligibleYield(p.owed[dir], p.completedPaid[dir], age);
                    if (vested == 0) continue;
                    p.owed[dir] -= vested;
                    p.completedPaid[dir] += vested;
                    credits.vested[dir] += vested;
                }
                continue;
            }
            for (uint8 dir; dir < 2; ++dir) {
                eligible[i][dir] = vestedAt(p.owed[dir], age);
                total[dir] += eligible[i][dir];
            }
            if (p.shares != 0 && age < TERM) p.timestamp = request.nowTime;
        }
        for (uint8 dir; dir < 2; ++dir) {
            if (request.mask & (1 << dir) == 0) continue;
            uint256 vested = request.collectYield ? credits.vested[dir] : 0;
            raw[dir] = (vested + total[dir] + (request.principal ? credits.principal[dir] : 0)) / UNIT;
            uint256 payout = raw[dir] * UNIT;
            uint256 fromVested = Math.min(vested, payout);
            credits.vested[dir] -= fromVested;
            payout -= fromVested;
            for (uint256 i; i < eligible.length && payout != 0; ++i) {
                uint256 fromYield = Math.min(eligible[i][dir], payout);
                if (fromYield == 0) continue;
                Ownership storage pool = ownership(accounts, refs[i]);
                Provider storage p = pool.providers[request.owner];
                p.owed[dir] -= fromYield;
                payout -= fromYield;
            }
            credits.principal[dir] -= payout;
        }
    }

    function poolProceeds(Ownership storage pool, Provider storage p, Credits storage credits, uint8 token) private {
        checkpointProceeds(pool, p);
        uint256 remainder = credits.proceedsRemainder[token] + p.proceedsRemainder;
        credits.principal[token] += p.proceeds + remainder / INDEX_SCALE;
        credits.proceedsRemainder[token] = remainder % INDEX_SCALE;
        p.proceeds = 0;
        p.proceedsRemainder = 0;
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
