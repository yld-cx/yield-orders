// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

error InvalidInput();
error Unauthorized();
error LimitExceeded();
error InsufficientLiquidity();
error InvalidState();
error UnsupportedToken();

struct OwnershipRef {
    uint8 domain;
    uint256 generation;
}

struct ProviderAccount {
    uint256 shares;
    uint256 principalX36;
    uint64 timestamp;
    bool registered;
    uint256[2] completedPaid;
}

struct ProviderData {
    ProviderAccount account;
    uint256[2] availablePrincipalX36;
    uint256[2] workingPrincipalX36;
    uint256[2] fundedYieldX36;
    uint256[2] eligibleYieldX36;
    uint256 proceedsX36;
    bool completed;
}

struct ProviderRef {
    bytes32 market;
    int24 lower;
    OwnershipRef ownership;
}

struct MarketData {
    address[2] tokens;
    int24 refTick;
    bool refInitialized;
    uint256[2] available;
    uint256[2] activeWorking;
}

struct Leg {
    uint16 cell;
    uint128 initialAsset;
    uint128 asset;
    uint128 quote;
    uint128 fullYield;
    uint128 exposure;
    uint128 charged;
}

struct Order {
    address owner;
    uint64 start;
    uint64 end;
    uint8 direction;
    // A Rent visits each cell at most once (CELL_COUNT fits in uint16).
    uint16 cursor;
    bytes32 market;
    // Each admitted order aggregate is at most 1e30 raw units.
    uint128 remainingAsset;
    uint128 remainingQuote;
    Leg[] legs;
}

struct OrderState {
    address owner;
    uint64 start;
    uint64 end;
    uint8 direction;
    bytes32 market;
    uint16 cursor;
    uint256 legCount;
    uint128 remainingAsset;
    uint128 remainingQuote;
    bool live;
    uint128 redeemableQuote;
}

struct PriceLimits {
    int24 minTick;
    int24 maxTick;
}

struct RentLimits {
    PriceLimits price;
    int24 target;
    uint256 maxQuote;
    uint256 maxYield;
    uint256 minAsset;
    bool partialFill;
}

struct SwapLimits {
    PriceLimits price;
    uint256 minAsset;
    uint256 maxQuote;
    bool exactOutput;
    bool partialFill;
}

struct Allocation {
    uint256 amount0;
    uint256 amount1;
    // Directional Range shares or Limit principal in X36, according to the Provide mode.
    uint256[2] minOwnership;
}

struct Fill {
    uint16 cell;
    uint256 asset;
    uint256 quote;
    uint256 yieldAmount;
    uint256 limitAssetX36;
    uint256 limitProceedsX36;
    uint256 rangeProceedsX36;
}

struct TradeResult {
    uint256 asset;
    uint256 quote;
    uint256 yieldAmount;
    Fill[] fills;
}

struct Payment {
    uint256 asset;
    uint256 quote;
    uint256 yieldAmount;
}
