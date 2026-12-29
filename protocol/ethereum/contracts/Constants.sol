// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

int24 constant PRICE_GRID = 100;
int24 constant MIN_BOUNDARY = -887200;
int24 constant MAX_BOUNDARY = -MIN_BOUNDARY;
uint16 constant CELL_COUNT = uint16(uint24((MAX_BOUNDARY - MIN_BOUNDARY) / PRICE_GRID));
uint256 constant DISTANCE_SCALE = 10 * uint256(uint24(PRICE_GRID));
uint256 constant TIME_GRID = 1 days;
uint256 constant TERM = 7 * TIME_GRID;

uint256 constant BPS = 10_000;
uint256 constant MIN_YIELD_BPS = 1;
uint256 constant MAX_YIELD_BPS = 100;
uint256 constant SWAP_FEE_BPS = 10;
uint256 constant ACTIVE_FEE_BPS = 1;
uint256 constant EXIT_FEE_BPS = 10;
uint256 constant YIELD_FEE_BPS = 100;
uint256 constant FLASH_FEE_BPS = 1;

uint256 constant UNIT = 1e36;
uint256 constant INDEX_SCALE = UNIT;
uint256 constant SHARE_UNIT = 1e18;
uint256 constant MAX_TOTAL_SHARES = 1e48;
uint256 constant MAX_ACCOUNTING_AMOUNT = 1e30;

uint256 constant MAX_RANGE_CELLS = 16;
uint256 constant MAX_FILLS = 8;
uint256 constant MAX_RENT_LEGS = 4;
uint256 constant MAX_CANDIDATES = 16;
uint256 constant MAX_CLAIM_TICKETS = 16;
