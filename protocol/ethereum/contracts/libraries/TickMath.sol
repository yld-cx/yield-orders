// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @dev The unchecked block is required for its intentional 256-bit modular fixed-point products.
library TickMath {
    error InvalidTick();

    int24 internal constant MIN_TICK = -887272;
    int24 internal constant MAX_TICK = -MIN_TICK;

    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    function getSqrtRatioAtTick(int24 tick) internal pure returns (uint160 sqrtPriceX96) {
        unchecked {
            uint256 absTick = tick < 0 ? uint256(uint24(-tick)) : uint256(uint24(tick));
            if (absTick > uint256(uint24(MAX_TICK))) {
                revert InvalidTick();
            }

            uint256 ratio =
                absTick & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 0x100000000000000000000000000000000;
            if (absTick & 0x2 != 0) ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
            if (absTick & 0x4 != 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
            if (absTick & 0x8 != 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
            if (absTick & 0x10 != 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
            if (absTick & 0x20 != 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
            if (absTick & 0x40 != 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
            if (absTick & 0x80 != 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
            if (absTick & 0x100 != 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
            if (absTick & 0x200 != 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
            if (absTick & 0x400 != 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
            if (absTick & 0x800 != 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
            if (absTick & 0x1000 != 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
            if (absTick & 0x2000 != 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
            if (absTick & 0x4000 != 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
            if (absTick & 0x8000 != 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
            if (absTick & 0x10000 != 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
            if (absTick & 0x20000 != 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
            if (absTick & 0x40000 != 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
            if (absTick & 0x80000 != 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;

            if (tick > 0) {
                ratio = type(uint256).max / ratio;
            }

            sqrtPriceX96 = uint160((ratio >> 32) + (ratio & ((1 << 32) - 1) == 0 ? 0 : 1));
        }
    }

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

    function counterpart(
        uint256 pairId,
        uint8 direction,
        int32 priceTick,
        uint16 step
    ) internal pure returns (uint256 id, bool valid) {
        int32 price = int32(uint32(step)) - priceTick;
        valid = price >= MIN_TICK && price <= MAX_TICK;
        if (valid) id = tickId(pairId, 1 - direction, price);
    }

    function validGridPrice(int32 price, uint16 step) internal pure returns (bool) {
        return price >= MIN_TICK && price <= MAX_TICK && price % int32(uint32(step)) == 0;
    }
}
