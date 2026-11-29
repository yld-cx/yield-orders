import {
  SwapError,
  referenceQuote,
  type UniswapClient,
  type SwapChain,
} from "@yld-cx/sdk/uniswap";
import type { Address } from "viem";
import type { Candidate } from "./shared.ts";
import { quoteResolverCandidate } from "@yld-cx/sdk/ethereum";
import type { Tick } from "./ticks.ts";
export class Quotes {
  remaining: number;
  readonly api: UniswapClient;
  readonly chainId: SwapChain;
  readonly resolver: Address;
  readonly slippage: number;
  constructor(
    api: UniswapClient,
    chainId: SwapChain,
    resolver: Address,
    slippage: number,
    budget: number,
  ) {
    this.api = api;
    this.chainId = chainId;
    this.resolver = resolver;
    this.slippage = slippage;
    this.remaining = budget;
  }
  chargeRequest() {
    if (this.remaining <= 0) throw new Error("QuoteBudgetExceeded");
    this.remaining--;
  }
  async leg(input: Address, output: Address, amount: bigint, deadline: number) {
    if (this.remaining <= 0) throw new Error("QuoteBudgetExceeded");
    try {
      return await this.api.quote({
        chainId: this.chainId,
        mode: "resolver-router",
        tokenIn: input,
        tokenOut: output,
        amount: amount.toString(),
        swapper: this.resolver,
        slippage: this.slippage,
        deadline,
      });
    } catch (error) {
      // Stop this pass after 429; the next cron invocation supplies backoff.
      if (error instanceof SwapError && error.status === 429)
        this.remaining = 0;
      throw error;
    }
  }
  async price(input: Address, output: Address, amount: bigint) {
    if (this.remaining <= 0) throw new Error("QuoteBudgetExceeded");
    try {
      return await this.api.price({
        chainId: this.chainId,
        mode: "resolver-router",
        tokenIn: input,
        tokenOut: output,
        amount: amount.toString(),
        swapper: this.resolver,
        slippage: this.slippage,
      });
    } catch (error) {
      if (error instanceof SwapError && error.status === 429)
        this.remaining = 0;
      throw error;
    }
  }
  async reference(
    input: Address,
    output: Address,
    amount: bigint,
    maximumImpact: number,
  ) {
    return referenceQuote(
      { price: (request) => this.price(input, output, BigInt(request.amount)) },
      {
        chainId: this.chainId,
        mode: "resolver-router",
        tokenIn: input,
        tokenOut: output,
        amount: String(amount),
        swapper: this.resolver,
        slippage: this.slippage,
      },
      { maximumImpact },
    );
  }
  async candidate(
    tick: Tick,
    amount: bigint,
    flashToken: Address,
    flashAmount: bigint,
  ): Promise<Candidate | undefined> {
    return quoteResolverCandidate(
      tick,
      amount,
      flashToken,
      flashAmount,
      Math.floor(Date.now() / 1000) + 180,
      (input, output, value, deadline) =>
        this.leg(input, output, value, deadline),
    );
  }
}
