// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

interface IYieldEvents {
    event RentTraversal(bytes32 indexed market, uint8 indexed direction, uint256 inspected, uint256 fills);
    event MarketCreated(bytes32 indexed market, address indexed token0, address indexed token1);
    event Provided(
        bytes32 indexed market,
        address indexed owner,
        int24 lower,
        bool exit,
        uint256 cells,
        uint256 token0,
        uint256 token1
    );
    event SharesChanged(
        bytes32 indexed market,
        address indexed owner,
        int24 indexed lower,
        uint8 domain,
        uint256 generation,
        uint256 shares
    );
    event LimitPrincipalChanged(
        bytes32 indexed market,
        address indexed owner,
        int24 indexed lower,
        uint8 direction,
        uint256 generation,
        uint256 principalX36
    );
    event LimitCompleted(bytes32 indexed market, int24 indexed lower, uint8 indexed direction, uint256 generation);
    event Converted(
        bytes32 indexed market,
        int24 indexed lower,
        uint8 indexed direction,
        uint256 generation,
        uint256 limitAssetX36,
        uint256 limitProceedsX36,
        uint256 rangeProceedsX36
    );
    event Swapped(
        bytes32 indexed market,
        address indexed taker,
        uint8 direction,
        uint256 asset,
        uint256 quote,
        int24 refTick
    );
    event RentOpened(
        uint256 indexed id,
        bytes32 indexed market,
        address indexed owner,
        uint8 direction,
        uint64 end,
        uint256 asset,
        uint256 quote,
        uint256 fullYield
    );
    event Repaid(uint256 indexed id, uint256 asset, uint256 quote, uint256 yieldAmount);
    event Renewed(uint256 indexed oldId, uint256 indexed newId, uint256 amount, uint64 newEnd);
    event Matured(bytes32 indexed market, int24 indexed lower, uint8 indexed direction, uint256 asset, uint256 quote);
    event ExitRequested(
        uint256 indexed ticket,
        bytes32 indexed market,
        address indexed owner,
        int24 lower,
        uint8 direction,
        uint64 deadline,
        uint256 pendingX36,
        uint8 domain,
        uint256 generation
    );
    event ExitFunded(
        bytes32 indexed market,
        int24 indexed lower,
        uint8 indexed direction,
        uint256 ordinal,
        uint256 principalX36,
        uint256 assetX36,
        uint256 quoteX36,
        uint256 yieldX36
    );
    event ExitRecipientSet(bytes32 indexed market, address indexed owner, int24 indexed lower, address recipient);
    event Withdrawn(
        bytes32 indexed market,
        address indexed owner,
        address indexed recipient,
        int24 lower,
        uint256 token0,
        uint256 token1
    );
    event Collected(
        bytes32 indexed market,
        address indexed owner,
        address indexed recipient,
        int24 lower,
        uint256 token0,
        uint256 token1
    );
    event FeesCollected(address indexed token, uint256 amount);
    event Flash(
        address indexed initiator,
        address indexed token,
        address indexed recipient,
        uint256 amount,
        uint256 fee
    );
}
