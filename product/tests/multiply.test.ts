import { describe, expect, it, vi } from "vitest";
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
} from "viem";
import {
  accruedMultiplyYield,
  MultiplyClient,
  multiplyMarket,
  predictPositionAccount,
  resolverChainConfig,
  validateMultiplyRentals,
  type EthereumClient,
} from "@yld-cx/sdk/ethereum";
import {
  minimumSwapOutput,
  ROUTE_VERSION,
  swapNetwork,
} from "@yld-cx/sdk/uniswap";
import { predictAgentWallet } from "@yld-cx/sdk/safe";
import { defaultMultiplyPath, parseMultiplyRoute } from "@/lib/multiply-route";
import { registry } from "@/lib/registry";

const owner = "0x00000000000000000000000000000000000000a1" as const;
const cbBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
const market = multiplyMarket("base", cbBTC);
const account = predictPositionAccount(owner, market);

function rental(id: bigint, side: "pump" | "dump", user = account) {
  return {
    id,
    user,
    status: 1,
    openedAt: 10n,
    maturity: 604810n,
    tickId: 1n,
    tickSeq: 0n,
    assetAmount: 100n,
    quotePrincipal: 120n,
    fullTermYieldAsset: 20n,
    closeFee: 1n,
    tick: {
      asset: side === "pump" ? market.quoteToken : market.token,
      quote: side === "pump" ? market.token : market.quoteToken,
      durationDays: 7n,
      priceX128: 1n << 128n,
      availableSupply: 100n,
      workingSupply: 0n,
      exitWorking: 0n,
      activeWorking: 0n,
      activePrincipal: 100n,
      settleCursor: 0n,
    },
  };
}

describe("Multiply identity and reconstruction", () => {
  it("prefers the listed WETH market and otherwise uses the first listed market in the quote currency", () => {
    const network = "eip155:8453";
    const weth = resolverChainConfig[8453].wrappedNative;
    const wrappedMarket = registry.getMarket(network, weth, market.quoteToken)!;
    const bitcoinMarket = registry.getMarket(
      network,
      cbBTC,
      market.quoteToken,
    )!;
    const lookup = vi
      .spyOn(registry, "getMarketsByToken")
      .mockReturnValueOnce([bitcoinMarket, wrappedMarket])
      .mockReturnValueOnce([bitcoinMarket])
      .mockReturnValueOnce([]);
    const preferred = defaultMultiplyPath("base");
    const fallback = defaultMultiplyPath("base");
    const empty = defaultMultiplyPath("base");
    lookup.mockRestore();
    expect(preferred).toBe(`/multiply/base/${weth}`);
    expect(fallback).toBe(`/multiply/base/${cbBTC}`);
    expect(empty).toBeUndefined();
  });

  it("uses a canonical token address and a chain-scoped, market-scoped position account", () => {
    const route = parseMultiplyRoute("BASE", cbBTC.toUpperCase());
    expect(route.market).toEqual(market);
    expect(route.path).toBe(`/multiply/base/${cbBTC}`);
    expect(account).not.toBe(predictAgentWallet(owner, 0));
    expect(predictPositionAccount(getAddress(owner), route.market)).toBe(
      account,
    );
    expect(
      predictPositionAccount(owner, multiplyMarket("ethereum", cbBTC)),
    ).not.toBe(account);
    expect(
      predictPositionAccount(
        owner,
        multiplyMarket("base", "0x4200000000000000000000000000000000000006"),
      ),
    ).not.toBe(account);
    expect(() => parseMultiplyRoute("base", market.quoteToken)).toThrow();
    expect(() => parseMultiplyRoute("base", "0x0000")).toThrow();
  });

  it("validates the maximum active ID independent of array ordering", () => {
    const stored = { amount: 10n, size: 100n, index: 42n };
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump"), rental(4n, "pump")],
        stored,
        account,
        market,
      ),
    ).toBe("pump");
    expect(
      validateMultiplyRentals(
        [rental(42n, "dump"), rental(4n, "dump")],
        stored,
        account,
        market,
      ),
    ).toBe("dump");
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump"), rental(100n, "pump")],
        stored,
        account,
        market,
      ),
    ).toBeNull();
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump", owner)],
        stored,
        account,
        market,
      ),
    ).toBeNull();
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump"), rental(4n, "dump")],
        stored,
        account,
        market,
      ),
    ).toBeNull();
    expect(validateMultiplyRentals([], stored, account, market)).toBeNull();
  });

  it("uses the protocol's one-second minimum and rounds accrued Yield up", () => {
    const position = rental(42n, "pump");
    expect(accruedMultiplyYield(position, position.openedAt)).toBe(1n);
    expect(accruedMultiplyYield(position, position.openedAt + 302400n)).toBe(
      10n,
    );
    expect(accruedMultiplyYield(position, position.openedAt + 302401n)).toBe(
      11n,
    );
  });
});

describe("Multiply rental routing", () => {
  it("uses seven-day liquidity across ticks and samples above a failed multiplier", async () => {
    const raw = 1n << 128n;
    const pumpTick = (id: bigint, days: bigint, supply: bigint) => ({
      id,
      pairId: 1n,
      direction: 0 as const,
      priceTick: 0,
      durationDays: Number(days),
      state: {
        ...rental(id, "pump").tick,
        priceX128: raw,
        durationDays: days,
        availableSupply: supply,
      },
    });
    const sdk = {
      quoteUse: async (_id: bigint, principal: bigint) => [
        principal,
        (principal + 999n) / 1_000n,
      ],
    } as unknown as EthereumClient;
    const client = new MultiplyClient(sdk, market, async (input) => {
      const amount = BigInt(input.amount);
      if (amount === 5_000_000n || amount > 25_000_000n)
        throw new Error("No AMM route");
      const minimum = minimumSwapOutput(amount, input.slippage);
      const routerAbi = parseAbi([
        "function execute(bytes, bytes[], uint256) payable",
      ]);
      return {
        chainId: input.chainId,
        mode: input.mode,
        tokenIn: input.tokenIn,
        tokenOut: input.tokenOut,
        amountIn: input.amount,
        minimumAmountOut: String(minimum),
        estimatedAmountOut: String(amount),
        routeVersion: ROUTE_VERSION,
        quotedAt: Date.now(),
        expiresAt: input.deadline! * 1000,
        routeId: "test",
        routing: "CLASSIC",
        transaction: {
          chainId: input.chainId,
          to: swapNetwork(input.chainId)!.router,
          value: "0",
          data: encodeFunctionData({
            abi: routerAbi,
            functionName: "execute",
            args: [
              "0x08",
              [
                encodeAbiParameters(
                  parseAbiParameters(
                    "address, uint256, uint256, address[], bool, uint256[]",
                  ),
                  [
                    input.swapper,
                    amount,
                    minimum,
                    [input.tokenIn, input.tokenOut],
                    true,
                    [],
                  ],
                ),
              ],
              BigInt(input.deadline!),
            ],
          }),
        },
      };
    });
    const snapshot = {
      block: { number: 10n, timestamp: BigInt(Math.floor(Date.now() / 1000)) },
      flash: 100_000_000n,
      ticks: [
        pumpTick(1n, 7n, 14_000_000n),
        pumpTick(2n, 7n, 14_000_000n),
        {
          ...pumpTick(3n, 30n, 100_000_000n),
          state: {
            ...pumpTick(3n, 30n, 100_000_000n).state,
            quote: zeroAddress,
          },
        },
      ],
    } as unknown as Awaited<ReturnType<MultiplyClient["discoverRentals"]>>;
    const input = { owner, market, amount: 1_000_000n };
    const limits = await client.quoteMaxMultiplier(input, snapshot);
    expect(limits.dump.maximum).toBe(0);
    expect(limits.pump.executable).not.toContain(5);
    expect(limits.pump.maximum).toBeGreaterThanOrEqual(20);
    const quote = await client.quoteOpeningRoute(
      { ...input, side: "pump", multiplier: 20 },
      snapshot,
    );
    expect(quote.allocations.map(({ tick }) => tick.id).sort()).toEqual([
      1n,
      2n,
    ]);
    expect(quote.flashAmount).toBe(19_000_000n);
    expect(quote.size).toBe(20_000_000n);
  });
});
