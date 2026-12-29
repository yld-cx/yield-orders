// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import "../Constants.sol";
import {YieldMath} from "./YieldMath.sol";
import {InvalidInput} from "../interfaces/YieldTypes.sol";

library PriceGrid {
    struct Book {
        uint256[2] summary;
        mapping(uint8 => mapping(uint8 => uint256)) leaves;
    }

    function cellAt(int24 lower) internal pure returns (uint16) {
        if (!YieldMath.validBoundary(lower) || lower == MAX_BOUNDARY) revert InvalidInput();
        return uint16(uint24((lower - MIN_BOUNDARY) / PRICE_GRID));
    }

    function boundary(uint16 cell, uint8 direction) internal pure returns (int24) {
        return MIN_BOUNDARY + int24(uint24(cell + (1 - direction))) * PRICE_GRID;
    }

    function update(Book storage book, uint16 id, uint8 dir, uint256 available) internal {
        uint8 word = uint8(id >> 8);
        uint256 bit = uint256(1) << uint8(id);
        uint256 bits = book.leaves[dir][word];
        int24 tick = boundary(id, dir);
        bool listed = YieldMath.executable(tick, dir) && available >= UNIT;
        uint256 updated = listed ? bits | bit : bits & ~bit;
        if (updated == bits) return;
        book.leaves[dir][word] = updated;
        uint256 flag = uint256(1) << word;
        if (updated == 0) book.summary[dir] &= ~flag;
        else if (bits == 0) book.summary[dir] |= flag;
    }

    function next(
        Book storage book,
        uint8 dir,
        uint16 from,
        bool ascending
    ) internal view returns (bool found, uint16 id) {
        if (from >= CELL_COUNT) return (false, 0);
        uint8 word = uint8(from >> 8);
        uint8 offset = uint8(from);
        uint256 bits = book.leaves[dir][word];
        bits &= ascending ? type(uint256).max << offset : type(uint256).max >> (255 - offset);
        if (bits == 0) {
            uint256 words = book.summary[dir];
            words &= ascending ? type(uint256).max << (uint256(word) + 1) : (uint256(1) << word) - 1;
            if (words == 0) return (false, 0);
            word = bitIndex(words, ascending);
            bits = book.leaves[dir][word];
        }
        return (true, (uint16(word) << 8) | bitIndex(bits, ascending));
    }

    function bitIndex(uint256 bits, bool lowest) private pure returns (uint8) {
        unchecked {
            return uint8(Math.log2(lowest ? bits & (0 - bits) : bits));
        }
    }
}
