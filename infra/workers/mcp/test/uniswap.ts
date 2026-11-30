import assert from "node:assert/strict";
import {
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  parseAbi,
  parseAbiParameters,
  type Address,
  type PublicClient,
} from "viem";
import { PERMIT2, permit2Abi, swapNetwork } from "@yld-cx/sdk/uniswap";

const quoter = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const router = swapNetwork(8453).router;
const routerAbi = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
]);
const swap = parseAbiParameters(
  "address recipient,uint256 amountIn,uint256 minimumOut,bytes path,bool payerIsUser,uint256[] minHopPriceX36",
);

interface Quote {
  chainId: number;
  tradeType: string;
  swapper: Address;
  input: { token: Address; amount: string };
  output: { token: Address; amount: string; recipient: Address };
  slippage: number;
  aggregatedOutputs: {
    token: Address;
    recipient: Address;
    minAmount: string;
    bps: number;
    amount: string;
  }[];
  fee: number;
}

export function mockUniswapOnFork(
  rpc: PublicClient,
  passthrough: typeof fetch,
) {
  return async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "trade-api.gateway.uniswap.org")
      return passthrough(input, init);
    assert.equal(request.headers.get("x-universal-router-version"), "2.1.2");
    assert.equal(request.headers.get("x-api-key"), "local-fork");
    if (url.pathname === "/v1/swap") {
      const { quote, deadline } = (await request.json()) as {
        quote: Quote;
        deadline: number;
      };
      const path = encodePacked(
        ["address", "uint24", "address"],
        [quote.input.token, quote.fee, quote.output.token],
      );
      const args = encodeAbiParameters(swap, [
        quote.swapper,
        BigInt(quote.input.amount),
        BigInt(quote.aggregatedOutputs[0].minAmount),
        path,
        true,
        [],
      ]);
      return Response.json({
        swap: {
          to: router,
          chainId: 8453,
          from: quote.swapper,
          value: "0",
          data: encodeFunctionData({
            abi: routerAbi,
            functionName: "execute",
            args: ["0x00", [args], BigInt(deadline)],
          }),
        },
      });
    }
    const {
      tokenIn,
      tokenOut,
      amount,
      swapper,
      slippageTolerance,
      permitAmount,
      generatePermitAsTransaction,
    } = (await request.json()) as {
      tokenIn: Address;
      tokenOut: Address;
      amount: string;
      swapper: Address;
      slippageTolerance: number;
      permitAmount: string;
      generatePermitAsTransaction: boolean;
    };
    assert.equal(permitAmount, "EXACT");
    assert.equal(generatePermitAsTransaction, true);
    const prices = await Promise.all(
      [500, 3000, 100].map(async (fee) => {
        try {
          const { result } = await rpc.simulateContract({
            address: quoter,
            abi: quoterAbi,
            functionName: "quoteExactInputSingle",
            args: [
              {
                tokenIn,
                tokenOut,
                amountIn: BigInt(amount),
                fee,
                sqrtPriceLimitX96: 0n,
              },
            ],
          });
          return { fee, amountOut: result[0] };
        } catch {
          return { fee, amountOut: 0n };
        }
      }),
    );
    const { fee, amountOut } = prices.reduce((best, item) =>
      item.amountOut > best.amountOut ? item : best,
    );
    if (amountOut === 0n) return Response.json({}, { status: 422 });
    const minimum =
      (amountOut * (10_000n - BigInt(Math.ceil(slippageTolerance * 100)))) /
      10_000n;
    return Response.json({
      routing: "CLASSIC",
      permitData: null,
      quote: {
        chainId: 8453,
        tradeType: "EXACT_INPUT",
        swapper,
        fee,
        input: { token: tokenIn, amount },
        output: {
          token: tokenOut,
          amount: String(amountOut),
          recipient: swapper,
        },
        slippage: slippageTolerance,
        aggregatedOutputs: [
          {
            token: tokenOut,
            amount: String(amountOut),
            minAmount: String(minimum),
            recipient: swapper,
            bps: 10000,
          },
        ],
      },
      permitTransaction: {
        to: PERMIT2,
        chainId: 8453,
        value: "0",
        data: encodeFunctionData({
          abi: permit2Abi,
          functionName: "approve",
          args: [
            tokenIn,
            router,
            BigInt(amount),
            Math.floor(Date.now() / 1000) + 300,
          ],
        }),
      },
    });
  };
}
