// Generated from the Ethereum Multiply ABI and deployment manifest by scripts/sync-abi.ts.
export const multiplyAbi = [
  {
    inputs: [
      { internalType: "address", name: "yld", type: "address" },
      { internalType: "address", name: "morpho", type: "address" },
      { internalType: "address", name: "usd", type: "address" },
      { internalType: "address", name: "multiSend", type: "address" },
      { internalType: "address", name: "singleton", type: "address" },
      { internalType: "bytes32", name: "proxyHash", type: "bytes32" },
    ],
    stateMutability: "nonpayable",
    type: "constructor",
  },
  { inputs: [], name: "BalanceInvariant", type: "error" },
  { inputs: [], name: "InvalidExecution", type: "error" },
  { inputs: [], name: "MinimumReturn", type: "error" },
  {
    inputs: [{ internalType: "address", name: "token", type: "address" }],
    name: "SafeERC20FailedOperation",
    type: "error",
  },
  { inputs: [], name: "SafeExecutionFailed", type: "error" },
  { inputs: [], name: "Unauthorized", type: "error" },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "address",
        name: "account",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "size",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "index",
        type: "uint256",
      },
    ],
    name: "Opened",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "address",
        name: "account",
        type: "address",
      },
      {
        indexed: true,
        internalType: "address",
        name: "owner",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
    ],
    name: "Paid",
    type: "event",
  },
  {
    inputs: [],
    name: "MORPHO",
    outputs: [{ internalType: "address", name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "MULTISEND",
    outputs: [{ internalType: "address", name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "USDC",
    outputs: [{ internalType: "contract IERC20", name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "YLD",
    outputs: [
      { internalType: "contract YieldOrders", name: "", type: "address" },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      { internalType: "address", name: "token", type: "address" },
      { internalType: "uint256", name: "expected", type: "uint256" },
    ],
    name: "confirmBalance",
    outputs: [],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        components: [
          { internalType: "address", name: "account", type: "address" },
          { internalType: "address", name: "owner", type: "address" },
          { internalType: "uint256", name: "nonce", type: "uint256" },
          { internalType: "uint256", name: "deadline", type: "uint256" },
          { internalType: "uint256", name: "flashAmount", type: "uint256" },
          { internalType: "uint256", name: "funding", type: "uint256" },
          { internalType: "uint256", name: "minimumReturn", type: "uint256" },
          { internalType: "uint128", name: "amount", type: "uint128" },
          { internalType: "uint128", name: "size", type: "uint128" },
          { internalType: "uint16", name: "rentalCount", type: "uint16" },
          {
            internalType: "enum YieldMultiply.Kind",
            name: "kind",
            type: "uint8",
          },
        ],
        internalType: "struct YieldMultiply.Execution",
        name: "order",
        type: "tuple",
      },
    ],
    name: "contextHash",
    outputs: [{ internalType: "bytes32", name: "", type: "bytes32" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        components: [
          { internalType: "address", name: "account", type: "address" },
          { internalType: "address", name: "owner", type: "address" },
          { internalType: "uint256", name: "nonce", type: "uint256" },
          { internalType: "uint256", name: "deadline", type: "uint256" },
          { internalType: "uint256", name: "flashAmount", type: "uint256" },
          { internalType: "uint256", name: "funding", type: "uint256" },
          { internalType: "uint256", name: "minimumReturn", type: "uint256" },
          { internalType: "uint128", name: "amount", type: "uint128" },
          { internalType: "uint128", name: "size", type: "uint128" },
          { internalType: "uint16", name: "rentalCount", type: "uint16" },
          {
            internalType: "enum YieldMultiply.Kind",
            name: "kind",
            type: "uint8",
          },
        ],
        internalType: "struct YieldMultiply.Execution",
        name: "order",
        type: "tuple",
      },
      { internalType: "bytes", name: "transactions", type: "bytes" },
      { internalType: "bytes", name: "signature", type: "bytes" },
    ],
    name: "execute",
    outputs: [{ internalType: "uint256", name: "returned", type: "uint256" }],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      { internalType: "uint256", name: "assets", type: "uint256" },
      { internalType: "bytes", name: "data", type: "bytes" },
    ],
    name: "onMorphoFlashLoan",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [{ internalType: "address", name: "", type: "address" }],
    name: "positions",
    outputs: [
      { internalType: "uint128", name: "amount", type: "uint128" },
      { internalType: "uint128", name: "size", type: "uint128" },
      { internalType: "uint256", name: "index", type: "uint256" },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        components: [
          { internalType: "address", name: "account", type: "address" },
          { internalType: "address", name: "owner", type: "address" },
          { internalType: "uint256", name: "nonce", type: "uint256" },
          { internalType: "uint256", name: "deadline", type: "uint256" },
          { internalType: "uint256", name: "flashAmount", type: "uint256" },
          { internalType: "uint256", name: "funding", type: "uint256" },
          { internalType: "uint256", name: "minimumReturn", type: "uint256" },
          { internalType: "uint128", name: "amount", type: "uint128" },
          { internalType: "uint128", name: "size", type: "uint128" },
          { internalType: "uint16", name: "rentalCount", type: "uint16" },
          {
            internalType: "enum YieldMultiply.Kind",
            name: "kind",
            type: "uint8",
          },
        ],
        internalType: "struct YieldMultiply.Execution",
        name: "order",
        type: "tuple",
      },
    ],
    name: "settle",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
] as const;
export const multiplyDeployments = {
  chains: {
    "1": {
      usdToken: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      usdSymbol: "USDC",
      multiply: null,
      codeHash: null,
    },
    "4663": {
      usdToken: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
      usdSymbol: "USDG",
      multiply: null,
      codeHash: null,
    },
    "8453": {
      usdToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      usdSymbol: "USDC",
      multiply: "0xe327da34b0e50728c5d0fcf54c3a0b9bcbc6d090",
      codeHash:
        "0x82e030b463e3c406d08491fffea2e0df7227eed1745877943bc8ced53b5c16ea",
    },
  },
} as const;
export const morphoDeployments = {
  "1": "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  "4663": "0x9D53d5E3bd5E8d4Cbfa6DB1ca238AEA02E651010",
  "8453": "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
} as const;
