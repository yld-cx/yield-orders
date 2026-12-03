import { afterEach, describe, it, expect, vi } from "vitest";
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  type PublicClient,
} from "viem";
import {
  atomicRequestUnsupported,
  swapCalls,
  swapRequest,
  SwapRateLimitError,
} from "../lib/swap-flow.ts";
import {
  CLASSIC_ROUTING,
  PERMIT2,
  ROUTE_VERSION,
  permit2Abi,
  swapNetwork,
  type SwapQuoteResult,
  type SwapInput,
} from "@yld-cx/sdk/uniswap";
const TOKEN = "0x1111111111111111111111111111111111111111";
const OWNER = "0x2222222222222222222222222222222222222222";
const ROUTER = swapNetwork(8453).router;
const permitTransaction = {
  to: PERMIT2,
  value: "0",
  chainId: 8453,
  data: encodeFunctionData({
    abi: permit2Abi,
    functionName: "approve",
    args: [TOKEN, ROUTER, 100n, 1000],
  }),
};
const quote: SwapQuoteResult = {
  chainId: 8453,
  swapper: OWNER,
  tokenIn: TOKEN,
  tokenOut: OWNER,
  amountIn: "100",
  estimatedAmountOut: "200",
  minimumAmountOut: "199",
  routing: CLASSIC_ROUTING,
  routeVersion: ROUTE_VERSION,
  quotedAt: 0,
  expiresAt: 100,
  routeId: "test",
  transaction: { to: ROUTER, data: "0x12345678", value: "0", chainId: 8453 },
  permitTransaction,
};
afterEach(() => vi.unstubAllGlobals());
describe("swap quote identity", () => {
  const input: SwapInput = {
    chainId: 8453,
    tokenIn: TOKEN,
    tokenOut: OWNER,
    amount: "100",
    swapper: OWNER,
    slippage: 0.5,
  };
  it("accepts a fresh quote matching the exact payment and pair", async () => {
    const current = { ...quote, expiresAt: Date.now() + 45000 };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(current));
    vi.stubGlobal("fetch", fetcher);
    expect(await swapRequest(input)).toEqual(current);
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).toEqual(input);
  });
  it("exposes the server's retry delay for a rate-limited quote", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { error: "Too many swap requests" },
        { status: 429, headers: { "Retry-After": "37" } },
      ),
    );
    await expect(swapRequest(input)).rejects.toMatchObject({
      message: "Too many swap requests",
      retryAfter: 37000,
    });
    await expect(swapRequest(input)).rejects.toBeInstanceOf(SwapRateLimitError);
  });
  it.each([null, "invalid", "-1", "Infinity"])(
    "does not schedule a retry for an unusable Retry-After header: %s",
    async (retryAfter) => {
      vi.stubGlobal("fetch", async () =>
        Response.json(
          { error: "Too many swap requests" },
          {
            status: 429,
            headers: retryAfter === null ? {} : { "Retry-After": retryAfter },
          },
        ),
      );
      await expect(swapRequest(input)).rejects.not.toBeInstanceOf(
        SwapRateLimitError,
      );
    },
  );
  it.each([
    { tokenIn: OWNER },
    { tokenOut: TOKEN },
    { amountIn: "101" },
    { chainId: 1 },
    { swapper: TOKEN },
  ])("rejects changed quote identity %j", async (changed) => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ ...quote, expiresAt: Date.now() + 45000, ...changed }),
    );
    await expect(swapRequest(input)).rejects.toThrow("no longer matches");
  });
  it("rejects expired executable quotes before enabling a swap", async () => {
    vi.stubGlobal("fetch", async () => Response.json(quote));
    await expect(swapRequest(input)).rejects.toThrow("expired");
  });
});
function rpc(
  allowance = 0n,
  permitted = 0n,
  balance = 100n,
  expiration = 1000,
) {
  const multicall = vi.fn(async () => [
    balance,
    allowance,
    [permitted, expiration, 0],
  ]);
  return { multicall } as unknown as PublicClient;
}
describe("swap wallet planning", () => {
  it("offers sequential fallback only for atomic capability errors", () => {
    expect(atomicRequestUnsupported({ cause: { code: 5760 } })).toBe(true);
    expect(atomicRequestUnsupported({ code: -32601 })).toBe(true);
    expect(atomicRequestUnsupported({ cause: { code: 4001 } })).toBe(false);
    const cycle: { cause?: unknown } = {};
    cycle.cause = cycle;
    expect(atomicRequestUnsupported(cycle)).toBe(false);
  });
  it("reads RPC allowances and orders exact ERC20 approval, Permit2 authorization and swap", async () => {
    const client = rpc();
    const calls = await swapCalls(client, quote, OWNER, 8453, 0);
    expect(calls.map((c) => c.to)).toEqual([TOKEN, PERMIT2, ROUTER]);
    expect(
      decodeFunctionData({ abi: erc20Abi, data: calls[0].data }).args,
    ).toEqual([PERMIT2, 100n]);
    expect(client.multicall).toHaveBeenCalledTimes(1);
    expect(client.multicall).toHaveBeenCalledWith(
      expect.objectContaining({
        allowFailure: false,
        contracts: [
          expect.objectContaining({ functionName: "balanceOf", args: [OWNER] }),
          expect.objectContaining({
            functionName: "allowance",
            args: [OWNER, PERMIT2],
          }),
          expect.objectContaining({
            functionName: "allowance",
            args: [OWNER, TOKEN, ROUTER],
          }),
        ],
      }),
    );
  });
  it("resets an insufficient nonzero ERC20 allowance before exact approval", async () => {
    const calls = await swapCalls(rpc(1n), quote, OWNER, 8453, 0);
    expect(calls.map((c) => c.to)).toEqual([TOKEN, TOKEN, PERMIT2, ROUTER]);
    expect(
      decodeFunctionData({ abi: erc20Abi, data: calls[0].data }).args,
    ).toEqual([PERMIT2, 0n]);
  });
  it("skips token and Permit2 authorizations independently when RPC shows enough allowance", async () => {
    expect(
      (await swapCalls(rpc(100n), quote, OWNER, 8453, 0)).map((c) => c.to),
    ).toEqual([PERMIT2, ROUTER]);
    expect(
      (await swapCalls(rpc(0n, 100n), quote, OWNER, 8453, 0)).map((c) => c.to),
    ).toEqual([TOKEN, ROUTER]);
    expect(
      (await swapCalls(rpc(100n, 100n), quote, OWNER, 8453, 0)).map(
        (c) => c.to,
      ),
    ).toEqual([ROUTER]);
  });
  it("requires a fresh API permit transaction after an existing Permit2 authorization expires", async () => {
    const noPermit = { ...quote, permitTransaction: undefined };
    await expect(
      swapCalls(rpc(100n, 100n, 100n, 0), noPermit, OWNER, 8453, 0),
    ).rejects.toThrow("Permit2 allowance changed");
    await expect(
      swapCalls(rpc(100n, 0n), noPermit, OWNER, 8453, 0),
    ).rejects.toThrow("Permit2 allowance changed");
  });
  it("rejects an insufficient current balance before planning any wallet calls", async () => {
    await expect(
      swapCalls(rpc(0n, 0n, 99n), quote, OWNER, 8453, 0),
    ).rejects.toThrow("available token balance");
  });
  it("rejects stale, wrong-chain, wrong-swapper and exact-output quotes before reading RPC", async () => {
    const client = rpc();
    await expect(swapCalls(client, quote, OWNER, 8453, 101)).rejects.toThrow();
    await expect(swapCalls(client, quote, OWNER, 1, 0)).rejects.toThrow();
    await expect(
      swapCalls(client, { ...quote, swapper: TOKEN }, OWNER, 8453, 0),
    ).rejects.toThrow();
    await expect(
      swapCalls(client, { ...quote, maximumAmountIn: "101" }, OWNER, 8453, 0),
    ).rejects.toThrow();
    expect(client.multicall).not.toHaveBeenCalled();
  });
});
