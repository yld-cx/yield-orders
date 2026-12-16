import { expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  parseAbiParameters,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import {
  MAX_PORTFOLIO_PAGE_SIZE,
  MAX_TRANSACTION_GAS,
  TICK_SPACING,
  UNIT,
} from "@yld-cx/sdk";
import {
  linkedCounterpart,
  predictRangeAccount,
  protocolAbi,
  rangeAbi,
  RANGE_OPEN_LIMIT,
  RangeAction,
  RangeClient,
  rangeMarket,
  RangeSide,
  tickIdFor,
  type EthereumClient,
} from "@yld-cx/sdk/ethereum";

vi.mock("../packages/sdk/src/ethereum/range.generated.ts", async (original) => {
  const { keccak256 } = await import("viem");
  const source =
    await original<
      typeof import("../packages/sdk/src/ethereum/range.generated.ts")
    >();
  return {
    ...source,
    rangeDeployments: {
      ...source.rangeDeployments,
      chains: {
        ...source.rangeDeployments.chains,
        8453: {
          ...source.rangeDeployments.chains[8453],
          deploymentBlock: 1,
          runtimeCodeHash: keccak256("0x60"),
        },
      },
    },
  };
});

vi.mock("../packages/sdk/src/ethereum/networks.ts", async (original) => {
  const { keccak256 } = await import("viem");
  const source =
    await original<typeof import("../packages/sdk/src/ethereum/networks.ts")>();
  return {
    ...source,
    deploymentFor: (...args: Parameters<typeof source.deploymentFor>) => ({
      ...source.deploymentFor(...args),
      lensRuntimeCodeHash: keccak256("0x61"),
    }),
  };
});

vi.mock("../packages/sdk/src/safe/position.ts", async (original) => ({
  ...(await original<typeof import("../packages/sdk/src/safe/position.ts")>()),
  verifyPositionSafeDeployment: async () => {},
  inspectPositionSafe: async () => ({ nonce: 0n, deployed: true }),
}));

const owner = "0x00000000000000000000000000000000000000a1";
const core = "0x00000000000000000000000000000000000000a2";
const lens = "0x00000000000000000000000000000000000000a3";
const market = rangeMarket(
  "base",
  "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf",
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
);
const key = { owner, market, positionIndex: 0n } as const;
const account = predictRangeAccount(key);
const wideZero = { hi: 0n, lo: 0n };
const block = { number: 123n, timestamp: 100n, gasLimit: 30_000_000n };

type Call = {
  functionName: string;
  args: readonly (bigint | Address)[];
  blockNumber?: bigint;
};
type Attempt = {
  kind: number;
  size: number;
  protected: boolean;
  gas?: bigint;
};

function fixture(
  active: number,
  {
    exiting = false,
    fail = () => undefined,
    blockGasLimit = block.gasLimit,
  }: {
    exiting?: boolean;
    fail?: (
      attempt: Attempt,
    ) => Error | "exhausted" | "safe gas failure" | undefined;
    blockGasLimit?: bigint;
  } = {},
) {
  const pools = Array.from({ length: active + Number(exiting) }, (_, index) => {
    const price = (index + 1) * 100;
    return {
      id: tickIdFor(market.pairId, 0, price),
      other: linkedCounterpart(market.pairId, 0, price),
      price,
      exiting: index === active,
    };
  });
  const ends = pools.flatMap(
    ({ id, other, price }) =>
      [
        [id, { priceTick: price, direction: 0 }],
        [other.id, { priceTick: other.priceTick, direction: 1 }],
      ] as const,
  );
  const ticks = new Map<bigint, { priceTick: number; direction: 0 | 1 }>(ends);
  const readContract = vi.fn(async ({ functionName, args }: Call) => {
    switch (functionName) {
      case "getEarnPositions": {
        const offset = Number(args[1]);
        return pools
          .slice(offset, offset + Number(args[2]))
          .map(({ id: tickId }) => ({ tickId, linked: true }));
      }
      case "YLD":
        return core;
      case "positions":
        return [0n, 0n, 0n, 0n, 0n];
      case "markets":
        return zeroHash;
      case "analyticsNonce":
      case "allowance":
        return 0n;
      case "balanceOf":
        return args[0] === owner ? 10_000n : 0n;
      case "clearance":
        return [0n, 0n, zeroHash, false];
      case "getUsePositions":
        return [];
      case "safeData":
        return "0x";
      default:
        throw new Error(`Unexpected read ${functionName}`);
    }
  });
  const multicall = vi.fn(
    async ({
      contracts,
    }: {
      contracts: Call[];
      blockNumber: bigint;
      allowFailure: boolean;
    }) =>
      contracts.map(({ functionName, args }) => {
        switch (functionName) {
          case "getTick": {
            return {
              ...ticks.get(BigInt(args[0])),
              pairId: market.pairId,
              availableX36: 0n,
              regularPrincipalX36: 0n,
              linkedPrincipalX36: UNIT,
            };
          }
          case "getEarnPosition": {
            const pool = pools.find(({ id }) => id === args[1])!;
            return {
              shares: pool.exiting ? 0n : 1n,
              timestamp: 0n,
              legs: [pool.id, pool.other.id].map((tickId) => ({
                tickId,
                principalX36: pool.exiting ? 0n : UNIT,
                exitPrincipalX36: pool.exiting ? UNIT : 0n,
                exitClaimsX36: {
                  asset: wideZero,
                  yield: wideZero,
                  quote: wideZero,
                },
                outstandingYield: wideZero,
                vestedCredit: 0n,
              })),
            };
          }
          case "previewCollect":
            return [1n, 0n, false];
          default:
            throw new Error(`Unexpected batch read ${functionName}`);
        }
      }),
  );
  const attempts: Attempt[] = [];
  const simulateCalls = vi.fn(
    async ({ calls }: { calls: { data: Hex; gas?: bigint }[] }) => {
      const call = calls.at(-1)!;
      const decoded = decodeFunctionData({ abi: rangeAbi, data: call.data });
      if (decoded.functionName !== "execute")
        throw new Error("Missing execution");
      const [order, steps] = decoded.args;
      const attempt: Attempt = {
        kind: order.kind,
        size: steps.length,
        protected: steps.some((step) => step.minAssetOut > 0n),
        gas: call.gas,
      };
      attempts.push(attempt);
      const error = fail(attempt);
      const approval = { status: "success", gasUsed: 1n, data: "0x" };
      if (error === "safe gas failure")
        return {
          results: [
            approval,
            {
              status: "failure",
              gasUsed: (call.gas! * 96n) / 100n,
              error: new Error("Safe reverted with reason GS013"),
            },
          ],
        };
      if (error)
        return {
          results: [
            approval,
            {
              status: "failure",
              gasUsed: error === "exhausted" ? call.gas : 1n,
              error: error === "exhausted" ? undefined : error,
            },
          ],
        };

      const logs = steps.map(({ priceTick }) => {
        const args = {
          owner: account,
          tickId: tickIdFor(market.pairId, 0, priceTick),
        };
        const closing = order.kind === RangeAction.Close;
        return {
          address: core,
          topics: encodeEventTopics({
            abi: protocolAbi,
            eventName: closing ? "Withdrawn" : "Collected",
            args,
          }),
          data: closing
            ? encodeAbiParameters(
                parseAbiParameters(
                  "bool, uint256, uint256, uint256, uint256, uint256, uint256, uint256, (uint256 hi, uint256 lo), (uint256 hi, uint256 lo)",
                ),
                [
                  true,
                  1n,
                  200n * UNIT,
                  100n * UNIT,
                  0n,
                  0n,
                  201n,
                  100n,
                  wideZero,
                  wideZero,
                ],
              )
            : encodeAbiParameters(
                parseAbiParameters("bool, uint256, uint256"),
                [true, 1n, 0n],
              ),
        };
      });
      return {
        results: [
          approval,
          {
            status: "success",
            gasUsed: 50n,
            logs,
            data: encodeFunctionResult({
              abi: rangeAbi,
              functionName: "execute",
              result: [1n, 0n],
            }),
          },
        ],
      };
    },
  );
  const sdk = {
    address: core,
    lens,
    chainId: 8453,
    verifyDeployment: async () => {},
    publicClient: {
      getBlock: async () => ({ ...block, gasLimit: blockGasLimit }),
      getCode: async ({ address }: { address: Address }) =>
        address === lens ? "0x61" : address === owner ? "0x" : "0x60",
      readContract,
      multicall,
      simulateCalls,
    },
  } as unknown as EthereumClient;
  return {
    client: new RangeClient(sdk, key),
    attempts,
    readContract,
    multicall,
    pools,
  };
}

it("discovers all provider pages through pinned-block multicalls, including rented and exiting pools", async () => {
  const { client, multicall, readContract, pools } = fixture(
    MAX_PORTFOLIO_PAGE_SIZE,
    { exiting: true },
  );
  const state = await client.read(block.number);
  expect(state.ordered.map(({ id }) => id)).toEqual(pools.map(({ id }) => id));
  expect(state.active).toHaveLength(MAX_PORTFOLIO_PAGE_SIZE);
  expect(state.rentedX36.asset).toBe(BigInt(MAX_PORTFOLIO_PAGE_SIZE) * UNIT);
  expect(state.pendingX36).toEqual({ asset: UNIT, quote: UNIT });
  const reads = readContract.mock.calls.map(([call]) => call);
  expect(
    reads
      .filter(({ functionName }) => functionName === "getEarnPositions")
      .map(({ args }) => args[1]),
  ).toEqual([0n, BigInt(MAX_PORTFOLIO_PAGE_SIZE)]);
  expect(reads.every((call) => call.blockNumber === block.number)).toBe(true);
  expect(multicall.mock.calls.length).toBeLessThan(pools.length);
  for (const [batch] of multicall.mock.calls)
    expect(batch).toMatchObject({
      blockNumber: block.number,
      allowFailure: false,
    });
});

it("reduces Collect to a single pool on nested RPC gas errors", async () => {
  const { client, attempts } = fixture(8, {
    fail: ({ size }) =>
      size > 1
        ? new Error("simulation failed", { cause: new Error("out of gas") })
        : undefined,
  });
  const plan = await client.prepareCollectRange();
  expect(attempts.map(({ size }) => size)).toEqual([8, 4, 2, 1]);
  expect(attempts.every(({ gas }) => gas === MAX_TRANSACTION_GAS)).toBe(true);
  expect(plan.steps).toHaveLength(1);
});

it("keeps Range Open atomic when Safe runs out of gas below the network limit", async () => {
  const blockGasLimit = 12_000_000n;
  const { client, attempts } = fixture(0, {
    blockGasLimit,
    fail: () => "safe gas failure",
  });
  const picks = Array.from({ length: RANGE_OPEN_LIMIT + 1 }, (_, index) => ({
    side: index % 2 === 0 ? RangeSide.Buy : RangeSide.Sell,
    priceTick: index * TICK_SPACING,
  }));
  const amounts = { asset: 1_000n, quote: 1_000n };
  await expect(
    client.prepareOpenRange(picks.slice(0, RANGE_OPEN_LIMIT), amounts),
  ).rejects.toThrow("Select fewer ticks");
  await expect(client.prepareOpenRange(picks, amounts)).rejects.toThrow(
    "Open up to 32 ticks",
  );
  expect(attempts).toMatchObject([
    { kind: RangeAction.Open, size: 32, gas: blockGasLimit },
  ]);
});

it("recomputes Close minimums after a gas failure during protected simulation", async () => {
  const { client, attempts } = fixture(8, {
    fail: ({ protected: minimums, size }) =>
      size > 2 || (minimums && size > 1) ? "exhausted" : undefined,
  });
  const plan = await client.prepareCloseRange();
  expect(
    attempts.map(({ size, protected: minimums }) => [size, minimums]),
  ).toEqual([
    [8, false],
    [4, false],
    [2, false],
    [2, true],
    [1, false],
    [1, true],
  ]);
  expect(plan.steps).toMatchObject([{ minAssetOut: 199n, minQuoteOut: 100n }]);
  expect(plan.remainingPools).toBe(7);
  expect(plan.immediate).toEqual({ asset: 100n, quote: 200n });
});

it.each(["prepareCollectRange", "prepareCloseRange"] as const)(
  "%s propagates non-gas failures without selecting fewer pools",
  async (method) => {
    const failure = new Error("Safe reverted with reason GS013");
    const { client, attempts } = fixture(8, { fail: () => failure });
    await expect(client[method]()).rejects.toBe(failure);
    expect(attempts.map(({ size }) => size)).toEqual([8]);
  },
);
