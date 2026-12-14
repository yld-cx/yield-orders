import { isAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  MAX_DECIMAL_INPUT_LENGTH,
  MAX_TICK,
  MIN_TICK,
  PRODUCT_MARKET,
} from "@yld-cx/sdk";
import { DEFAULT_NETWORK } from "@yld-cx/sdk/ethereum";
import { DEFAULT_SWAP_SLIPPAGE, MAX_SWAP_SLIPPAGE } from "@yld-cx/sdk/uniswap";
import { dataInputs } from "./data.ts";

export const Operation = {
  Provide: "provide",
  Grid: "grid",
  Rent: "rent",
  Swap: "swap",
  MarketSwap: "market_swap",
  Resolve: "resolve",
  Repay: "repay",
  Withdraw: "withdraw",
  Collect: "collect",
  Close: "close",
  Settle: "settle",
} as const;
export type Operation = (typeof Operation)[keyof typeof Operation];
const operationName = z.enum(Operation);

const address = z
  .string()
  .refine(
    (value): value is Address => isAddress(value, { strict: false }),
    "Expected an EVM address",
  );
const hash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .refine((value): value is Hex => true);
const uint = z
  .string()
  .regex(/^\d{1,78}$/)
  .refine((value) => BigInt(value) < 2n ** 256n, "Value exceeds uint256");
const decimal = z
  .string()
  .max(160)
  .regex(
    /^(?:\d+(?:\.\d+)?|\.\d+)$/,
    "Expected a token amount as a decimal string",
  );
const integer = z.number().int();
const account = address
  .optional()
  .describe(
    "Actual sending or portfolio address. Required without a connected wallet.",
  );
const pair = {
  tokenA: address.describe("One ERC-20 address in the pair"),
  tokenB: address.describe("The other ERC-20 address in the pair"),
};
const tickId = uint.describe(
  "Tick ID from book or portfolio, as a decimal string",
);
const amount = decimal.describe("Human-readable amount of the Tick Asset");
const durationDays = integer
  .min(1)
  .max(106751991167300)
  .describe("Rental term in days");
const deadline = integer
  .positive()
  .optional()
  .describe("Unix seconds. Defaults to five minutes from chain time.");
const referenceInput = {
  ...pair,
  baseTick: integer
    .min(MIN_TICK)
    .max(MAX_TICK)
    .multipleOf(PRODUCT_MARKET.stepTicks)
    .optional()
    .describe(
      "Canonical grid-aligned price tick. Use instead of referencePrice.",
    ),
  referencePrice: z
    .string()
    .max(MAX_DECIMAL_INPUT_LENGTH)
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/)
    .optional()
    .describe(
      "Indicative price in quote tokens per base token, with the lower token address as base. Use instead of baseTick.",
    ),
};
const oneReference = (input: { baseTick?: number; referencePrice?: string }) =>
  input.baseTick === undefined || input.referencePrice === undefined;

const tradingInputs = {
  tokenIn: address.optional().describe("ERC-20 input token for market_swap"),
  tokenOut: address.optional().describe("ERC-20 output token for market_swap"),
  minAmountOut: decimal
    .optional()
    .describe(
      "Required minimum market swap output in human token units for preparation",
    ),
  slippage: z
    .number()
    .positive()
    .max(MAX_SWAP_SLIPPAGE)
    .optional()
    .describe(
      `Maximum slippage percentage for market_swap or resolve. Defaults to ${DEFAULT_SWAP_SLIPPAGE}%.`,
    ),
  tickIds: z
    .array(tickId)
    .min(1)
    .max(8)
    .optional()
    .describe("Resolve up to eight explicit tick IDs"),
  minProfitUsd: decimal
    .optional()
    .describe(
      "Minimum estimated net Resolver profit in accounting-token USD units",
    ),
  baseTick: referenceInput.baseTick,
  referencePrice: referenceInput.referencePrice,
};
const operation = {
  operation: operationName,
  ...tradingInputs,
  tickId: tickId.optional(),
  positionId: uint.optional().describe("Rental position ID from portfolio"),
  amount: amount.optional(),
  tokenA: pair.tokenA.optional(),
  tokenB: pair.tokenB.optional(),
  asset: address
    .optional()
    .describe(
      "Deposited ERC-20 for a new Limit level. Must belong to the pair.",
    ),
  price: decimal
    .optional()
    .describe(
      "New Limit level price in Quote per deposited Asset. Snaps to the nearest tick.",
    ),
  durationDays: durationDays.optional(),
  deadline,
  maxQuoteIn: decimal
    .optional()
    .describe("Required for Swap. Maximum human-readable Quote input."),
  maxFullTermYieldAsset: decimal
    .optional()
    .describe("Required for Rent. Maximum total yield in Asset units."),
  maxYieldAsset: decimal
    .optional()
    .describe("Required for Repay. Maximum accrued yield in Asset units."),
  minAssetOut: decimal.optional().describe("Minimum Asset output for Swap or Withdraw"),
  minQuoteOut: decimal.optional().describe("Minimum Quote output for Withdraw"),
  linked: z.boolean().optional().describe("Use Linked liquidity"),
  shares: uint.optional().describe("Raw Linked shares to withdraw"),
  minOwnershipOut: uint.optional().describe("Minimum ownership returned by Supply, in raw protocol units"),
  prices: z.array(decimal).min(2).max(16).optional().describe("Grid level prices"),
  amounts: z.array(decimal).min(2).max(16).optional().describe("Asset input for each grid price"),

};
export function commandInputsFor(defaultChain: string) {
  const chain = z
    .string()
    .max(32)
    .default(defaultChain)
    .describe(`Network slug or CAIP-2 ID. Defaults to ${defaultChain}.`);
  return {
    protocol: z.strictObject({}),
    networks: z.strictObject({}),
    markets: z.strictObject({
      chain,
      token: address.optional(),
      offset: integer.min(0).default(0),
      limit: integer.min(1).max(20).default(10),
    }),
    price: z
      .strictObject({ chain, ...referenceInput })
      .refine(oneReference, "Specify one of baseTick and referencePrice"),
    book: z
      .strictObject({
        chain,
        ...referenceInput,
        durationDays: durationDays.default(PRODUCT_MARKET.duration),
        radius: integer
          .min(0)
          .max(48)
          .default(10)
          .describe("Number of grid steps on either side of baseTick"),
      })
      .refine(oneReference, "Specify one of baseTick and referencePrice"),
    balances: z.strictObject({
      chain,
      account,
      tokens: z
        .array(address)
        .max(20)
        .default([])
        .describe(
          "ERC-20 addresses. The selected network's native currency is included.",
        ),
    }),
    portfolio: z.strictObject({
      chain,
      account,
      offset: integer.min(0).default(0),
      limit: integer.min(1).max(30).default(10),
      blockNumber: uint.optional(),
    }),
    quote: z.strictObject({
      chain,
      operation: z.enum([
        Operation.Provide,
        Operation.Rent,
        Operation.Swap,
        Operation.Repay,
        Operation.MarketSwap,
        Operation.Resolve,
      ]),
      account,
      ...tradingInputs,
      deadline,
      tickId: tickId.optional(),
      positionId: uint.optional(),
      amount: amount.optional(),
      tokenA: pair.tokenA.optional(),
      tokenB: pair.tokenB.optional(),
      asset: operation.asset,
      price: operation.price,
      durationDays: operation.durationDays,
      linked: operation.linked,
    }),
    prepare: z.strictObject({ chain, account, ...operation }),
    simulate: z.strictObject({
      chain,
      account,
      ...operation,
      atomic: z
        .boolean()
        .default(false)
        .describe(
          "Use eth_simulateV1 to include unsigned ERC-20 approval calls in the simulation.",
        ),
    }),
    multiply: z.strictObject({
      chain,
      account,
      token: address,
      action: z.enum(["state", "open", "close"]).default("state"),
      side: z.enum(["pump", "dump"]).optional(),
      amount: decimal.optional().describe("Additional capital in the market USD token"),
      multiplier: integer.min(2).optional(),
      baseTick: referenceInput.baseTick,
    }),
    flash: z.strictObject({
      chain,
      token: address,
      amount,
      callback: address.describe("Deployed contract implementing onYieldOrdersFlash"),
      data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/).max(32770).default("0x").transform((data) => data as Hex),
    }),
    status: z
      .strictObject({
        chain,
        hash: hash
          .optional()
          .describe("Transaction hash from the submitting wallet"),
        userOperationHash: hash
          .optional()
          .describe("ERC-4337 UserOperation hash on the specified network"),
      })
      .refine(
        ({ hash, userOperationHash }) => !!hash !== !!userOperationHash,
        "Specify one transaction or UserOperation hash",
      ),
    ...dataInputs,
  };
}

export const commandInputs = commandInputsFor(DEFAULT_NETWORK);

export type Command = keyof typeof commandInputs;
export type CommandInput<K extends Command> = z.input<
  (typeof commandInputs)[K]
>;
export type ParsedInput<K extends Command> = z.output<
  (typeof commandInputs)[K]
>;
export const descriptions: Record<Command, string> = {
  multiply: "Read a Multiply Position Account or simulate and build its owner-authorized wallet batch.",
  flash: "Encode and simulate a Flash for a deployed callback contract.",
  protocol:
    "Understand Yield Orders, execution constraints and how positions resolve.",
  networks:
    "List supported chains, deployment addresses and expected runtime code hashes.",
  markets:
    "Page through YieldList markets and onchain token metadata. Filter by an optional token address.",
  price:
    "Read the indicative Uniswap reference price and its canonical grid tick, or resolve an explicit override.",
  book: "Read current Bid and Ask liquidity on a bounded price grid for a token pair.",
  balances: "Read native and requested ERC-20 balances for an address.",
  portfolio:
    "Read paginated Limit and rental positions, claimable amounts, maturity and repayment requirements.",
  quote:
    "Quote Provide, Swap, Rent, Repay, Uniswap market_swap, or YieldResolver resolve. For a new Provide level, use tokenA, tokenB, asset and price.",
  prepare:
    "Prepare unsigned calls for Provide, Rent, Swap, Repay, Withdraw, Collect, Close, Settle, market_swap, or resolve. Explicit caps protect cost and output.",
  simulate:
    "Prepare and dry-run an operation with the actual sender. Include approvals if the RPC supports eth_simulateV1.",
  status:
    "Read a transaction or Safe Agent Wallet UserOperation receipt and its protocol events, or check whether the hash is pending or unknown.",
  tokens: "Read indexed token metadata, logos and indicative USD prices.",
  events:
    "Read filtered indexed Yield Orders history. Use nextCursor to paginate.",
  ticks:
    "Scan indexed active liquidity across markets. Use markets for market discovery and book for live liquidity.",
};
