// Generated from @yld-cx/ethereum-protocol by scripts/sync-abi.ts. Do not edit.
export const protocolAbi = [
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "feeTo",
        "type": "address"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "constructor"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "target",
        "type": "address"
      }
    ],
    "name": "AddressEmptyCode",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "AlreadyExists",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "Arithmetic512",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "Cooldown",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "Expired",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "FailedCall",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "InsufficientLiquidity",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "InvalidInput",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "InvalidState",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "InvalidTick",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "Invariant",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "NotFound",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "ReentrancyGuardReentrantCall",
    "type": "error"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "token",
        "type": "address"
      }
    ],
    "name": "SafeERC20FailedOperation",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "Slippage",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "Unauthorized",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "UnsupportedToken",
    "type": "error"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "positionId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint64",
        "name": "tickSeq",
        "type": "uint64"
      },
      {
        "indexed": false,
        "internalType": "address",
        "name": "user",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "address",
        "name": "caller",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "quotePrincipal",
        "type": "uint256"
      },
      {
        "components": [
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "regular",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "linked",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "exit",
                "type": "uint256"
              }
            ],
            "internalType": "struct YieldMath.Allocation",
            "name": "fillX36",
            "type": "tuple"
          },
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "regular",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "linked",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "exit",
                "type": "uint256"
              }
            ],
            "internalType": "struct YieldMath.Allocation",
            "name": "proceedsX36",
            "type": "tuple"
          },
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "regular",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "linked",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "exit",
                "type": "uint256"
              }
            ],
            "internalType": "struct YieldMath.Allocation",
            "name": "fees",
            "type": "tuple"
          }
        ],
        "indexed": false,
        "internalType": "struct YieldMath.Conversion",
        "name": "conversion",
        "type": "tuple"
      }
    ],
    "name": "Closed",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "owner",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "assetOut",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "quoteOut",
        "type": "uint256"
      }
    ],
    "name": "Collected",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "enum YieldOrdersState.DomainKind",
        "name": "domain",
        "type": "uint8"
      },
      {
        "indexed": false,
        "internalType": "uint128",
        "name": "generation",
        "type": "uint128"
      },
      {
        "indexed": false,
        "internalType": "uint128",
        "name": "finalScale",
        "type": "uint128"
      }
    ],
    "name": "DomainGenerationFinalized",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "enum YieldOrdersState.DomainKind",
        "name": "domain",
        "type": "uint8"
      },
      {
        "indexed": false,
        "internalType": "uint128",
        "name": "generation",
        "type": "uint128"
      },
      {
        "indexed": false,
        "internalType": "uint128",
        "name": "oldScale",
        "type": "uint128"
      },
      {
        "indexed": false,
        "internalType": "uint128",
        "name": "newScale",
        "type": "uint128"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newP",
        "type": "uint256"
      }
    ],
    "name": "DomainScaleChanged",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "address",
        "name": "borrower",
        "type": "address"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "token",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "fee",
        "type": "uint256"
      }
    ],
    "name": "Flash",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "pairId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "token0",
        "type": "address"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "token1",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "uint16",
        "name": "stepTicks",
        "type": "uint16"
      },
      {
        "indexed": false,
        "internalType": "uint64",
        "name": "durationDays",
        "type": "uint64"
      }
    ],
    "name": "PairCreated",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "address",
        "name": "token",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      }
    ],
    "name": "ProtocolFeesCollected",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "owner",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "assetIn",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "ownershipOut",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "address",
        "name": "referrer",
        "type": "address"
      }
    ],
    "name": "Supplied",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "taker",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "assetInFromTick",
        "type": "uint256"
      },
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "quoteIn",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "assetOut",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "takerFee",
            "type": "uint256"
          },
          {
            "components": [
              {
                "components": [
                  {
                    "internalType": "uint256",
                    "name": "regular",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "linked",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "exit",
                    "type": "uint256"
                  }
                ],
                "internalType": "struct YieldMath.Allocation",
                "name": "fillX36",
                "type": "tuple"
              },
              {
                "components": [
                  {
                    "internalType": "uint256",
                    "name": "regular",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "linked",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "exit",
                    "type": "uint256"
                  }
                ],
                "internalType": "struct YieldMath.Allocation",
                "name": "proceedsX36",
                "type": "tuple"
              },
              {
                "components": [
                  {
                    "internalType": "uint256",
                    "name": "regular",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "linked",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "exit",
                    "type": "uint256"
                  }
                ],
                "internalType": "struct YieldMath.Allocation",
                "name": "fees",
                "type": "tuple"
              }
            ],
            "internalType": "struct YieldMath.Conversion",
            "name": "conversion",
            "type": "tuple"
          }
        ],
        "indexed": false,
        "internalType": "struct YieldOrdersState.SwapResult",
        "name": "swap",
        "type": "tuple"
      },
      {
        "indexed": false,
        "internalType": "address",
        "name": "referrer",
        "type": "address"
      }
    ],
    "name": "Swapped",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "positionId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint64",
        "name": "tickSeq",
        "type": "uint64"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "user",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "assetPrincipal",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "quoteUnlocked",
        "type": "uint256"
      },
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "grossYieldAsset",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "yieldFeeAsset",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "exitFillX36",
            "type": "uint256"
          },
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "regular",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "linked",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "exit",
                "type": "uint256"
              }
            ],
            "internalType": "struct YieldMath.Allocation",
            "name": "fundedYieldX36",
            "type": "tuple"
          }
        ],
        "indexed": false,
        "internalType": "struct YieldOrdersState.RepayResult",
        "name": "settlement",
        "type": "tuple"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "remainingAssetPrincipal",
        "type": "uint256"
      }
    ],
    "name": "TermRepaid",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "pairId",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint8",
        "name": "direction",
        "type": "uint8"
      },
      {
        "indexed": false,
        "internalType": "int32",
        "name": "priceTick",
        "type": "int32"
      }
    ],
    "name": "TickCreated",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "positionId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint64",
        "name": "tickSeq",
        "type": "uint64"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "user",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "assetAmount",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "quotePrincipal",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "fullTermYieldAsset",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "openedAt",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "maturity",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "address",
        "name": "referrer",
        "type": "address"
      }
    ],
    "name": "UseOpened",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tickId",
        "type": "uint256"
      },
      {
        "indexed": true,
        "internalType": "address",
        "name": "owner",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "sharesBurned",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "assetPrincipalX36",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "quotePrincipalX36",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "assetExitX36",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "quoteExitX36",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "assetOut",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "quoteOut",
        "type": "uint256"
      },
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "hi",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "lo",
            "type": "uint256"
          }
        ],
        "indexed": false,
        "internalType": "struct Uint512.Value",
        "name": "assetForfeitedX36",
        "type": "tuple"
      },
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "hi",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "lo",
            "type": "uint256"
          }
        ],
        "indexed": false,
        "internalType": "struct Uint512.Value",
        "name": "quoteForfeitedX36",
        "type": "tuple"
      }
    ],
    "name": "Withdrawn",
    "type": "event"
  },
  {
    "inputs": [],
    "name": "FEE_TO",
    "outputs": [
      {
        "internalType": "address",
        "name": "",
        "type": "address"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "positionId",
        "type": "uint256"
      }
    ],
    "name": "close",
    "outputs": [],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      }
    ],
    "name": "collect",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "assetOut",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "quoteOut",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "token",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      }
    ],
    "name": "collectProtocolFees",
    "outputs": [],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "a",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "b",
        "type": "address"
      },
      {
        "internalType": "uint16",
        "name": "stepTicks",
        "type": "uint16"
      },
      {
        "internalType": "uint64",
        "name": "durationDays",
        "type": "uint64"
      }
    ],
    "name": "createPair",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "pairId",
        "type": "uint256"
      },
      {
        "internalType": "uint8",
        "name": "direction",
        "type": "uint8"
      },
      {
        "internalType": "int32",
        "name": "priceTick",
        "type": "int32"
      }
    ],
    "name": "createTick",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "token",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      },
      {
        "internalType": "bytes",
        "name": "data",
        "type": "bytes"
      }
    ],
    "name": "flash",
    "outputs": [],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "uint8",
        "name": "kind",
        "type": "uint8"
      },
      {
        "internalType": "uint128",
        "name": "generation",
        "type": "uint128"
      }
    ],
    "name": "generationMeta",
    "outputs": [
      {
        "internalType": "uint128",
        "name": "finalScale",
        "type": "uint128"
      },
      {
        "internalType": "bool",
        "name": "finalized",
        "type": "bool"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "enum YieldOrdersState.DomainKind",
        "name": "kind",
        "type": "uint8"
      }
    ],
    "name": "getDomain",
    "outputs": [
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "P",
            "type": "uint256"
          },
          {
            "internalType": "uint128",
            "name": "scale",
            "type": "uint128"
          },
          {
            "internalType": "uint128",
            "name": "generation",
            "type": "uint128"
          },
          {
            "components": [
              {
                "components": [
                  {
                    "internalType": "uint256",
                    "name": "hi",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "lo",
                    "type": "uint256"
                  }
                ],
                "internalType": "struct Uint512.Value",
                "name": "asset",
                "type": "tuple"
              },
              {
                "components": [
                  {
                    "internalType": "uint256",
                    "name": "hi",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "lo",
                    "type": "uint256"
                  }
                ],
                "internalType": "struct Uint512.Value",
                "name": "yield",
                "type": "tuple"
              },
              {
                "components": [
                  {
                    "internalType": "uint256",
                    "name": "hi",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "lo",
                    "type": "uint256"
                  }
                ],
                "internalType": "struct Uint512.Value",
                "name": "quote",
                "type": "tuple"
              }
            ],
            "internalType": "struct YieldOrdersState.Sums",
            "name": "sums",
            "type": "tuple"
          }
        ],
        "internalType": "struct YieldOrdersState.Domain",
        "name": "",
        "type": "tuple"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "owner",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      }
    ],
    "name": "getEarnPosition",
    "outputs": [
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "shares",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "timestamp",
            "type": "uint256"
          },
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "tickId",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "principalX36",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "exitPrincipalX36",
                "type": "uint256"
              },
              {
                "components": [
                  {
                    "components": [
                      {
                        "internalType": "uint256",
                        "name": "hi",
                        "type": "uint256"
                      },
                      {
                        "internalType": "uint256",
                        "name": "lo",
                        "type": "uint256"
                      }
                    ],
                    "internalType": "struct Uint512.Value",
                    "name": "asset",
                    "type": "tuple"
                  },
                  {
                    "components": [
                      {
                        "internalType": "uint256",
                        "name": "hi",
                        "type": "uint256"
                      },
                      {
                        "internalType": "uint256",
                        "name": "lo",
                        "type": "uint256"
                      }
                    ],
                    "internalType": "struct Uint512.Value",
                    "name": "yield",
                    "type": "tuple"
                  },
                  {
                    "components": [
                      {
                        "internalType": "uint256",
                        "name": "hi",
                        "type": "uint256"
                      },
                      {
                        "internalType": "uint256",
                        "name": "lo",
                        "type": "uint256"
                      }
                    ],
                    "internalType": "struct Uint512.Value",
                    "name": "quote",
                    "type": "tuple"
                  }
                ],
                "internalType": "struct YieldOrdersState.Sums",
                "name": "exitClaimsX36",
                "type": "tuple"
              },
              {
                "components": [
                  {
                    "internalType": "uint256",
                    "name": "hi",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "lo",
                    "type": "uint256"
                  }
                ],
                "internalType": "struct Uint512.Value",
                "name": "activeQuoteX36",
                "type": "tuple"
              },
              {
                "components": [
                  {
                    "internalType": "uint256",
                    "name": "hi",
                    "type": "uint256"
                  },
                  {
                    "internalType": "uint256",
                    "name": "lo",
                    "type": "uint256"
                  }
                ],
                "internalType": "struct Uint512.Value",
                "name": "outstandingYield",
                "type": "tuple"
              },
              {
                "internalType": "uint128",
                "name": "vestedCredit",
                "type": "uint128"
              }
            ],
            "internalType": "struct YieldOrdersState.EarnLeg[]",
            "name": "legs",
            "type": "tuple[]"
          }
        ],
        "internalType": "struct YieldOrdersState.EarnPositionView",
        "name": "",
        "type": "tuple"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "owner",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "offset",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "limit",
        "type": "uint256"
      }
    ],
    "name": "getEarnPositions",
    "outputs": [
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "tickId",
            "type": "uint256"
          },
          {
            "internalType": "bool",
            "name": "linked",
            "type": "bool"
          }
        ],
        "internalType": "struct YieldOrdersState.ProviderRef[]",
        "name": "out",
        "type": "tuple[]"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "a",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "b",
        "type": "address"
      },
      {
        "internalType": "uint16",
        "name": "stepTicks",
        "type": "uint16"
      },
      {
        "internalType": "uint64",
        "name": "durationDays",
        "type": "uint64"
      }
    ],
    "name": "getPair",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "pairId",
        "type": "uint256"
      },
      {
        "internalType": "address",
        "name": "token0",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "token1",
        "type": "address"
      },
      {
        "internalType": "bool",
        "name": "exists",
        "type": "bool"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      }
    ],
    "name": "getPosition",
    "outputs": [
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "tickId",
            "type": "uint256"
          },
          {
            "internalType": "uint64",
            "name": "tickSeq",
            "type": "uint64"
          },
          {
            "internalType": "address",
            "name": "user",
            "type": "address"
          },
          {
            "internalType": "enum YieldOrdersState.Status",
            "name": "status",
            "type": "uint8"
          },
          {
            "internalType": "uint256",
            "name": "assetAmount",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "quotePrincipal",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "fullTermYieldAsset",
            "type": "uint256"
          },
          {
            "internalType": "uint64",
            "name": "openedAt",
            "type": "uint64"
          },
          {
            "internalType": "uint64",
            "name": "maturity",
            "type": "uint64"
          },
          {
            "internalType": "uint256",
            "name": "originalAssetAmount",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "remainingYieldAsset",
            "type": "uint256"
          }
        ],
        "internalType": "struct YieldOrdersState.PositionView",
        "name": "",
        "type": "tuple"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      }
    ],
    "name": "getTick",
    "outputs": [
      {
        "components": [
          {
            "internalType": "address",
            "name": "asset",
            "type": "address"
          },
          {
            "internalType": "address",
            "name": "quote",
            "type": "address"
          },
          {
            "internalType": "uint64",
            "name": "durationDays",
            "type": "uint64"
          },
          {
            "internalType": "uint256",
            "name": "priceX128",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "availableSupply",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "workingSupply",
            "type": "uint256"
          },
          {
            "internalType": "uint64",
            "name": "settleCursor",
            "type": "uint64"
          },
          {
            "internalType": "uint256",
            "name": "pairId",
            "type": "uint256"
          },
          {
            "internalType": "uint8",
            "name": "direction",
            "type": "uint8"
          },
          {
            "internalType": "int32",
            "name": "priceTick",
            "type": "int32"
          },
          {
            "internalType": "uint256",
            "name": "availableX36",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "linkedPrincipalX36",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "regularPrincipalX36",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "exitWorkingX36",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "totalShares",
            "type": "uint256"
          }
        ],
        "internalType": "struct YieldOrdersState.TickView",
        "name": "q",
        "type": "tuple"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "owner",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "offset",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "limit",
        "type": "uint256"
      }
    ],
    "name": "getUsePositions",
    "outputs": [
      {
        "internalType": "uint256[]",
        "name": "",
        "type": "uint256[]"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "bytes[]",
        "name": "data",
        "type": "bytes[]"
      }
    ],
    "name": "multicall",
    "outputs": [
      {
        "internalType": "bytes[]",
        "name": "results",
        "type": "bytes[]"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [],
    "name": "nextPositionId",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      }
    ],
    "name": "pairs",
    "outputs": [
      {
        "internalType": "address",
        "name": "token0",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "token1",
        "type": "address"
      },
      {
        "internalType": "uint16",
        "name": "stepTicks",
        "type": "uint16"
      },
      {
        "internalType": "uint64",
        "name": "durationDays",
        "type": "uint64"
      },
      {
        "internalType": "bool",
        "name": "exists",
        "type": "bool"
      },
      {
        "internalType": "uint256",
        "name": "bitmap",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      }
    ],
    "name": "pendingSettlement",
    "outputs": [
      {
        "internalType": "bool",
        "name": "",
        "type": "bool"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "assetAmount",
        "type": "uint256"
      }
    ],
    "name": "quoteUse",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "quotePrincipal",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "fullTermYieldAsset",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "positionId",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "assetAmount",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "maxYieldAsset",
        "type": "uint256"
      }
    ],
    "name": "repay",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "assetPaid",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "quoteUnlocked",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "uint8",
        "name": "kind",
        "type": "uint8"
      },
      {
        "internalType": "uint128",
        "name": "generation",
        "type": "uint128"
      },
      {
        "internalType": "uint128",
        "name": "scale",
        "type": "uint128"
      }
    ],
    "name": "scaleSums",
    "outputs": [
      {
        "components": [
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "hi",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "lo",
                "type": "uint256"
              }
            ],
            "internalType": "struct Uint512.Value",
            "name": "asset",
            "type": "tuple"
          },
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "hi",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "lo",
                "type": "uint256"
              }
            ],
            "internalType": "struct Uint512.Value",
            "name": "yield",
            "type": "tuple"
          },
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "hi",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "lo",
                "type": "uint256"
              }
            ],
            "internalType": "struct Uint512.Value",
            "name": "quote",
            "type": "tuple"
          }
        ],
        "internalType": "struct YieldOrdersState.Sums",
        "name": "",
        "type": "tuple"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      }
    ],
    "name": "settle",
    "outputs": [],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      },
      {
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      },
      {
        "internalType": "uint256",
        "name": "minOwnershipOut",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "deadline",
        "type": "uint256"
      },
      {
        "internalType": "address",
        "name": "referrer",
        "type": "address"
      }
    ],
    "name": "supply",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "ownershipOut",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "assetAmount",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "maxQuoteIn",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "minAssetOut",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "deadline",
        "type": "uint256"
      },
      {
        "internalType": "address",
        "name": "referrer",
        "type": "address"
      }
    ],
    "name": "swap",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "quoteIn",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "assetOut",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "pairId",
        "type": "uint256"
      },
      {
        "internalType": "uint8",
        "name": "direction",
        "type": "uint8"
      },
      {
        "internalType": "int16",
        "name": "word",
        "type": "int16"
      }
    ],
    "name": "tickBitmap",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "uint64",
        "name": "seq",
        "type": "uint64"
      }
    ],
    "name": "tickPositionId",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "token",
        "type": "address"
      }
    ],
    "name": "tokenLiability",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "backing",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "token",
        "type": "address"
      }
    ],
    "name": "tokenLiabilityX36",
    "outputs": [
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "hi",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "lo",
            "type": "uint256"
          }
        ],
        "internalType": "struct Uint512.Value",
        "name": "",
        "type": "tuple"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "assetAmount",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "maxFullTermYieldAsset",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "deadline",
        "type": "uint256"
      },
      {
        "internalType": "address",
        "name": "referrer",
        "type": "address"
      }
    ],
    "name": "use",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "positionId",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "uint256",
        "name": "id",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      },
      {
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      },
      {
        "internalType": "uint256",
        "name": "minAssetOut",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "minQuoteOut",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "deadline",
        "type": "uint256"
      }
    ],
    "name": "withdraw",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "assetOut",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "quoteOut",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "function"
  }
] as const;
