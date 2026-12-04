import { describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import {
  accruedMultiplyYield,
  authorizeMultiply,
  MultiplyClient,
  multiplyAbi,
  multiplyApproval,
  multiplyKind,
  multiplyMarket,
  predictPositionAccount,
  resolverChainConfig,
  simulateMultiplyExecution,
  validateMultiplyRentals,
  type EthereumClient,
  type MultiplyClose,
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
import { predictAgentWallet, type SafeCall } from "@yld-cx/sdk/safe";
import { defaultMultiplyPath, parseMultiplyRoute } from "@/lib/multiply-route";
import { registry } from "@/lib/registry";

import { protocolAbi } from "../packages/sdk/src/ethereum/abi.ts";
import {
  morphoDeployments,
  multiplyDeployments,
} from "../packages/sdk/src/ethereum/multiply.generated.ts";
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
    position: { amount: 5n, size: 10n, index: 1n },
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
    amount: 0n,
    size: 0n,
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
      publicClient: {
        getCode: async () => undefined,
        readContract: async () => 0n,
      },
      quoteUse: async (_id: bigint, principal: bigint) => [
        principal,
        (principal + 999n) / 1_000n,
      ],
    } as unknown as EthereumClient;
    const mockSwap = async (input: SwapInput): Promise<SwapQuoteResult> => {
      const amount = BigInt(input.amount);
      if (amount === 5_000_000n || amount > 25_000_000n)
        throw new Error("No AMM route");
      return swapFixture(input);
    };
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
    const funded = new MultiplyClient(fundedSdk, market, mockSwap);
    const reusable = await funded.quoteOpeningRoute(
      { ...input, side: "pump", multiplier: 2 },
      snapshot,
    );
    expect(reusable).toMatchObject({
      amount: 1_100_000n,
      funding: 0n,
      tokenBalance: 500_000n,
      usdcBalance: 600_000n,
      size: 2_200_000n,
      flashAmount: 1_100_000n,
    });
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
      input.swapper,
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
    assetAmount: 2_000_000n,
    quotePrincipal: 2_000_000n,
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
  const cash = 400_000n;
  const held = 100_000n;
  const funding = 500_000n;
  const flash = 10_000_000n;
  const remaining = 20_000n;
  const holder = morphoDeployments[8453];
  const balanceSlot = keccak256(
    encodeAbiParameters(parseAbiParameters("address,uint256"), [holder, 0n]),
  );
  const balance = (result: bigint) =>
    encodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", result });
  const simulate = vi.fn(async ({ calls }: { calls: SafeCall[] }) => {
    const executions = calls.flatMap(({ to, data }, i) => {
      if (to !== executor || !data) return [];
      const decoded = decodeFunctionData({ abi: multiplyAbi, data });
      return decoded.functionName === "execute"
        ? [{ i, order: decoded.args[0] }]
        : [];
    });
    const { i, order } = executions.at(-1)!;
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
        result: open ? [order.amount, order.size, rent.id] : [0n, 0n, 0n],
      }),
      balance(open ? 800_000n : 0n),
      balance(open ? remaining : 3n),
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
          result: rent,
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
              ? balance(open ? funding : 0n)
              : "0x"
            : reads[index - i],
      })),
    };
  });
  const runtime = safeRuntime.contracts as Record<string, Hex>;
  const sdk = {
    chainId: 8453,
    address: core,
    verifyDeployment: vi.fn(),
    quoteUse: async (_id: bigint, principal: bigint) => [
      principal,
      rent.fullTermYieldAsset,
    ],
    publicClient: {
      getChainId: async () => 8453,
      getBlockNumber: async () => block.number,

      getBlock: async () => block,
      getCode: async ({ address }: { address: Address }) =>
        address === executor ? code : runtime[address.toLowerCase()],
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
            return 0n;
          case "balanceOf":
            if (args[0] === holder) return flash;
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
  Object.assign(deployment, { multiply: executor, codeHash: keccak256(code) });
  try {
    const opening = await client.quoteOpeningRoute(
      { owner, market, amount: 1_000_000n, multiplier: 2, side: "dump" },
      { block, ticks: [tick], flash } as unknown as Awaited<
        ReturnType<MultiplyClient["discoverRentals"]>
      >,
    );
    expect(opening).toMatchObject({
      amount: 1_000_000n,
      funding,
      tokenBalance: held,
      usdcBalance: cash,
    });
    const prepared = await client.quoteMultiply(opening);
    expect(prepared.order).toMatchObject({
      funding,
      amount: 1_000_000n,
      size: 1_980_000n,
      rentalCount: 1,
    });
    const preview = await client.previewMultiply(opening);
    expect(preview).toMatchObject({
      position: prepared.simulation.position,
      closeReturn: 900_000n,
      remainingToken: 3n,
      closingEquity: 900_003n,
      pnl: -99_997n,
    });
    expect(simulate.mock.calls.at(-1)?.[0]).toMatchObject({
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
      quoteSwap.mock.calls.some(
        ([request]) => request.tradeType === SwapTradeType.ExactOutput,
      ),
    ).toBe(true);
    quoteSwap.mockImplementation(async (request) => {
      if (request.amount === "3") throw new Error("Cannot value balance");
      return swapFixture(request);
    });
    const incomplete = await client.previewMultiply(opening);
    expect(incomplete.closeReturn).toBe(900_000n);
    expect(incomplete.remainingToken).toBe(3n);
    expect(incomplete.pnl).toBeUndefined();
  } finally {
    Object.assign(deployment, original);
  }
});
