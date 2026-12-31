// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

import {TERM} from "../Constants.sol";
import {InvalidState} from "../interfaces/YieldTypes.sol";

library TimeGrid {
    uint32 private constant LEAF = 1 << 20;
    uint256 private constant MASK = (1 << 100) - 1;

    struct Epoch {
        uint56 tag;
        uint128 processedAsset;
        uint128 processedQuote;
        mapping(uint32 => uint256) nodes;
    }

    struct Tree {
        Epoch[2] epochs;
    }

    function point(Tree storage tree, uint64 end, uint256 asset, uint256 quote, bool add) internal {
        uint56 tag = uint56(end / TERM + 1);
        Epoch storage slot = tree.epochs[(tag - 1) & 1];
        if (slot.tag != tag) {
            (uint256 oldAsset, uint256 oldQuote) = read(slot, 1, slot.tag);
            if (!add || oldAsset != slot.processedAsset || oldQuote != slot.processedQuote) revert InvalidState();
            slot.tag = tag;
            slot.processedAsset = 0;
            slot.processedQuote = 0;
        }
        uint32 index = LEAF + uint32(end % TERM);
        while (index != 0) {
            (uint256 a, uint256 q) = read(slot, index, tag);
            a = add ? a + asset : a - asset;
            q = add ? q + quote : q - quote;
            if (a > MASK || q > MASK) revert InvalidState();
            slot.nodes[index] = (uint256(tag) << 200) | (q << 100) | a;
            index >>= 1;
        }
    }

    function due(Tree storage tree, uint64 nowTime) internal view returns (uint256 asset, uint256 quote) {
        for (uint256 i; i < 2; ++i) {
            Epoch storage slot = tree.epochs[i];
            (uint256 a, uint256 q) = prefix(slot, nowTime);
            asset += a - slot.processedAsset;
            quote += q - slot.processedQuote;
        }
    }

    function sync(Tree storage tree, uint64 nowTime) internal returns (uint256 asset, uint256 quote) {
        for (uint256 i; i < 2; ++i) {
            Epoch storage slot = tree.epochs[i];
            (uint256 a, uint256 q) = prefix(slot, nowTime);
            if (a == slot.processedAsset && q == slot.processedQuote) continue;
            asset += a - slot.processedAsset;
            quote += q - slot.processedQuote;
            slot.processedAsset = uint128(a);
            slot.processedQuote = uint128(q);
        }
    }

    function prefix(Epoch storage slot, uint64 nowTime) private view returns (uint256 asset, uint256 quote) {
        uint56 tag = slot.tag;
        uint256 current = nowTime / TERM + 1;
        if (tag == 0 || tag > current) return (0, 0);
        if (tag < current) return read(slot, 1, tag);
        // The exclusive right endpoint decomposes into left sibling subtrees.
        uint32 index = LEAF + uint32(nowTime % TERM) + 1;
        while (index > 1) {
            if (index & 1 != 0) {
                (uint256 a, uint256 q) = read(slot, index - 1, tag);
                asset += a;
                quote += q;
            }
            index >>= 1;
        }
    }

    function read(Epoch storage slot, uint32 index, uint56 tag) private view returns (uint256, uint256) {
        uint256 packed = slot.nodes[index];
        if (packed >> 200 != tag) return (0, 0);
        return (packed & MASK, (packed >> 100) & MASK);
    }
}
