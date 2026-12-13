// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @dev The summary layout is sized for the only supported spacing (100).
library TickBitmapMath {
    uint16 internal constant SPACING = 100;
    int16 internal constant MIN_WORD = -35;
    uint256 internal constant WORDS_PER_DIRECTION = 70;
    uint256 internal constant DIRECTION_MASK = (1 << WORDS_PER_DIRECTION) - 1;

    function position(int32 compressed) internal pure returns (int16 word, uint8 bit) {
        word = int16(compressed >> 8);
        bit = uint8(uint32(compressed - int32(word) * 256));
    }

    function summaryOffset(uint8 direction) internal pure returns (uint256) {
        return uint256(direction) * WORDS_PER_DIRECTION;
    }

    function summaryMask(uint8 direction, int16 word) internal pure returns (uint256) {
        return 1 << (summaryOffset(direction) + uint16(word - MIN_WORD));
    }

    function directionWords(uint256 bitmap, uint8 direction) internal pure returns (uint256) {
        return (bitmap >> summaryOffset(direction)) & DIRECTION_MASK;
    }

    function lowestBit(uint256 bits) internal pure returns (uint8) {
        unchecked {
            return uint8(Math.log2(bits & (0 - bits)));
        }
    }

    function reconstruct(int16 word, uint8 bit, int32 spacing) internal pure returns (int32) {
        return (int32(word) * 256 + int32(uint32(bit))) * spacing;
    }

    function tickId(uint256 pairId, uint8 direction, int32 priceTick) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(pairId, direction, priceTick)));
    }
}
