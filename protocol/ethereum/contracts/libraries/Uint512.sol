// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @dev Checked two-limb unsigned arithmetic for the bounded Product-Sum recurrence.
library Uint512 {
    error Arithmetic512();
    struct Value {
        uint256 hi;
        uint256 lo;
    }

    function mul(uint256 a, uint256 b) internal pure returns (Value memory z) {
        uint256 mm = mulmod(a, b, type(uint256).max);
        // Low-limb multiplication and the mulmod reconstruction intentionally wrap mod 2^256.
        unchecked {
            z.lo = a * b;
            z.hi = mm - z.lo - (mm < z.lo ? 1 : 0);
        }
    }

    function mulSmall(Value memory a, uint256 b) internal pure returns (Value memory z) {
        Value memory low = mul(a.lo, b);
        Value memory high = mul(a.hi, b);
        if (high.hi != 0) revert Arithmetic512();
        z.lo = low.lo;
        z.hi = low.hi + high.lo;
    }

    function add(Value memory a, Value memory b) internal pure returns (Value memory z) {
        // A low-limb overflow becomes a carry; the high-limb overflow is checked explicitly.
        unchecked {
            z.lo = a.lo + b.lo;
            uint256 carry = z.lo < a.lo ? 1 : 0;
            z.hi = a.hi + b.hi + carry;
            if (z.hi < a.hi || (carry != 0 && z.hi == a.hi)) revert Arithmetic512();
        }
    }

    function gte(Value memory a, Value memory b) internal pure returns (bool) {
        return a.hi > b.hi || (a.hi == b.hi && a.lo >= b.lo);
    }

    function sub(Value memory a, Value memory b) internal pure returns (Value memory z) {
        if (!gte(a, b)) revert Arithmetic512();
        // A low-limb borrow is propagated into the high limb.
        unchecked {
            z.lo = a.lo - b.lo;
            z.hi = a.hi - b.hi - (a.lo < b.lo ? 1 : 0);
        }
    }

    function from(uint256 a) internal pure returns (Value memory) {
        return Value(0, a);
    }

    function isZero(Value memory a) internal pure returns (bool) {
        return (a.hi | a.lo) == 0;
    }

    function narrow(Value memory a) internal pure returns (uint256) {
        if (a.hi != 0) revert Arithmetic512();
        return a.lo;
    }

    function divWord(Value memory a, uint256 d) internal pure returns (Value memory q, uint256 r) {
        q.hi = a.hi / d;
        (q.lo, r) = divPair(a.hi % d, a.lo, d);
    }

    /// @dev Divide (hi * 2^256 + lo) where hi < d, so the quotient fits one limb.
    function divPair(uint256 hi, uint256 lo, uint256 d) internal pure returns (uint256 q, uint256 r) {
        if (hi == 0) return (lo / d, lo % d);
        if (hi >= d) revert Arithmetic512();
        unchecked {
            uint256 radix = addmod(type(uint256).max, 1, d);
            r = addmod(mulmod(hi, radix, d), lo, d);
            hi -= r > lo ? 1 : 0;
            lo -= r;
            uint256 twos = d & (0 - d);
            d /= twos;
            lo /= twos;
            lo |= hi * ((0 - twos) / twos + 1);
            uint256 inverse = (3 * d) ^ 2;
            for (uint256 i; i < 6; ++i) inverse *= 2 - d * inverse;
            q = lo * inverse;
        }
    }

    /// @dev Full-width division with a one-limb quotient. Normalize the divisor's
    /// top word, estimate the quotient, then correct for the discarded low word.
    function div(Value memory a, Value memory d) internal pure returns (uint256 q) {
        if (d.hi == 0) return narrowDiv(a, d.lo);
        if (!gte(a, d)) return 0;
        uint256 shift = 255 - Math.log2(d.hi);
        uint256 leading = (d.hi << shift) | (shift == 0 ? 0 : d.lo >> (256 - shift));
        uint256 upper = shift == 0 ? 0 : a.hi >> (256 - shift);
        uint256 lower = (a.hi << shift) | (shift == 0 ? 0 : a.lo >> (256 - shift));
        (q, ) = divPair(upper, lower, leading);
        // A normalized two-limb divisor makes the estimate at most two too high.
        for (uint256 i; i < 2; ++i) {
            Value memory hi = mul(d.hi, q);
            Value memory lo = mul(d.lo, q);
            unchecked {
                uint256 combined = hi.lo + lo.hi;
                if (hi.hi == 0 && combined >= hi.lo && gte(a, Value(combined, lo.lo))) break;
                --q;
            }
        }
    }

    function narrowDiv(Value memory a, uint256 d) internal pure returns (uint256 q) {
        (q, ) = divPair(a.hi, a.lo, d);
    }

    /// @dev Floor a * n / d for n <= d, with the multiplication carried out after division.
    function ratio(Value memory a, uint256 n, uint256 d) internal pure returns (Value memory) {
        if (n == d) return a;
        (Value memory q, uint256 r) = divWord(a, d);
        return add(mulSmall(q, n), from(Math.mulDiv(r, n, d)));
    }
}
