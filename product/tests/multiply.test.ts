import { describe, expect, it, vi } from "vitest";
import { MAX_DISCOVERY_LEVELS } from "@yld-cx/sdk";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  keccak256,
  padHex,
  parseAbi,
  parseAbiParameters,
  ResourceNotFoundRpcError,
  sliceHex,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import {
  accruedMultiplyYield,
  confirmMultiplyBalance,
  emptyMultiplyPosition,
  authorizeMultiply,
  MAX_TICK,
  MIN_TICK,
  MultiplyClient,
  multiplyAbi,
  multiplyApproval,
  multiplyCapacity,
  MultiplyLiquidityError,
  multiplyKind,
  multiplyMarket,
  predictPositionAccount,
  priceAtTick,
  Q128,
  resolverChainConfig,
  simulateMultiplyExecution,
  validateMultiplyRentals,
  type EthereumClient,
  type MultiplyClose,
  type MultiplySide,
  type MultiplyState,
} from "@yld-cx/sdk/ethereum";
import {
  CLASSIC_ROUTING,
  maximumSwapInput,
  minimumSwapOutput,
  SwapTradeType,
  ROUTE_VERSION,
  swapNetwork,
  type SwapInput,
  type SwapQuoteResult,
} from "@yld-cx/sdk/uniswap";
import {
  multiSendAbi,
  packSafeCalls,
  predictAgentWallet,
  safeAbi,
  safeDeployment,
  type SafeCall,
} from "@yld-cx/sdk/safe";
import { prepareMultiplyWalletAction } from "@/components/multiply/prepare-multiply-wallet-action";
import { defaultMultiplyPath, parseMultiplyRoute } from "@/lib/multiply-route";
import { registry } from "@/lib/registry";
import { timestampText } from "@/lib/utils";

import { protocolAbi } from "../packages/sdk/src/ethereum/abi.ts";
import { multiplyDeployments } from "../packages/sdk/src/ethereum/multiply.generated.ts";
import safeRuntime from "./fixtures/safe-runtime.json";

const owner = "0x00000000000000000000000000000000000000a1" as const;
const cbBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
const market = multiplyMarket("base", cbBTC);
const account = predictPositionAccount(owner, market);

it("revalidates and submits the same prepared Multiply strategy", async () => {
  const executor = "0x00000000000000000000000000000000000000a2";
  const snapshot: MultiplyState = {
    account,
    owner,
    market,
    block: { number: 10n } as MultiplyState["block"],
    deployed: true,
    nonce: 1n,
    usdcBalance: 0n,
    tokenBalance: 0n,
    position: { amount: 5n, size: 10n, nonce: 1n },
    rentals: [],
    side: null,
    maturity: null,
    valid: false,
  };
  const order = {
    account,
    owner,
    nonce: snapshot.nonce,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 60),
    flashAmount: 0n,
    funding: 0n,
    rentalCount: 0,
    minimumReturn: 1n,
    kind: multiplyKind.close,
  };
  const calls = [multiplyApproval(market.token, executor, 0n)];
  const preparation: SafeCall[] = [];
  const authorization = authorizeMultiply(executor, snapshot, order, calls);
  const balance = (amount: bigint) =>
    encodeFunctionResult({
      abi: erc20Abi,
      functionName: "balanceOf",
      result: amount,
    });
  const simulateCalls = vi.fn(
    async (...[]: [{ blockNumber: bigint; calls: SafeCall[] }]) => ({
      block: { timestamp: 100n },
      results: [
        balance(4n),
        "0x",
        encodeFunctionResult({
          abi: multiplyAbi,
          functionName: "execute",
          result: 3n,
        }),
        balance(7n),
        encodeFunctionResult({
          abi: multiplyAbi,
          functionName: "positions",
          result: [0n, 0n, 0n],
        }),
        balance(0n),
        balance(1n),
      ].map((data) => ({ status: "success", gasUsed: 1n, data })),
    }),
  );
  const approvedHashes = vi.fn().mockResolvedValue(0n);
  const sdk = {
    publicClient: {
      simulateCalls,
      getCode: vi.fn().mockResolvedValue(undefined),
      readContract: approvedHashes,
    },
  } as unknown as EthereumClient;
  const client = new MultiplyClient(sdk, market, async () => {
    throw new Error("Resubmission must use the prepared route");
  });
  const result = await simulateMultiplyExecution(
    sdk,
    executor,
    snapshot,
    authorization,
    preparation,
  );
  expect(result.remainingToken).toBe(1n);
  const plan: MultiplyClose = {
    kind: "close",
    protectedReturn: true,
    address: executor,
    state: snapshot,
    order,
    calls,
    preparation,
    authorization,
    simulation: result,
    pnl: -2n,
  };
  const latest = vi.spyOn(client, "readMultiply").mockResolvedValue({
    ...snapshot,
    block: { ...snapshot.block, number: 11n },
  });
  const submission = await client.prepareSubmission(plan);
  await submission.revalidate();

  const signature = `0x${"1".repeat(130)}` as const;
  const signTypedData = vi.fn().mockResolvedValue(signature);
  const wallet = { signTypedData } as unknown as WalletClient;
  const batch = await submission.calls(wallet, true);
  expect(batch).toEqual(simulateCalls.mock.calls[0][0].calls.slice(1, -4));
  expect(batch).toEqual(simulateCalls.mock.calls[1][0].calls.slice(1, -4));
  expect(simulateCalls.mock.calls[1][0].blockNumber).toBe(11n);
  expect(signTypedData).not.toHaveBeenCalled();
  expect(approvedHashes).toHaveBeenCalledWith(
    expect.objectContaining({ args: [owner, authorization.safeTxHash] }),
  );
  expect(await submission.calls(wallet, false)).toEqual([
    authorization.execute(signature),
  ]);
  expect(signTypedData).toHaveBeenCalledWith({
    ...authorization.typedData,
    account: owner,
  });

  latest.mockResolvedValue({ ...snapshot, nonce: 2n });
  await expect(submission.revalidate()).rejects.toThrow(
    "Position Account changed",
  );
  await expect(
    client.prepareSubmission({ ...plan, protectedReturn: false }),
  ).rejects.toThrow("minimum return");
});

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
    originalAssetAmount: 100n,
    quotePrincipal: 120n,
    fullTermYieldAsset: 20n,
    remainingYieldAsset: 0n,
    tick: {
      asset: side === "pump" ? market.quoteToken : market.token,
      quote: side === "pump" ? market.token : market.quoteToken,
      durationDays: 7n,
      priceX128: 1n << 128n,
      availableSupply: 100n,
      availableX36: 100n * 10n ** 36n,
      pairId: 1n,
      direction: 0,
      priceTick: 0,
      linkedPrincipalX36: 0n,
      totalShares: 0n,
      workingSupply: 0n,
      exitWorkingX36: 0n * 10n ** 36n,
      regularPrincipalX36: 100n * 10n ** 36n,
      settleCursor: 0n,
    },
  };
}

describe("Multiply identity and reconstruction", () => {
  it("uses the first eligible market in Yield List order", () => {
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
      .mockReturnValueOnce([wrappedMarket, bitcoinMarket])
      .mockReturnValueOnce([]);
    const bitcoinFirst = defaultMultiplyPath("base");
    const wrappedFirst = defaultMultiplyPath("base");
    const empty = defaultMultiplyPath("base");
    lookup.mockRestore();
    expect(bitcoinFirst).toBe(`/multiply/base/${cbBTC}`);
    expect(wrappedFirst).toBe(`/multiply/base/${weth}`);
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

  it("uses the Safe nonce independently of rental IDs", () => {
    const stored = { amount: 10n, size: 100n, nonce: 2n };
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump"), rental(4n, "pump")],
        stored,
        account,
        market,
        2n,
      ),
    ).toBe("pump");
    expect(
      validateMultiplyRentals(
        [rental(4n, "dump"), rental(42n, "dump")],
        stored,
        account,
        market,
        2n,
      ),
    ).toBe("dump");
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump"), rental(100n, "pump")],
        stored,
        account,
        market,
        3n,
      ),
    ).toBeNull();
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump")],
        stored,
        account,
        market,
        3n,
      ),
    ).toBeNull();
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump", owner)],
        stored,
        account,
        market,
        2n,
      ),
    ).toBeNull();
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump"), rental(4n, "dump")],
        stored,
        account,
        market,
        2n,
      ),
    ).toBeNull();
    expect(validateMultiplyRentals([], stored, account, market, 2n)).toBeNull();
  });

  it("keeps a position when one rental settles externally at the same Safe nonce", () => {
    const stored = { amount: 10n, size: 100n, nonce: 2n };
    expect(
      validateMultiplyRentals(
        [rental(4n, "pump")],
        stored,
        account,
        market,
        2n,
      ),
    ).toBe("pump");
    const unrelated = {
      ...rental(4n, "pump"),
      openedAt: 11n,
      maturity: 604811n,
    };
    expect(
      validateMultiplyRentals(
        [rental(42n, "pump"), unrelated],
        stored,
        account,
        market,
        2n,
      ),
    ).toBeNull();
    expect(
      validateMultiplyRentals(
        [rental(4n, "pump")],
        emptyMultiplyPosition,
        account,
        market,
        2n,
      ),
    ).toBeNull();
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
  const wethMarket = multiplyMarket(
    "base",
    resolverChainConfig[8453].wrappedNative,
  );

  function discoveryFixture(selectedMarket: typeof market) {
    const block = {
      number: 10n,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    };
    const discover = vi.fn<EthereumClient["discover"]>(async () => ({
      reads: [],
      blockNumber: block.number,
      radius: 128,
      complete: true,
    }));
    const sdk = {
      discover,
      publicClient: {
        getBlock: vi.fn(async () => block),
        readContract: async () => 0n,
      },
    } as unknown as EthereumClient;
    const quoteSwap = vi.fn(async (input: SwapInput) => swapFixture(input));
    return {
      client: new MultiplyClient(sdk, selectedMarket, quoteSwap),
      discover,
      quoteSwap,
    };
  }

  it.each([
    [wethMarket, "pump", 1, 100, 1_000],
    [wethMarket, "dump", 0, 100, -1_100],
    [market, "pump", 0, 100, -1_000],
    [market, "dump", 1, 100, 1_100],
  ] as const)(
    "discovers the selected %j %s direction within one asymmetric window",
    async (selectedMarket, side, direction, stepTicks, firstTick) => {
      const { client, discover, quoteSwap } = discoveryFixture(selectedMarket);
      const baseTick = 10 * stepTicks;
      const snapshot = await client.discoverRentals(
        { baseTick, stepTicks },
        side,
      );
      const config = discover.mock.calls[0][1]!;
      expect(config).toMatchObject({
        direction,
        blockNumber: 10n,
      });
      const ticks = config.canonicalTicks!;
      expect(ticks).toHaveLength(MAX_DISCOVERY_LEVELS);
      const increment = direction === 0 ? stepTicks : -stepTicks;
      expect(ticks[0]).toBe(baseTick + firstTick);
      expect(
        ticks.every((tick, index) => tick === ticks[0] + index * increment),
      ).toBe(true);
      const usdSign = selectedMarket === wethMarket ? 1 : -1;
      const priceRatio =
        Number(priceAtTick(usdSign * ticks[0])) /
        Number(priceAtTick(usdSign * baseTick));
      expect(Math.abs(priceRatio - (side === "pump" ? 1.1 : 0.9))).toBeLessThan(
        0.01,
      );
      await expect(
        client.openPlay(
          { owner, amount: 1_000_000n, multiplier: 2, side },
          snapshot,
        ),
      ).rejects.toBeInstanceOf(MultiplyLiquidityError);
      expect(discover).toHaveBeenCalledTimes(1);
      expect(quoteSwap).not.toHaveBeenCalled();
    },
  );

  it("clamps the starting level and stops at protocol price bounds", async () => {
    const { client, discover } = discoveryFixture(wethMarket);
    const stepTicks = 100;
    const lastAligned = Math.floor(MAX_TICK / stepTicks) * stepTicks;
    const firstAligned = Math.ceil(MIN_TICK / stepTicks) * stepTicks;
    await client.discoverRentals({ baseTick: lastAligned, stepTicks }, "pump");
    expect(discover.mock.calls[0][1]?.canonicalTicks?.[0]).toBe(lastAligned);
    await client.discoverRentals({ baseTick: firstAligned, stepTicks }, "pump");
    const nearMinimum = discover.mock.calls[1][1]?.canonicalTicks;
    expect(nearMinimum).toHaveLength(11);
    expect(nearMinimum?.at(-1)).toBe(firstAligned);
    await client.discoverRentals({ baseTick: lastAligned, stepTicks }, "dump");
    const nearMaximum = discover.mock.calls[2][1]?.canonicalTicks;
    expect(nearMaximum).toHaveLength(12);
    expect(nearMaximum?.at(-1)).toBe(lastAligned);
  });

  it("limits the Pump estimate to rentals the swap proceeds can collateralize", () => {
    const ticks = [
      { priceTick: 202_200, availableSupply: 5_000_000n },
      { priceTick: 207_200, availableSupply: 30_743_213n },
    ].map(({ priceTick, availableSupply }) => ({
      id: BigInt(priceTick),
      priceTick,
      pairId: 1n,
      direction: 1 as const,
      durationDays: 7,
      state: {
        ...rental(1n, "pump").tick,
        quote: wethMarket.token,
        availableSupply,
        priceX128: priceAtTick(priceTick),
      },
    }));
    const snapshot = {
      block: { number: 10n, timestamp: 100n },
      flash: 100_000_000n,
      ticks,
    } as Awaited<ReturnType<MultiplyClient["discoverRentals"]>>;
    const funding = 1_000_000n;
    // At 1,478.79 USDC per WETH, convert to raw WETH per raw USDC.
    const swapPrice = (100_000_000_000_000n * Q128) / 147_879n;
    const estimate = (book: typeof snapshot) =>
      multiplyCapacity(wethMarket, book, "pump", funding, undefined, swapPrice);

    expect(multiplyCapacity(wethMarket, snapshot, "pump", funding)).toBe(36);
    expect(estimate(snapshot)).toBe(9);
    expect(estimate({ ...snapshot, ticks: [ticks[1]] })).toBe(3);
    expect(estimate({ ...snapshot, flash: 3_900_000n })).toBe(4);
  });

  it("limits the Dump estimate to rentals whose sale can repay the flash loan", () => {
    const ticks = [1n, 2n].map((id) => ({
      id,
      pairId: 1n,
      direction: 0 as const,
      priceTick: Number(id),
      durationDays: 7,
      state: {
        ...rental(id, "dump").tick,
        availableSupply: id === 1n ? 2_100_000n : 29_950_000n,
        priceX128: id * Q128,
      },
    }));
    const snapshot = {
      block: { number: 10n, timestamp: 100n },
      flash: 100_000_000n,
      ticks,
    } as Awaited<ReturnType<MultiplyClient["discoverRentals"]>>;
    const funding = 1_000_000n;
    expect(multiplyCapacity(market, snapshot, "dump", funding)).toBe(62);
    expect(
      multiplyCapacity(market, snapshot, "dump", funding, undefined, Q128),
    ).toBe(4);
    expect(
      multiplyCapacity(
        market,
        snapshot,
        "dump",
        funding,
        {
          usdcBalance: 0n,
          tokenBalance: funding,
        },
        Q128,
      ),
    ).toBe(6);
  });

  it("computes the selected capacity without swap quotes and uses seven-day liquidity across ticks", async () => {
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
      publicClient: {
        getCode: async () => undefined,
        readContract: async () => 0n,
      },
      quoteUse: async (_id: bigint, principal: bigint) => [
        principal,
        (principal + 999n) / 1_000n,
      ],
    } as unknown as EthereumClient;
    const mockSwap = vi.fn(async (input: SwapInput) => swapFixture(input));
    const client = new MultiplyClient(sdk, market, mockSwap);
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
    expect(multiplyCapacity(market, snapshot, "pump", input.amount)).toBe(29);
    expect(multiplyCapacity(market, snapshot, "dump", input.amount)).toBe(0);
    const tenTicks = Array.from({ length: 10 }, (_, index) =>
      pumpTick(BigInt(index), 7n, input.amount),
    );
    expect(
      multiplyCapacity(
        market,
        { ...snapshot, ticks: tenTicks },
        "pump",
        input.amount,
      ),
    ).toBe(9);
    expect(mockSwap).not.toHaveBeenCalled();
    const trackingSuffix = `756e6978${"ab".repeat(18)}`;
    mockSwap.mockImplementationOnce(async (input) => {
      const quote = swapFixture(input);
      quote.transaction.data = `${quote.transaction.data}${trackingSuffix}`;
      return quote;
    });
    const quote = await client.quoteOpeningRoute(
      { ...input, side: "pump", multiplier: 20 },
      snapshot,
    );
    expect(quote.route?.quote.transaction.data.endsWith(trackingSuffix)).toBe(
      true,
    );
    expect(quote.allocations.map(({ tick }) => tick.id).sort()).toEqual([
      1n,
      2n,
    ]);
    expect(quote.flashAmount).toBe(19_000_000n);
    expect(quote.size).toBe(20_000_000n);

    mockSwap.mockImplementationOnce(async (input) => ({
      ...swapFixture(input),
      minimumAmountOut: "1",
    }));
    await expect(
      client.quoteOpeningRoute(
        { ...input, side: "pump", multiplier: 20 },
        snapshot,
      ),
    ).rejects.toThrow("Swap quote amounts or slippage changed");

    const fundedSdk = {
      ...sdk,
      publicClient: {
        getCode: async () => undefined,
        readContract: async ({ address }: { address: string }) =>
          address.toLowerCase() === market.token.toLowerCase()
            ? 500_000n
            : 600_000n,
      },
    } as unknown as EthereumClient;
    const fundedQuote = vi.fn(async (input: SwapInput) => swapFixture(input));
    const funded = new MultiplyClient(fundedSdk, market, fundedQuote);
    const reusable = await funded.quoteOpeningRoute(
      { ...input, side: "pump", multiplier: 2 },
      snapshot,
    );
    expect(reusable).toMatchObject({
      amount: input.amount,
      tokenBalance: 500_000n,
      usdcBalance: 600_000n,
      size: 3_700_000n,
      flashAmount: 1_600_000n,
    });
    expect(
      fundedQuote.mock.calls.map(([quote]) => [quote.tokenIn, quote.amount]),
    ).toEqual([[market.quoteToken, "3200000"]]);
    const reusableOnly = await funded.quoteOpeningRoute(
      { ...input, amount: 0n, side: "pump", multiplier: 2 },
      snapshot,
    );
    expect(reusableOnly).toMatchObject({
      amount: 0n,
      size: 1_700_000n,
    });
    const assetOnlySdk = {
      ...fundedSdk,
      publicClient: {
        ...fundedSdk.publicClient,
        readContract: async ({ address }: { address: string }) =>
          address.toLowerCase() === market.token.toLowerCase() ? 500_000n : 0n,
      },
    } as unknown as EthereumClient;
    const assetOnly = new MultiplyClient(assetOnlySdk, market, mockSwap);
    const assetOnlyOpening = await assetOnly.quoteOpeningRoute(
      { ...input, amount: 0n, side: "pump", multiplier: 2 },
      snapshot,
    );
    expect(assetOnlyOpening).toMatchObject({
      amount: 0n,
      size: 1_000_000n,
      flashAmount: 500_000n,
    });
  });

  it("fills Dump across rental prices and quotes the combined TOKEN sale", async () => {
    const ticks = [1n, 2n].map((id) => ({
      id,
      pairId: 1n,
      direction: 0 as const,
      priceTick: Number(id),
      durationDays: 7,
      state: {
        ...rental(id, "dump").tick,
        priceX128: id << 128n,
        availableSupply: id === 1n ? 600_000n : 1_000_000n,
      },
    }));
    const sdk = {
      publicClient: {
        getCode: async () => undefined,
        readContract: async () => 0n,
      },
      quoteUse: async (id: bigint, principal: bigint) => [id * principal, 1n],
    } as unknown as EthereumClient;
    const quoteSwap = vi.fn(async (input: SwapInput) => swapFixture(input));
    const client = new MultiplyClient(sdk, market, quoteSwap);
    const block = {
      number: 10n,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    };
    const plan = await client.quoteOpeningRoute(
      { owner, market, side: "dump", amount: 1_000_000n, multiplier: 2 },
      { block, ticks, flash: 10_000_000n } as unknown as Awaited<
        ReturnType<MultiplyClient["discoverRentals"]>
      >,
    );
    expect(
      plan.allocations.map(({ principal, lockedQuote }) => [
        principal,
        lockedQuote,
      ]),
    ).toEqual([
      [600_000n, 600_000n],
      [700_000n, 1_400_000n],
    ]);
    expect(plan.route?.input).toMatchObject({
      tokenIn: market.token,
      amount: "1300000",
    });
    expect(plan).toMatchObject({
      amount: 1_000_000n,
      size: 1_300_000n,
      flashAmount: 1_000_000n,
    });
    expect(
      quoteSwap.mock.calls.every(
        ([quote]) =>
          quote.tokenIn === market.token ||
          quote.tradeType === SwapTradeType.ExactOutput,
      ),
    ).toBe(true);
  });
});

function swapFixture(input: SwapInput): SwapQuoteResult {
  const amount = BigInt(input.amount);
  const exact = input.tradeType === SwapTradeType.ExactOutput;
  const minimum = exact ? amount : minimumSwapOutput(amount, input.slippage);
  const maximum = maximumSwapInput(amount, input.slippage);
  const leg = encodeAbiParameters(
    parseAbiParameters("address,uint256,uint256,address[],bool,uint256[]"),
    [
      input.recipient ?? input.swapper,
      amount,
      exact ? maximum : minimum,
      [input.tokenIn, input.tokenOut],
      true,
      [],
    ],
  );
  return {
    ...input,
    amountIn: input.amount,
    estimatedAmountOut: input.amount,
    minimumAmountOut: String(minimum),
    ...(exact ? { maximumAmountIn: String(maximum) } : {}),
    routeVersion: ROUTE_VERSION,
    quotedAt: Date.now(),
    expiresAt: input.deadline! * 1000,
    routeId: "test",
    routing: CLASSIC_ROUTING,
    transaction: {
      chainId: input.chainId,
      to: swapNetwork(input.chainId)!.router,
      value: "0",
      data: encodeFunctionData({
        abi: parseAbi(["function execute(bytes, bytes[], uint256) payable"]),
        functionName: "execute",
        args: [exact ? "0x09" : "0x08", [leg], BigInt(input.deadline!)],
      }),
    },
  };
}

it("simulates the same funded strategy for a connected or virtual owner and replays Close", async () => {
  const executor = "0x1111111111111111111111111111111111111111";
  const core = "0x2222222222222222222222222222222222222222";
  const code = "0x60006000";
  const block = {
    number: 10n,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
  };
  const rent = {
    ...rental(42n, "dump"),
    openedAt: block.timestamp,
    maturity: block.timestamp + 604_800n,
    assetAmount: 2_800_000n,
    originalAssetAmount: 2_800_000n,
    quotePrincipal: 2_800_000n,
    fullTermYieldAsset: 200n,
  };
  const tick = {
    id: rent.tickId,
    pairId: 1n,
    direction: 0 as const,
    priceTick: 0,
    durationDays: 7,
    state: { ...rent.tick, availableSupply: 10_000_000n },
  };
  let cash = 400_000n;
  const held = 100_000n;
  const funding = 1_000_000n;
  const flash = 10_000_000n;
  const flashBalance = vi.fn(() => flash);
  const remaining = 20_000n;
  const holder = multiplyDeployments.chains[8453].morpho;
  const balanceSlot = keccak256(
    encodeAbiParameters(parseAbiParameters("address,uint256"), [holder, 0n]),
  );
  const balance = (result: bigint) =>
    encodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", result });
  let pump = false;
  const simulate = vi.fn(async ({ calls }: { calls: SafeCall[] }) => {
    const executions = calls.flatMap(({ to, data }, i) => {
      if (to !== executor || !data) return [];
      const decoded = decodeFunctionData({ abi: multiplyAbi, data });
      return decoded.functionName === "execute"
        ? [{ i, order: decoded.args[0], transactions: decoded.args[1] }]
        : [];
    });
    const { i, order, transactions } = executions.at(-1)!;
    const open = order.kind === multiplyKind.open;
    const reads: Hex[] = [
      encodeFunctionResult({
        abi: multiplyAbi,
        functionName: "execute",
        result: open ? 0n : 900_000n,
      }),
      balance(open ? 0n : 900_000n),
      encodeFunctionResult({
        abi: multiplyAbi,
        functionName: "positions",
        result: positionWritten(transactions),
      }),
      balance(open && !pump ? 1_480_000n : 0n),
      balance(open ? (pump ? order.flashAmount - 10_000n : remaining) : 3n),
    ];
    if (open)
      reads.push(
        encodeFunctionResult({
          abi: protocolAbi,
          functionName: "getUsePositions",
          result: [rent.id],
        }),
        encodeFunctionResult({
          abi: protocolAbi,
          functionName: "getPosition",
          result: pump
            ? {
                ...rent,
                assetAmount: order.flashAmount,
                originalAssetAmount: order.flashAmount,
                quotePrincipal: order.flashAmount,
              }
            : rent,
        }),
      );
    const before = open ? 0 : i - 2;
    return {
      block,
      results: calls.map((_, index) => ({
        status: "success",
        gasUsed: 1n,
        data:
          index < i
            ? index === before
              ? balance(open ? order.funding : 0n)
              : "0x"
            : reads[index - i],
      })),
    };
  });
  const runtime = safeRuntime.contracts as Record<string, Hex>;
  let safeNonce = 0n;
  let fundingAllowance = 0n;
  const unavailableHead = block.number + 1n;
  const getBlockNumber = vi.fn(async () => unavailableHead);
  const getCode = vi.fn(
    async ({
      address,
      blockNumber,
    }: {
      address: Address;
      blockNumber?: bigint;
    }) => {
      if (blockNumber === unavailableHead)
        throw new ResourceNotFoundRpcError(new Error("block not found"));
      if (safeNonce > 0n && address === account) return safeRuntime.proxy;
      return address === executor ? code : runtime[address.toLowerCase()];
    },
  );
  const discover = vi.fn<EthereumClient["discover"]>(async (_pair, config) => ({
    reads: [{ status: "exists", tick, identity: tick }],
    blockNumber: block.number,
    radius: config?.radius ?? 128,
    complete: true,
  }));
  const sdk = {
    chainId: 8453,
    address: core,
    discover,
    verifyDeployment: vi.fn(),
    quoteUse: async (_id: bigint, principal: bigint) => [
      principal,
      rent.fullTermYieldAsset,
    ],
    publicClient: {
      getChainId: async () => 8453,
      getBlockNumber,
      getBlock: async () => block,
      getCode,
      multicall: async () => [
        [owner],
        1n,
        [[], "0x0000000000000000000000000000000000000001"],
        zeroHash,
        zeroHash,
        padHex(safeDeployment.singleton, { size: 32 }),
        safeNonce,
      ],
      getStorageAt: async ({ slot }: { slot: Hex }) =>
        slot === balanceSlot ? toHex(flash, { size: 32 }) : undefined,
      readContract: async ({
        address,
        functionName,
        args,
      }: {
        address: Address;
        functionName: string;
        args: unknown[];
      }) => {
        switch (functionName) {
          case "USDC":
            return market.quoteToken;
          case "positions":
            return [0n, 0n, 0n];
          case "getUsePositions":
            return [];
          case "nextPositionId":
            return rent.id;
          case "allowance":
            expect(address).toBe(market.quoteToken);
            expect(args).toEqual([owner, executor]);
            return fundingAllowance;
          case "balanceOf":
            if (args[0] === holder) return flashBalance();
            if (args[0] === owner) return funding;
            return address === market.token ? held : cash;
          default:
            throw new Error(functionName);
        }
      },
      simulateCalls: simulate,
    },
  } as unknown as EthereumClient;
  const quoteSwap = vi.fn(async (request: SwapInput) => swapFixture(request));
  const client = new MultiplyClient(sdk, market, quoteSwap);
  const deployment = multiplyDeployments.chains[8453];
  const original = { ...deployment };
  const manifest = { ...multiplyDeployments };
  Object.assign(multiplyDeployments, { address: executor });
  Object.assign(deployment, {
    deploymentBlock: 1,
    runtimeCodeHash: keccak256(code),
  });
  try {
    const opening = await client.quoteOpeningRoute(
      { owner, market, amount: funding, multiplier: 2, side: "dump" },
      { block, ticks: [tick], flash } as unknown as Awaited<
        ReturnType<MultiplyClient["discoverRentals"]>
      >,
    );
    expect(opening).toMatchObject({
      amount: funding,
      tokenBalance: held,
      usdcBalance: cash,
    });
    const prepared = await client.quoteMultiply(opening);
    expect(getBlockNumber).not.toHaveBeenCalled();
    const safeCodeReads = getCode.mock.calls.filter(
      ([{ address }]) => address.toLowerCase() in runtime,
    );
    expect(safeCodeReads.map(([{ blockNumber }]) => blockNumber)).toEqual([
      block.number,
      block.number,
      block.number,
      block.number,
    ]);
    expect(prepared.order).toMatchObject({
      funding,
      rentalCount: 1,
    });
    expect(prepared.simulation.position).toEqual({
      amount: cash + funding + held,
      size: 2_780_000n,
      nonce: prepared.order.nonce + 1n,
    });
    const shifted = rent.id + 4n;
    const receipt = {
      status: "success",
      logs: [
        {
          address: prepared.state.account,
          topics: encodeEventTopics({
            abi: safeAbi,
            eventName: "ExecutionSuccess",
            args: { txHash: prepared.authorization.safeTxHash },
          }),
          data: encodeAbiParameters(parseAbiParameters("uint256"), [0n]),
        },
        {
          address: core,
          topics: encodeEventTopics({
            abi: protocolAbi,
            eventName: "UseOpened",
            args: { positionId: shifted, tickId: rent.tickId, user: account },
          }),
          data: encodeAbiParameters(
            parseAbiParameters(
              "uint64,uint256,uint256,uint256,uint256,uint256,address",
            ),
            [
              0n,
              rent.assetAmount,
              rent.quotePrincipal,
              rent.fullTermYieldAsset,
              rent.openedAt,
              rent.maturity,
              zeroAddress,
            ],
          ),
        },
      ],
    } as TransactionReceipt;
    expect(client.confirmOpen(prepared, receipt)).toEqual(
      prepared.simulation.position,
    );

    expect(prepared.preparation.at(-1)).toEqual(
      multiplyApproval(market.quoteToken, executor, funding),
    );
    const [strategyBatch] = decodeFunctionData({
      abi: multiSendAbi,
      data: prepared.authorization.typedData.message.data,
    }).args;
    const balanceAssertion = confirmMultiplyBalance(
      executor,
      market.quoteToken,
      cash + funding + prepared.order.flashAmount,
    );
    expect(strategyBatch.startsWith(packSafeCalls([balanceAssertion]))).toBe(
      true,
    );

    const submission = await client.prepareSubmission(prepared);
    const signature = `0x${"1".repeat(130)}` as const;
    const wallet = {
      signTypedData: vi.fn().mockResolvedValue(signature),
    } as unknown as WalletClient;
    expect(await submission.calls(wallet, false)).toEqual([
      ...prepared.preparation,
      prepared.authorization.execute(signature),
    ]);
    expect(await submission.calls(wallet, true)).toEqual([
      ...prepared.preparation,
      prepared.authorization.approval,
      prepared.authorization.approvedExecution,
    ]);
    expect(simulate.mock.calls.at(-1)?.[0]).toMatchObject({
      account: owner,
      calls: expect.arrayContaining([
        multiplyApproval(market.quoteToken, executor, funding),
      ]),
    });
    const preview = await client.previewMultiply(opening);
    expect(preview).toMatchObject({
      position: prepared.simulation.position,
      closeReturn: 900_000n,
      remainingToken: 3n,
      pnl: 900_000n - (cash + funding + held),
    });
    expect(simulate.mock.calls.at(-1)?.[0]).toMatchObject({
      account: owner,
      stateOverrides: expect.arrayContaining([
        expect.objectContaining({ address: market.quoteToken }),
      ]),
    });
    const replay = simulate.mock.calls.at(-1)![0].calls;
    const transactions = replay.filter(
      ({ to, data }) =>
        to === executor &&
        data &&
        decodeFunctionData({ abi: multiplyAbi, data }).functionName ===
          "execute",
    );
    expect(transactions).toHaveLength(2);
    expect(
      quoteSwap.mock.calls.map(([quote]) => [
        quote.tokenIn,
        quote.amount,
        quote.tradeType,
      ]),
    ).toEqual([
      [market.token, "2900000", undefined],
      [market.quoteToken, "2800001", SwapTradeType.ExactOutput],
      [market.quoteToken, "2780001", SwapTradeType.ExactOutput],
    ]);
    expect(await client.readClosingBalances(owner, block.number)).toEqual({
      tokenBalance: held,
      usdcBalance: cash,
    });
    expect(quoteSwap).toHaveBeenCalledTimes(3);

    const side: MultiplySide = "dump";
    const price = vi.fn(async (request: SwapInput) => ({
      tokenIn: request.tokenIn,
      tokenOut: request.tokenOut,
      amountIn: request.amount,
      maximumAmountIn: request.amount,
      estimatedAmountOut: request.amount,
      minimumAmountOut: request.amount,
      quotedAt: Date.now(),
    }));
    quoteSwap.mockClear();
    flashBalance.mockClear();
    const player = new MultiplyClient(sdk, market, quoteSwap, price);
    const grid = { baseTick: 0, stepTicks: 100 };
    const initial = await player.discoverRentals(grid, side);
    expect(multiplyCapacity(market, initial, side, funding)).toBe(10);
    const play = await player.openPlay(
      { owner, amount: funding, multiplier: 2, side },
      initial,
    );
    expect(discover).toHaveBeenCalledTimes(1);
    expect(flashBalance).toHaveBeenCalledTimes(1);
    expect(discover.mock.calls[0][1]?.direction).toBe(1);
    expect(quoteSwap).toHaveBeenCalledTimes(1);
    expect(price).toHaveBeenCalledTimes(1);
    expect(play.position).toEqual(prepared.simulation.position);
    const simulatedCalls = simulate.mock.calls.length;
    const mark = await player.markPlay(play);
    expect(mark).toMatchObject({
      returned: 1_499_999n,
      pnl: -1n,
      settled: false,
    });
    expect(price).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tokenOut: market.token,
        amount: "2780001",
        tradeType: SwapTradeType.ExactOutput,
      }),
      undefined,
    );
    price.mockImplementationOnce(async (request) => ({
      tokenIn: request.tokenIn,
      tokenOut: request.tokenOut,
      amountIn: "3000000",
      maximumAmountIn: "3000000",
      estimatedAmountOut: request.amount,
      minimumAmountOut: request.amount,
      quotedAt: Date.now(),
    }));
    await expect(player.markPlay(play)).resolves.toMatchObject({
      pnl: -220_000n,
    });
    expect(simulate).toHaveBeenCalledTimes(simulatedCalls);
    expect(quoteSwap).toHaveBeenCalledTimes(1);

    const liveState: MultiplyState = {
      ...prepared.state,
      deployed: true,
      valid: true,
      nonce: prepared.order.nonce + 1n,
      position: prepared.simulation.position,
      rentals: [rent],
      side: "dump",
      maturity: rent.maturity,
      usdcBalance: prepared.simulation.remainingUSD,
      tokenBalance: prepared.simulation.remainingToken,
    };
    const liveClose = await client.simulateClose(owner, liveState);
    await expect(
      client.simulateClose(owner, {
        ...liveState,
        nonce: liveState.nonce + 1n,
      }),
    ).rejects.toThrow("No Multiply position");
    expect(liveClose).toMatchObject({
      pnl: 900_000n - (cash + funding + held),
    });
    const reviewClose = await client.quoteClose(owner, { state: liveState });
    expect(reviewClose).toMatchObject({
      protectedReturn: true,
      order: { minimumReturn: 891_000n },
    });
    const readMultiply = vi
      .spyOn(client, "readMultiply")
      .mockResolvedValueOnce(liveState);
    await expect(
      client.prepareClose(owner, { recoveryOnly: true }),
    ).rejects.toThrow("No Multiply assets or metadata to recover");
    readMultiply.mockRestore();
    expect(getBlockNumber).not.toHaveBeenCalled();

    pump = true;
    quoteSwap.mockClear();
    const pumpSnapshot = {
      block,
      ticks: [
        {
          ...tick,
          state: {
            ...tick.state,
            asset: market.quoteToken,
            quote: market.token,
          },
        },
      ],
      flash,
    } as unknown as Awaited<ReturnType<MultiplyClient["discoverRentals"]>>;
    const pumpInput = {
      owner,
      market,
      amount: funding,
      multiplier: 2,
      side: "pump",
    } as const;
    fundingAllowance = funding + 1n;
    const pumpOpening = await client.quoteOpeningRoute(pumpInput, pumpSnapshot);
    const pumpPlan = await client.quoteMultiply(pumpOpening);
    expect(pumpPlan.order.funding).toBe(funding);
    expect(pumpPlan.preparation.slice(-2)).toEqual([
      multiplyApproval(market.quoteToken, executor, 0n),
      multiplyApproval(market.quoteToken, executor, funding),
    ]);
    expect(pumpPlan.simulation.position).toMatchObject({
      amount: cash + funding + (held * 2_800_000n) / 2_690_000n,
      size: (2_790_000n * 2_800_000n) / 2_690_000n,
    });
    const review = await prepareMultiplyWalletAction(
      client,
      pumpPlan,
      {
        quote: { symbol: "USDC", decimals: 6 },
        token: { symbol: "cbBTC", decimals: 8 },
      },
      vi.fn(),
    );
    expect(review.details).toEqual([
      { label: "Initial amount", value: "$1.5" },
      { label: "Position size", value: "~ $2.9" },
      { label: "Term", value: "7 days" },
      { label: "Term end", value: timestampText(rent.maturity) },
      { label: "Full-term Yield", value: "-0.0002 USDC" },
    ]);
    expect(review.explanation).toBe(
      "Your position will be fully swapped to repay the rent at term end.",
    );
    expect(
      quoteSwap.mock.calls.map(([quote]) => [quote.tokenIn, quote.amount]),
    ).toEqual([[market.quoteToken, "2800000"]]);
    const withoutFunding = await client.quoteOpeningRoute(
      { ...pumpInput, amount: 0n },
      pumpSnapshot,
    );
    const unfundedPlan = await client.quoteMultiply(withoutFunding);
    expect(unfundedPlan.order.funding).toBe(0n);
    expect(unfundedPlan.simulation.position.amount).toBe(
      cash + (held * 800_000n) / 690_000n,
    );
    expect(unfundedPlan.preparation).not.toContainEqual(
      expect.objectContaining({ to: market.quoteToken }),
    );
    await client.previewMultiply(withoutFunding, false);
    expect(simulate.mock.calls.at(-1)?.[0]).toMatchObject({
      stateOverrides: undefined,
    });
    cash = 0n;
    const tokenOnly = await client.quoteOpeningRoute(
      { ...pumpInput, amount: 0n },
      pumpSnapshot,
    );
    const tokenOnlyPlan = await client.quoteMultiply(tokenOnly);
    expect(tokenOnlyPlan.opening.amount).toBe(0n);
    expect(tokenOnlyPlan.order.funding).toBe(0n);
    expect(tokenOnlyPlan.simulation.position.amount).toBe(
      (held * 100_000n) / 90_000n,
    );

    // Close cleared the position metadata and left tokens in the deployed Safe.
    safeNonce = 2n;
    const nextPlay = await client.prepareOpen(
      { ...pumpInput, amount: 0n },
      { baseTick: 0, stepTicks: 1 },
      { snapshot: pumpSnapshot },
    );
    expect(nextPlay.order).toMatchObject({ nonce: safeNonce, funding: 0n });
    expect(nextPlay.state.tokenBalance).toBe(held);
    expect(nextPlay.preparation).toEqual([]);
    const nextPlaySubmission = await client.prepareSubmission(nextPlay);
    await expect(nextPlaySubmission.revalidate()).resolves.toBeUndefined();

    cash = 400_000n;
    fundingAllowance = funding;
    const fundedReopen = await client.prepareOpen(
      pumpInput,
      { baseTick: 0, stepTicks: 1 },
      { snapshot: pumpSnapshot },
    );
    expect(fundedReopen.order).toMatchObject({ nonce: safeNonce, funding });
    expect(fundedReopen.preparation).toEqual([]);
  } finally {
    Object.assign(deployment, original);
    Object.assign(multiplyDeployments, manifest);
  }
});

function positionWritten(batch: Hex): readonly [bigint, bigint, bigint] {
  for (let offset = 0; offset < (batch.length - 2) / 2;) {
    const dataStart = offset + 85;
    offset =
      dataStart + Number(BigInt(sliceHex(batch, offset + 53, dataStart)));
    const data = sliceHex(batch, dataStart, offset);
    try {
      const decoded = decodeFunctionData({ abi: multiplyAbi, data });
      if (decoded.functionName === "setPosition") return decoded.args;
    } catch {
      // Calls to other contracts have different selectors.
    }
  }
  throw new Error("Missing signed metadata update");
}

describe("Multiply direct recovery", () => {
  it.each([
    { usdc: 10n, token: 0n, metadata: false, swap: false },
    { usdc: 0n, token: 30n, metadata: false, swap: false },
    { usdc: 10n, token: 30n, metadata: false, swap: false, directToken: true },
    { usdc: 10n, token: 30n, metadata: true, swap: true },
    { usdc: 0n, token: 0n, metadata: true, swap: false },
  ])(
    "recovers USD $usdc and token $token with metadata $metadata and swap $swap",
    async ({ usdc, token, metadata, swap, directToken }) => {
      const executor = "0x1111111111111111111111111111111111111111";
      const code = "0x60006000";
      const state: MultiplyState = {
        account,
        owner,
        market,
        nonce: 2n,
        deployed: true,
        block: {
          number: 10n,
          timestamp: BigInt(Math.floor(Date.now() / 1000)),
        } as MultiplyState["block"],
        usdcBalance: usdc,
        tokenBalance: token,
        rentals: [],
        position: metadata
          ? { amount: 0n, size: 5n, nonce: 900n }
          : emptyMultiplyPosition,
        side: null,
        maturity: null,
        valid: false,
      };
      const encodeBalance = (result: bigint) =>
        encodeFunctionResult({
          abi: erc20Abi,
          functionName: "balanceOf",
          result,
        });
      const direct = swap ? 0n : token;
      const output = swap ? 33n : 0n;
      const simulateCalls = vi.fn(async (...[]: [{ calls: SafeCall[] }]) => ({
        results: [
          encodeBalance(100n),
          encodeBalance(100n),
          encodeFunctionResult({
            abi: safeAbi,
            functionName: "execTransaction",
            result: true,
          }),
          encodeBalance(100n + usdc + output),
          encodeBalance(100n + direct),
          encodeBalance(0n),
          encodeBalance(0n),
        ].map((data) => ({ status: "success", gasUsed: 1n, data })),
      }));
      const runtime = safeRuntime.contracts as Record<string, Hex>;
      const sdk = {
        chainId: 8453,
        verifyDeployment: vi.fn(),
        publicClient: {
          getChainId: async () => 8453,
          getCode: async ({ address }: { address: Address }) =>
            address === executor ? code : runtime[address.toLowerCase()],
          readContract: async () => market.quoteToken,
          simulateCalls,
        },
      } as unknown as EthereumClient;
      const quote = vi.fn(async (input: SwapInput) => {
        if (!swap) throw new Error("Swap unavailable");
        return swapFixture(input);
      });
      const client = new MultiplyClient(sdk, market, quote);
      const latest = vi.spyOn(client, "readMultiply").mockResolvedValue(state);
      const deployment = multiplyDeployments.chains[8453];
      const original = { ...deployment };
      const manifest = { ...multiplyDeployments };
      Object.assign(multiplyDeployments, { address: executor });
      Object.assign(
        deployment,
        metadata || directToken
          ? { deploymentBlock: 1, runtimeCodeHash: keccak256(code) }
          : { deploymentBlock: null },
      );
      try {
        const plan = await client.prepareClose(
          owner,
          directToken ? { directToken, recoveryOnly: true } : undefined,
        );
        if (plan.kind !== "recover")
          throw new Error("Expected direct recovery");
        expect(plan.directToken).toBe(direct);
        expect(plan.simulation).toMatchObject({
          returnAmount: usdc + output,
          returnedToken: direct,
        });
        expect(plan.minimumReturn).toBe(
          usdc + (swap ? minimumSwapOutput(token, 0.5) : 0n),
        );
        if (directToken) expect(quote).not.toHaveBeenCalled();
        else if (token)
          expect(quote).toHaveBeenCalledWith(
            expect.objectContaining({ swapper: account, recipient: owner }),
            undefined,
          );
        const [, , safeCall] = simulateCalls.mock.calls[0][0].calls;
        expect(safeCall.to).toBe(account);
        const decoded = decodeFunctionData({
          abi: safeAbi,
          data: safeCall.data,
        });
        expect(decoded.functionName).toBe("execTransaction");
        if (decoded.functionName === "execTransaction" && metadata) {
          const batch = decodeFunctionData({
            abi: parseAbi(["function multiSend(bytes)"]),
            data: decoded.args[2],
          });
          expect(positionWritten(batch.args[0])).toEqual([0n, 0n, 0n]);
        }
        const submission = await client.prepareSubmission(plan);
        await submission.revalidate();
        const signTypedData = vi.fn().mockResolvedValue(`0x${"1".repeat(130)}`);
        await submission.calls(
          { signTypedData } as unknown as WalletClient,
          false,
        );
        expect(signTypedData).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.objectContaining({ nonce: state.nonce }),
          }),
        );
        latest.mockResolvedValue({ ...state, rentals: [rental(42n, "dump")] });
        await expect(submission.revalidate()).rejects.toThrow(
          "outstanding rentals",
        );
      } finally {
        Object.assign(deployment, original);
        Object.assign(multiplyDeployments, manifest);
      }
    },
  );
});
