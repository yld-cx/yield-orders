// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

uint256 constant UNIT = 1e36;
uint256 constant Q128 = 1 << 128;
uint256 constant BPS = 10_000;
uint256 constant MAX_ACCOUNTING_AMOUNT = 1e30;
uint256 constant MAX_PRINCIPAL = MAX_ACCOUNTING_AMOUNT * UNIT;
uint256 constant SECONDS_PER_DAY = 86_400;
uint256 constant MAX_TIMESTAMP = 9_223_372_036_854_775_807;
uint256 constant MAX_DURATION_DAYS = MAX_TIMESTAMP / SECONDS_PER_DAY;
uint256 constant YIELD_FEE_DIVISOR = 100;
uint256 constant TRADE_FEE_DIVISOR = 1_000;
uint256 constant LINKED_FEE_DIVISOR = 10_000;
uint256 constant FLASH_FEE_DIVISOR = 10_000;
