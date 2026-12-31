// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Uint512} from "./Uint512.sol";
import {ProductSumMath} from "./ProductSumMath.sol";
import {YieldMath} from "./YieldMath.sol";
import "../Constants.sol";
import {
    InvalidInput,
    InvalidState,
    LimitExceeded,
    Unauthorized,
    OwnershipRef,
    ProviderData
} from "../interfaces/YieldTypes.sol";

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

struct RangeProvider {
    uint256 shares;
    uint64 timestamp;
    bool registered;
    Uint512.Value[2] checkpoint;
    uint256[2] remainder;
    uint256[2] owed;
}

struct Credits {
    address exitRecipient;
    uint256[2] vested;
    uint256[2] principal;
}

library ProductSum {
    using Uint512 for Uint512.Value;

    struct Queue {
        Uint512.Value issued;
        Funding[] funding;
    }

    struct Range {
        uint256 shares;
        Uint512.Value[2] index;
        mapping(address => RangeProvider) providers;
    }

    struct LimitProvider {
        uint256 principal;
        uint256 product;
        uint256 scale;
        Uint512.Value[2] checkpoint;
        uint256 owed;
        uint256 proceeds;
        uint256 completedPaid;
        uint64 timestamp;
        bool registered;
    }

    struct Generation {
        uint256 product;
        // A funding or settlement event advances this by at most eight.
        uint256 scale;
        bool completed;
        mapping(uint256 => Uint512.Value[2]) sums;
        mapping(address => LimitProvider) providers;
    }

    struct Limit {
        uint256 latest;
        mapping(uint256 => Generation) generations;
    }

    struct Accounts {
        Range range;
        Limit[2] limits;
        mapping(address => Credits) credits;
        Queue[2] exits;
    }

    function generation(Accounts storage accounts, OwnershipRef memory ref) internal view returns (Generation storage) {
        if (ref.domain == 0 || ref.domain > 2 || ref.generation == 0) revert InvalidInput();
        Limit storage limit = accounts.limits[ref.domain - 1];
        if (ref.generation > limit.latest) revert InvalidInput();
        return limit.generations[ref.generation];
    }

    function validateRange(OwnershipRef memory ref) internal pure {
        if (ref.generation != 0) revert InvalidInput();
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
        Range storage cell,
        address owner,
        uint256[2] memory raw,
        uint256[2] calldata minimum,
        uint256[2] memory principal,
        int24[2] memory valuationTicks,
        uint64 nowTime
    ) public {
        RangeProvider storage p = cell.providers[owner];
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
                MAX_RANGE_SHARES
            );
            if (shares == 0 || shares < minimum[dir] || cell.shares + shares > MAX_RANGE_SHARES) revert LimitExceeded();
            p.shares += shares;
            cell.shares += shares;
            principal[dir] += raw[dir] * UNIT;
        }
        if (p.shares < SHARE_UNIT) revert LimitExceeded();
        p.timestamp = nowTime;
    }

    function mintLimit(
        Limit storage limit,
        address owner,
        uint256 principal,
        uint64 nowTime
    ) public returns (uint256 amount, bool registered) {
        if (limit.latest == 0 || limit.generations[limit.latest].completed) {
            limit.generations[++limit.latest].product = P_PRECISION;
        }
        Generation storage pool = limit.generations[limit.latest];
        LimitProvider storage p = pool.providers[owner];
        checkpointLimit(pool, p);
        p.principal += principal;
        p.timestamp = nowTime;
        registered = p.registered;
        p.registered = true;
        amount = p.principal;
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

    function exitAmount(
        uint256 amount,
        uint256 balance,
        uint256 timestamp,
        uint256 nowTime,
        bool isRange
    ) internal pure returns (uint256) {
        if (amount == type(uint256).max) amount = balance;
        if (amount == 0 || amount > balance || nowTime <= timestamp) revert InvalidInput();
        if (isRange && amount != balance && balance - amount < SHARE_UNIT) revert LimitExceeded();
        return amount;
    }

    function splitLimit(uint256 amount, uint256 available, uint256 working) internal pure returns (uint256, uint256) {
        if (amount == 0) return (0, 0);
        uint256 immediate = Math.mulDiv(available, amount, available + working);
        return (immediate, amount - immediate);
    }

    function burn(
        Accounts storage accounts,
        OwnershipRef calldata ref,
        address owner,
        uint256 amount,
        uint256[2] memory available,
        uint256[2] memory working,
        uint256[2] calldata minimum,
        uint64 nowTime
    ) public returns (Burn memory result, uint256 remaining) {
        Credits storage credits = accounts.credits[owner];
        if (ref.domain != 0) {
            Generation storage pool = generation(accounts, ref);
            LimitProvider storage p = pool.providers[owner];
            if (pool.completed || !p.registered) revert InvalidInput();
            checkpointLimit(pool, p);
            amount = exitAmount(amount, p.principal, p.timestamp, nowTime, false);
            result.age = uint64(vestingAge(p.timestamp, nowTime));
            uint8 dir = ref.domain - 1;
            (result.immediate[dir], result.pending[dir]) = splitLimit(amount, available[dir], working[dir]);
            if (result.immediate[dir] < minimum[dir] || minimum[1 - dir] != 0) revert LimitExceeded();
            uint256 attributable = Math.mulDiv(p.owed, amount, p.principal);
            p.owed -= attributable;
            result.forfeited[dir] = creditExit(credits, dir, result.immediate[dir], attributable, result.age);
            remaining = p.principal - amount;
            p.principal = remaining;
            return (result, remaining);
        }

        validateRange(ref);
        Range storage range = accounts.range;
        RangeProvider storage provider = range.providers[owner];
        amount = exitAmount(amount, provider.shares, provider.timestamp, nowTime, true);
        checkpoint(range, provider);
        result.age = uint64(vestingAge(provider.timestamp, nowTime));
        remaining = provider.shares - amount;
        for (uint8 dir; dir < 2; ++dir) {
            uint256 attributable = shareOf(provider.owed[dir], amount, provider.shares);
            provider.owed[dir] -= attributable;
            if (remaining == 0) provider.remainder[dir] = 0;
            uint256 immediate = shareOf(available[dir], amount, range.shares);
            if (immediate < minimum[dir]) revert LimitExceeded();
            result.immediate[dir] = immediate;
            result.pending[dir] = shareOf(working[dir], amount, range.shares);
            result.forfeited[dir] = creditExit(credits, dir, immediate, attributable, result.age);
        }
        provider.shares = remaining;
        range.shares -= amount;
        if (range.shares == 0) delete range.index;
    }

    function creditExit(
        Credits storage credits,
        uint8 dir,
        uint256 immediate,
        uint256 attributable,
        uint64 age
    ) private returns (uint256) {
        uint256 vested = vestedAt(attributable, age);
        credits.vested[dir] += vested;
        credits.principal[dir] += immediate;
        return attributable - vested;
    }

    function accrue(Uint512.Value storage index, uint256 amount, uint256 shares) private {
        if (amount == 0) return;
        (Uint512.Value memory increment, ) = Uint512.mul(amount, INDEX_SCALE).divWord(shares);
        Uint512.Value memory next = index.add(increment);
        index.hi = next.hi;
        index.lo = next.lo;
    }

    function convert(Limit storage limit, uint256 quote, uint256 beforePrincipal, uint256 consumed) public {
        Generation storage pool = limit.generations[limit.latest];
        accrueLimit(pool, 1, quote, beforePrincipal);
        deplete(pool, beforePrincipal, consumed);
    }

    function accrueLimit(Generation storage pool, uint256 stream, uint256 amount, uint256 principal) private {
        if (amount == 0) return;
        if (principal == 0 || principal > MAX_ACCOUNTING_AMOUNT * UNIT || pool.completed) revert InvalidState();
        Uint512.Value storage sum = pool.sums[pool.scale][stream];
        Uint512.Value memory next = sum.add(ProductSumMath.fundingDelta(amount, pool.product, principal));
        sum.hi = next.hi;
        sum.lo = next.lo;
    }

    function deplete(Generation storage pool, uint256 beforePrincipal, uint256 consumed) private {
        if (consumed == beforePrincipal) return; // Freeze the final sums and product. Engine marks completion.
        uint256 jump;
        (pool.product, jump) = ProductSumMath.depletedProduct(
            pool.product,
            beforePrincipal,
            beforePrincipal - consumed
        );
        pool.scale += jump;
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

    function checkpoint(Range storage cell, RangeProvider storage p) private {
        for (uint8 dir; dir < 2; ++dir) {
            Uint512.Value memory index = cell.index[dir];
            (uint256 amount, uint256 remainder) = earned(index, p.checkpoint[dir], p.shares, p.remainder[dir]);
            p.owed[dir] += amount;
            p.remainder[dir] = remainder;
            p.checkpoint[dir] = index;
        }
    }

    function materializeLimit(
        Generation storage pool,
        LimitProvider storage p
    ) private view returns (uint256 principal, uint256 owed, uint256 proceeds) {
        owed = p.owed;
        proceeds = p.proceeds;
        uint256 initial = p.principal;
        if (initial == 0) return (0, owed, proceeds);
        uint256 distance = pool.scale - p.scale;
        if (!pool.completed) principal = ProductSumMath.principalX36(initial, p.product, pool.product, distance);
        uint256 span = Math.min(MAX_SCALE_SPAN, distance);
        owed += limitGain(pool, p, initial, span, 0);
        proceeds += limitGain(pool, p, initial, span, 1);
    }

    function limitGain(
        Generation storage pool,
        LimitProvider storage p,
        uint256 initial,
        uint256 span,
        uint256 stream
    ) private view returns (uint256) {
        Uint512.Value[19] memory deltas;
        uint256 start = p.scale;
        deltas[0] = pool.sums[start][stream].sub(p.checkpoint[stream]);
        for (uint256 i = 1; i <= span; ++i) deltas[i] = pool.sums[start + i][stream];
        return ProductSumMath.accruedGainX36(initial, p.product, span, deltas).narrow();
    }

    function checkpointLimit(Generation storage pool, LimitProvider storage p) private {
        (p.principal, p.owed, p.proceeds) = materializeLimit(pool, p);
        p.product = pool.product;
        p.scale = pool.scale;
        p.checkpoint = pool.sums[pool.scale];
    }

    function providerData(
        Accounts storage accounts,
        OwnershipRef calldata ref,
        address owner,
        uint256[2] memory available,
        uint256[2] memory working
    ) public view returns (ProviderData memory data) {
        if (ref.domain == 0) {
            validateRange(ref);
            Range storage range = accounts.range;
            RangeProvider storage p = range.providers[owner];
            data.account.shares = p.shares;
            data.account.timestamp = p.timestamp;
            data.account.registered = p.registered;
            uint256 age = vestingAge(p.timestamp, block.timestamp);
            for (uint8 dir; dir < 2; ++dir) {
                if (p.shares != 0) {
                    data.availablePrincipalX36[dir] = shareOf(available[dir], p.shares, range.shares);
                    data.workingPrincipalX36[dir] = shareOf(working[dir], p.shares, range.shares);
                }
                (uint256 gain, ) = earned(range.index[dir], p.checkpoint[dir], p.shares, p.remainder[dir]);
                data.fundedYieldX36[dir] = p.owed[dir] + gain;
                data.eligibleYieldX36[dir] = vestedAt(data.fundedYieldX36[dir], age);
            }
        } else {
            Generation storage pool = generation(accounts, ref);
            LimitProvider storage p = pool.providers[owner];
            uint8 dir = ref.domain - 1;
            data.completed = pool.completed;
            data.account.timestamp = p.timestamp;
            data.account.registered = p.registered;
            data.account.completedPaid[dir] = p.completedPaid;
            (uint256 principal, uint256 owed, uint256 proceeds) = materializeLimit(pool, p);
            data.account.principalX36 = principal;
            data.proceedsX36 = proceeds;
            (data.availablePrincipalX36[dir], data.workingPrincipalX36[dir]) = splitLimit(
                principal,
                available[dir],
                working[dir]
            );
            data.fundedYieldX36[dir] = owed;
            data.eligibleYieldX36[dir] = eligibleYield(owed, p.completedPaid, vestingAge(p.timestamp, block.timestamp));
        }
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
        uint256 limitPrincipal,
        bool matures
    ) public returns (Settlement memory allocation, uint256 ordinal) {
        allocation = split(principal, grossQuote, yieldX36, pending, limitWorking, activeWorking, matures);
        if (allocation.exitPrincipal != 0) {
            Queue storage queue = accounts.exits[dir];
            ordinal = queue.funding.length;
            append(queue, allocation.exitPrincipal, allocation.exitAsset, allocation.exitQuote, allocation.exitYield);
        }
        accrue(accounts.range.index[dir], allocation.rangeYield, accounts.range.shares);
        if (allocation.limitPrincipal != 0) {
            Limit storage limit = accounts.limits[dir];
            Generation storage pool = limit.generations[limit.latest];
            accrueLimit(pool, 0, allocation.limitYield, limitPrincipal);
            accrueLimit(pool, 1, allocation.limitQuote, limitPrincipal);
            if (matures) deplete(pool, limitPrincipal, allocation.limitPrincipal);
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

    function validateTickets(uint256[] calldata selected) internal pure {
        for (uint256 i = 1; i < selected.length; ++i) {
            if (selected[i] <= selected[i - 1]) revert InvalidInput();
        }
    }

    function requireTicket(
        mapping(uint256 => Ticket) storage allTickets,
        uint256 id
    ) internal view returns (Ticket storage t) {
        t = allTickets[id];
        if (t.owner == address(0)) revert InvalidInput();
    }

    function claim(
        Accounts storage accounts,
        mapping(uint256 => Ticket) storage allTickets,
        uint256[] calldata selected,
        OwnershipRef[] calldata refs,
        Claim memory request
    ) public returns (uint256[2] memory raw, uint256[2] memory forfeited) {
        validateClaimOrder(refs);
        validateTickets(selected);
        Credits storage credits = accounts.credits[request.owner];
        for (uint256 i; i < selected.length; ++i) {
            Ticket storage t = requireTicket(allTickets, selected[i]);
            if (t.owner != request.owner || t.market != request.market || t.cell != request.cell) revert Unauthorized();
            forfeited[t.direction] += crystallize(accounts, credits, t);
        }
        uint256[2][] memory eligible = new uint256[2][](request.active ? refs.length : 0);
        uint256[2] memory total;
        for (uint256 i; i < refs.length; ++i) {
            OwnershipRef calldata ref = refs[i];
            uint256[2] memory gains = claimOwnership(accounts, credits, ref, request);
            if (!request.active) continue;
            eligible[i] = gains;
            total[0] += gains[0];
            total[1] += gains[1];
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
                OwnershipRef calldata ref = refs[i];
                if (ref.domain == 0) accounts.range.providers[request.owner].owed[dir] -= fromYield;
                else generation(accounts, ref).providers[request.owner].owed -= fromYield;
                payout -= fromYield;
            }
            credits.principal[dir] -= payout;
        }
    }

    function claimOwnership(
        Accounts storage accounts,
        Credits storage credits,
        OwnershipRef calldata ref,
        Claim memory request
    ) private returns (uint256[2] memory eligible) {
        if (ref.domain == 0) {
            validateRange(ref);
            RangeProvider storage p = accounts.range.providers[request.owner];
            if (!p.registered) revert Unauthorized();
            if (!request.active) return eligible;
            checkpoint(accounts.range, p);
            uint256 rangeAge = vestingAge(p.timestamp, request.nowTime);
            eligible = [vestedAt(p.owed[0], rangeAge), vestedAt(p.owed[1], rangeAge)];
            if (p.shares != 0 && rangeAge < TERM) p.timestamp = request.nowTime;
            return eligible;
        }

        Generation storage pool = generation(accounts, ref);
        LimitProvider storage provider = pool.providers[request.owner];
        if (!provider.registered) revert Unauthorized();
        if (request.active || request.principal) checkpointLimit(pool, provider);
        uint8 dir = ref.domain - 1;
        if (request.principal) {
            credits.principal[1 - dir] += provider.proceeds;
            provider.proceeds = 0;
        }
        if (!request.active) return eligible;
        uint256 age = vestingAge(provider.timestamp, request.nowTime);
        if (pool.completed) {
            if (request.mask & (1 << dir) != 0) {
                uint256 vested = eligibleYield(provider.owed, provider.completedPaid, age);
                provider.owed -= vested;
                provider.completedPaid += vested;
                credits.vested[dir] += vested;
            }
        } else {
            eligible[dir] = vestedAt(provider.owed, age);
            if (provider.principal != 0 && age < TERM) provider.timestamp = request.nowTime;
        }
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
