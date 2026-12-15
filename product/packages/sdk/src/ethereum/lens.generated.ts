// Generated from @yld-cx/ethereum-protocol by scripts/sync-abi.ts. Do not edit.
export const lensAbi = [
  {
    "inputs": [
      {
        "internalType": "contract YieldOrders",
        "name": "core",
        "type": "address"
      }
    ],
    "stateMutability": "nonpayable",
    "type": "constructor"
  },
  {
    "inputs": [],
    "name": "Arithmetic512",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "InvalidInput",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "InvalidInput",
    "type": "error"
  },
  {
    "inputs": [],
    "name": "CORE",
    "outputs": [
      {
        "internalType": "contract YieldOrders",
        "name": "",
        "type": "address"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [],
    "name": "MAX_LEVELS",
    "outputs": [
      {
        "internalType": "uint16",
        "name": "",
        "type": "uint16"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [],
    "name": "MAX_MARKETS",
    "outputs": [
      {
        "internalType": "uint16",
        "name": "",
        "type": "uint16"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [],
    "name": "MAX_POSITIONS",
    "outputs": [
      {
        "internalType": "uint16",
        "name": "",
        "type": "uint16"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [],
    "name": "MAX_TOTAL_LEVELS",
    "outputs": [
      {
        "internalType": "uint16",
        "name": "",
        "type": "uint16"
      }
    ],
    "stateMutability": "view",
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
        "internalType": "uint16",
        "name": "radius",
        "type": "uint16"
      },
      {
        "internalType": "uint16",
        "name": "limit",
        "type": "uint16"
      }
    ],
    "name": "getMarket",
    "outputs": [
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "pairId",
            "type": "uint256"
          },
          {
            "components": [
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
            "internalType": "struct YieldOrdersState.Pair",
            "name": "pair",
            "type": "tuple"
          },
          {
            "internalType": "int32",
            "name": "bestBidTick",
            "type": "int32"
          },
          {
            "internalType": "int32",
            "name": "bestAskTick",
            "type": "int32"
          },
          {
            "internalType": "bool",
            "name": "hasBid",
            "type": "bool"
          },
          {
            "internalType": "bool",
            "name": "hasAsk",
            "type": "bool"
          },
          {
            "internalType": "uint256",
            "name": "bestBidAvailable",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "bestAskAvailable",
            "type": "uint256"
          },
          {
            "internalType": "int32",
            "name": "referenceTickX2",
            "type": "int32"
          },
          {
            "internalType": "bool",
            "name": "hasReference",
            "type": "bool"
          },
          {
            "internalType": "bool",
            "name": "crossed",
            "type": "bool"
          },
          {
            "components": [
              {
                "components": [
                  {
                    "internalType": "int32",
                    "name": "priceTick",
                    "type": "int32"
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
                  }
                ],
                "internalType": "struct YieldOrdersLens.Level[]",
                "name": "ticks",
                "type": "tuple[]"
              },
              {
                "internalType": "int32",
                "name": "nextTick",
                "type": "int32"
              },
              {
                "internalType": "bool",
                "name": "hasMore",
                "type": "bool"
              }
            ],
            "internalType": "struct YieldOrdersLens.Levels",
            "name": "asks",
            "type": "tuple"
          },
          {
            "components": [
              {
                "components": [
                  {
                    "internalType": "int32",
                    "name": "priceTick",
                    "type": "int32"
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
                  }
                ],
                "internalType": "struct YieldOrdersLens.Level[]",
                "name": "ticks",
                "type": "tuple[]"
              },
              {
                "internalType": "int32",
                "name": "nextTick",
                "type": "int32"
              },
              {
                "internalType": "bool",
                "name": "hasMore",
                "type": "bool"
              }
            ],
            "internalType": "struct YieldOrdersLens.Levels",
            "name": "bids",
            "type": "tuple"
          }
        ],
        "internalType": "struct YieldOrdersLens.MarketView",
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
        "internalType": "uint256[]",
        "name": "pairIds",
        "type": "uint256[]"
      },
      {
        "internalType": "uint16",
        "name": "radius",
        "type": "uint16"
      },
      {
        "internalType": "uint16",
        "name": "limit",
        "type": "uint16"
      }
    ],
    "name": "getMarkets",
    "outputs": [
      {
        "components": [
          {
            "internalType": "uint256",
            "name": "pairId",
            "type": "uint256"
          },
          {
            "components": [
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
            "internalType": "struct YieldOrdersState.Pair",
            "name": "pair",
            "type": "tuple"
          },
          {
            "internalType": "int32",
            "name": "bestBidTick",
            "type": "int32"
          },
          {
            "internalType": "int32",
            "name": "bestAskTick",
            "type": "int32"
          },
          {
            "internalType": "bool",
            "name": "hasBid",
            "type": "bool"
          },
          {
            "internalType": "bool",
            "name": "hasAsk",
            "type": "bool"
          },
          {
            "internalType": "uint256",
            "name": "bestBidAvailable",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "bestAskAvailable",
            "type": "uint256"
          },
          {
            "internalType": "int32",
            "name": "referenceTickX2",
            "type": "int32"
          },
          {
            "internalType": "bool",
            "name": "hasReference",
            "type": "bool"
          },
          {
            "internalType": "bool",
            "name": "crossed",
            "type": "bool"
          },
          {
            "components": [
              {
                "components": [
                  {
                    "internalType": "int32",
                    "name": "priceTick",
                    "type": "int32"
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
                  }
                ],
                "internalType": "struct YieldOrdersLens.Level[]",
                "name": "ticks",
                "type": "tuple[]"
              },
              {
                "internalType": "int32",
                "name": "nextTick",
                "type": "int32"
              },
              {
                "internalType": "bool",
                "name": "hasMore",
                "type": "bool"
              }
            ],
            "internalType": "struct YieldOrdersLens.Levels",
            "name": "asks",
            "type": "tuple"
          },
          {
            "components": [
              {
                "components": [
                  {
                    "internalType": "int32",
                    "name": "priceTick",
                    "type": "int32"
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
                  }
                ],
                "internalType": "struct YieldOrdersLens.Level[]",
                "name": "ticks",
                "type": "tuple[]"
              },
              {
                "internalType": "int32",
                "name": "nextTick",
                "type": "int32"
              },
              {
                "internalType": "bool",
                "name": "hasMore",
                "type": "bool"
              }
            ],
            "internalType": "struct YieldOrdersLens.Levels",
            "name": "bids",
            "type": "tuple"
          }
        ],
        "internalType": "struct YieldOrdersLens.MarketView[]",
        "name": "markets",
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
        "name": "owner",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "offset",
        "type": "uint256"
      },
      {
        "internalType": "uint16",
        "name": "limit",
        "type": "uint16"
      }
    ],
    "name": "getPortfolio",
    "outputs": [
      {
        "components": [
          {
            "components": [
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
                "internalType": "struct YieldOrdersState.ProviderRef",
                "name": "provider",
                "type": "tuple"
              },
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
                "name": "position",
                "type": "tuple"
              }
            ],
            "internalType": "struct YieldOrdersLens.EarnEntry[]",
            "name": "earn",
            "type": "tuple[]"
          },
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "positionId",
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
                "name": "position",
                "type": "tuple"
              }
            ],
            "internalType": "struct YieldOrdersLens.TermEntry[]",
            "name": "terms",
            "type": "tuple[]"
          },
          {
            "internalType": "bool",
            "name": "hasMore",
            "type": "bool"
          }
        ],
        "internalType": "struct YieldOrdersLens.Portfolio",
        "name": "out",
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
        "name": "pairId",
        "type": "uint256"
      }
    ],
    "name": "getReference",
    "outputs": [
      {
        "internalType": "int32",
        "name": "bestBidTick",
        "type": "int32"
      },
      {
        "internalType": "int32",
        "name": "bestAskTick",
        "type": "int32"
      },
      {
        "internalType": "bool",
        "name": "hasBid",
        "type": "bool"
      },
      {
        "internalType": "bool",
        "name": "hasAsk",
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
        "name": "fromTick",
        "type": "int32"
      },
      {
        "internalType": "int32",
        "name": "toTick",
        "type": "int32"
      },
      {
        "internalType": "uint16",
        "name": "limit",
        "type": "uint16"
      }
    ],
    "name": "getTicks",
    "outputs": [
      {
        "components": [
          {
            "internalType": "int32",
            "name": "priceTick",
            "type": "int32"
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
          }
        ],
        "internalType": "struct YieldOrdersLens.Level[]",
        "name": "ticks",
        "type": "tuple[]"
      },
      {
        "internalType": "int32",
        "name": "nextTick",
        "type": "int32"
      },
      {
        "internalType": "bool",
        "name": "hasMore",
        "type": "bool"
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
    "name": "previewCollect",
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
      },
      {
        "internalType": "bool",
        "name": "pending",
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
        "name": "amount",
        "type": "uint256"
      },
      {
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      }
    ],
    "name": "previewSupply",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "ownershipOut",
        "type": "uint256"
      },
      {
        "internalType": "bool",
        "name": "pending",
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
        "name": "amount",
        "type": "uint256"
      }
    ],
    "name": "previewSwap",
    "outputs": [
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
        "internalType": "struct YieldOrdersState.SwapResult",
        "name": "q",
        "type": "tuple"
      },
      {
        "internalType": "bool",
        "name": "pending",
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
    "name": "previewUse",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "quoteIn",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "fullTermYield",
        "type": "uint256"
      },
      {
        "internalType": "bool",
        "name": "pending",
        "type": "bool"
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
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      },
      {
        "internalType": "bool",
        "name": "linked",
        "type": "bool"
      }
    ],
    "name": "previewWithdraw",
    "outputs": [
      {
        "components": [
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "principalX36",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "workingToExitX36",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "principalOut",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "yieldOut",
                "type": "uint256"
              }
            ],
            "internalType": "struct YieldOrdersLens.WithdrawalLeg",
            "name": "asset",
            "type": "tuple"
          },
          {
            "components": [
              {
                "internalType": "uint256",
                "name": "principalX36",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "workingToExitX36",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "principalOut",
                "type": "uint256"
              },
              {
                "internalType": "uint256",
                "name": "yieldOut",
                "type": "uint256"
              }
            ],
            "internalType": "struct YieldOrdersLens.WithdrawalLeg",
            "name": "quote",
            "type": "tuple"
          },
          {
            "internalType": "uint256",
            "name": "sharesBurned",
            "type": "uint256"
          },
          {
            "internalType": "bool",
            "name": "pendingSettlement",
            "type": "bool"
          }
        ],
        "internalType": "struct YieldOrdersLens.Withdrawal",
        "name": "out",
        "type": "tuple"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  }
] as const;
