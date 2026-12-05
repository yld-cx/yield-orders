import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import { BASIS_POINTS, PERCENT_SCALE } from "../constants.ts";
import { networkChainIds, type NetworkChainId } from "../ethereum/networks.ts";

export type SwapChain = NetworkChainId;
export const DEFAULT_SWAP_SLIPPAGE = 0.5;
export const MAX_SWAP_SLIPPAGE = 1;
export const SwapTradeType = {
  ExactInput: "EXACT_INPUT",
  ExactOutput: "EXACT_OUTPUT",
} as const;
export const CLASSIC_ROUTING = "CLASSIC";
export interface SwapInput {
  chainId: SwapChain;
  tokenIn: Address;
  tokenOut: Address;
  amount: string;
  swapper: Address;
  /** Exact-input output recipient. Defaults to the swapper. */
  recipient?: Address;
  slippage: number;
  deadline?: number;
  tradeType?: typeof SwapTradeType.ExactOutput;
}
export interface SwapTransaction {
  to: Address;
  data: Hex;
  value: string;
  chainId: number;
}
export interface SwapQuoteResult {
  chainId: SwapChain;
  /** Account the quote was requested to charge and pay. */
  swapper: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: string;
  estimatedAmountOut: string;
  minimumAmountOut: string;
  maximumAmountIn?: string;
  routing: typeof CLASSIC_ROUTING;
  routeVersion: string;
  quotedAt: number;
  expiresAt: number;
  routeId: string;
  transaction: SwapTransaction;
  permitTransaction?: SwapTransaction;
}
/** Non-executable AMM quote for discovery and valuation. */
export interface SwapPriceResult {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: string;
  estimatedAmountOut: string;
  minimumAmountOut: string;
  maximumAmountIn?: string;
  quotedAt: number;
  priceImpact?: number;
  blockNumber?: string;
}
export class SwapError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
    this.name = "SwapError";
  }
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SwapError("Invalid swap response", 502);
  return value as Record<string, unknown>;
}
export function address(value: unknown): Address {
  if (
    typeof value !== "string" ||
    !isAddress(value, { strict: false }) ||
    value.toLowerCase() === zeroAddress ||
    value.toLowerCase() === "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  )
    throw new SwapError("An ERC-20 address is required");
  return value.toLowerCase() as Address;
}
export function rawAmount(value: unknown, allowZero = false): string {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d{0,77})$/.test(value) ||
    BigInt(value) >= 2n ** 256n ||
    (!allowZero && BigInt(value) === 0n)
  )
    throw new SwapError("Invalid raw token amount");
  return value;
}
export function same(a: unknown, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}
export function isSwapSlippage(value: unknown): value is number {
  return typeof value === "number" && value > 0 && value <= MAX_SWAP_SLIPPAGE;
}
export function minimumSwapOutput(estimatedOut: bigint, slippage: number) {
  const slippageBps = BigInt(Math.ceil(slippage * PERCENT_SCALE));
  return (estimatedOut * (BASIS_POINTS - slippageBps)) / BASIS_POINTS;
}
export function maximumSwapInput(estimatedIn: bigint, slippage: number) {
  const slippageBps = BigInt(Math.ceil(slippage * PERCENT_SCALE));
  const numerator = estimatedIn * (BASIS_POINTS + slippageBps);
  return (numerator + BASIS_POINTS - 1n) / BASIS_POINTS;
}
export function parseSwapInput(value: unknown, now = Date.now()): SwapInput {
  const v = record(value);
  if (
    Object.keys(v).some(
      (k) =>
        ![
          "chainId",
          "tokenIn",
          "tokenOut",
          "amount",
          "swapper",
          "recipient",
          "slippage",
          "deadline",
          "tradeType",
        ].includes(k),
    )
  )
    throw new SwapError("Unknown swap field");
  if (!networkChainIds.some((chainId) => chainId === v.chainId))
    throw new SwapError("Unsupported swap chain");
  const tokenIn = address(v.tokenIn),
    tokenOut = address(v.tokenOut);
  if (tokenIn === tokenOut || !isSwapSlippage(v.slippage))
    throw new SwapError(
      `Invalid tokens or slippage (maximum ${MAX_SWAP_SLIPPAGE}%)`,
    );
  if (v.tradeType !== undefined && v.tradeType !== SwapTradeType.ExactOutput)
    throw new SwapError("Unsupported swap trade type");
  if (v.tradeType && v.recipient !== undefined)
    throw new SwapError("Custom recipients require exact-input swaps");
  if (
    v.deadline !== undefined &&
    (!Number.isSafeInteger(v.deadline) ||
      Number(v.deadline) < now / 1000 + 30 ||
      Number(v.deadline) > now / 1000 + 1800)
  )
    throw new SwapError("Invalid swap deadline");
  return {
    chainId: v.chainId as SwapChain,
    tokenIn,
    tokenOut,
    amount: rawAmount(v.amount),
    swapper: address(v.swapper),
    ...(v.recipient === undefined ? {} : { recipient: address(v.recipient) }),
    slippage: v.slippage,
    ...(v.tradeType === undefined ? {} : { tradeType: v.tradeType }),
    ...(v.deadline === undefined ? {} : { deadline: Number(v.deadline) }),
  };
}
