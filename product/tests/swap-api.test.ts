import { describe, it, expect, vi } from "vitest";
import {
  encodeFunctionData,
  encodeAbiParameters,
  parseAbiParameters,
  zeroAddress,
} from "viem";
import {
  CLASSIC_ROUTING,
  UniswapClient,
  parseSwapInput,
  PERMIT2,
  permit2Abi,
  SwapTradeType,
  swapNetwork,
  validateExactOutputSwap,
  validateAgentSwap,
  type SwapInput,
} from "@yld-cx/sdk/uniswap";

const A = "0x1111111111111111111111111111111111111111",
  B = "0x2222222222222222222222222222222222222222",
  USER = "0x3333333333333333333333333333333333333333",
  ROUTER = "0x4444444444444444444444444444444444444444";
const input: SwapInput = {
  chainId: 8453,
  tokenIn: A,
  tokenOut: B,
  amount: "100",
  swapper: USER,
  slippage: 0.5,
};
const tx = (to: `0x${string}`) => {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const args = encodeAbiParameters(
    parseAbiParameters("address,uint256,uint256,bytes,bool,uint256[]"),
    [USER, 100n, 199n, `0x${A.slice(2)}0001f4${B.slice(2)}`, true, []],
  );
  const data = `0x3593564c${encodeAbiParameters(parseAbiParameters("bytes,bytes[],uint256"), ["0x00", [args], deadline]).slice(2)}`;
  return { to, from: USER, chainId: 8453, value: "0", data };
};
function response() {
  return {
    routing: CLASSIC_ROUTING,
    permitData: null,
    quote: {
      chainId: 8453,
      swapper: USER,
      tradeType: SwapTradeType.ExactInput,
      slippage: 0.5,
      quoteId: "test-route",
      input: { token: A, amount: "100" },
      output: { token: B, amount: "200", recipient: USER },
      aggregatedOutputs: [
        {
          token: B,
          amount: "200",
          minAmount: "199",
          recipient: USER,
          bps: 10000,
        },
      ],
      route: [
        [
          {
            type: "v3-pool",
            tokenIn: { chainId: 8453, address: A },
            tokenOut: { chainId: 8453, address: B },
          },
        ],
      ],
    },
    swapTransaction: tx(ROUTER),
  };
}

describe("exact-output repayment", () => {
  it("uses the provider's input ceiling and requires a reversed V3 path to the Safe", async () => {
    const router = swapNetwork(8453)!.router;
    const deadline = Math.floor(Date.now() / 1000) + 60;
    const request = {
      ...input,
      amount: "200",
      tradeType: SwapTradeType.ExactOutput,
      deadline,
    } as const;
    const original = response();
    const quote = {
      ...original.quote,
      tradeType: SwapTradeType.ExactOutput,
      input: { token: A, amount: "100", maximumAmount: "101" },
      aggregatedOutputs: [
        { ...original.quote.aggregatedOutputs[0], minAmount: "200" },
      ],
    };
    const transaction = (
      command: `0x${string}`,
      payer: boolean,
      recipient: `0x${string}` = USER,
      reversed = true,
      refund?: readonly [`0x${string}`, `0x${string}`, bigint],
    ) => {
      const path = reversed
        ? (`0x${B.slice(2)}0001f4${A.slice(2)}` as const)
        : (`0x${A.slice(2)}0001f4${B.slice(2)}` as const);
      const leg = encodeAbiParameters(
        parseAbiParameters("address,uint256,uint256,bytes,bool,uint256[]"),
        [recipient, 200n, 101n, path, payer, []],
      );
      const inputs = refund
        ? [
            leg,
            encodeAbiParameters(
              parseAbiParameters("address,address,uint256"),
              refund,
            ),
          ]
        : [leg];
      return {
        ...tx(router),
        data: `0x3593564c${encodeAbiParameters(
          parseAbiParameters("bytes,bytes[],uint256"),
          [command, inputs, BigInt(deadline)],
        ).slice(2)}` as const,
      };
    };
    const { client, calls } = service(
      [{ ...original, quote }, { swap: transaction("0x01", true) }],
      { router },
    );
    const result = await client.quote(request);
    expect(calls[0].body).toMatchObject({
      type: SwapTradeType.ExactOutput,
      amount: "200",
      protocols: ["V2", "V3", "V4"],
    });
    expect(result).toMatchObject({
      amountIn: "100",
      maximumAmountIn: "101",
      minimumAmountOut: "200",
    });
    expect(validateExactOutputSwap(result, request)).toBe(101n);
    expect(
      validateExactOutputSwap(
        {
          ...result,
          transaction: transaction("0x0104", true, USER, true, [
            zeroAddress,
            USER,
            0n,
          ]),
        },
        request,
      ),
    ).toBe(101n);
    for (const unsafe of [
      transaction("0x81", true),
      transaction("0x01", false),
      transaction("0x01", true, A),
      transaction("0x01", true, USER, false),
      transaction("0x0104", true, USER, true, [A, USER, 0n]),
      transaction("0x0104", true, USER, true, [zeroAddress, A, 0n]),
      transaction("0x0104", true, USER, true, [zeroAddress, USER, 1n]),
    ]) {
      expect(() =>
        validateExactOutputSwap({ ...result, transaction: unsafe }, request),
      ).toThrow();
    }
    expect(() =>
      validateAgentSwap(result, { ...input, deadline }, 1n),
    ).toThrow();
  });
  it("accepts bounded V2 and V4 exact output and rejects unsafe V4 settlement", async () => {
    const router = swapNetwork(8453)!.router;
    const deadline = Math.floor(Date.now() / 1000) + 60;
    const request = {
      ...input,
      amount: "200",
      tradeType: SwapTradeType.ExactOutput,
      deadline,
    } as const;
    const original = response();
    const quote = {
      ...original.quote,
      tradeType: SwapTradeType.ExactOutput,
      input: { token: A, amount: "100", maximumAmount: "101" },
      aggregatedOutputs: [
        { ...original.quote.aggregatedOutputs[0], minAmount: "200" },
      ],
    };
    const envelope = (command: `0x${string}`, leg: `0x${string}`) => ({
      ...tx(router),
      data: `0x3593564c${encodeAbiParameters(
        parseAbiParameters("bytes,bytes[],uint256"),
        [command, [leg], BigInt(deadline)],
      ).slice(2)}` as const,
    });
    const v2 = envelope(
      "0x09",
      encodeAbiParameters(
        parseAbiParameters("address,uint256,uint256,address[],bool,uint256[]"),
        [USER, 200n, 101n, [A, B], true, [1n]],
      ),
    );
    const out = encodeAbiParameters(
      parseAbiParameters(
        "((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 amountOut,uint128 amountInMaximum,uint256 minHopPriceX36,bytes hookData) swap",
      ),
      [
        {
          poolKey: {
            currency0: A,
            currency1: B,
            fee: 500,
            tickSpacing: 10,
            hooks: "0x0000000000000000000000000000000000000000",
          },
          zeroForOne: true,
          amountOut: 200n,
          amountInMaximum: 101n,
          minHopPriceX36: 1n,
          hookData: "0x",
        },
      ],
    );
    const v4 = (
      payer: boolean,
      recipient: `0x${string}` = USER,
      action = "08",
    ) =>
      envelope(
        "0x10",
        encodeAbiParameters(parseAbiParameters("bytes,bytes[]"), [
          `0x${action}0b0e` as const,
          [
            out,
            encodeAbiParameters(parseAbiParameters("address,uint256,bool"), [
              A,
              0n,
              payer,
            ]),
            encodeAbiParameters(parseAbiParameters("address,address,uint256"), [
              B,
              recipient,
              0n,
            ]),
          ],
        ]),
      );
    const { client } = service([{ ...original, quote }, { swap: v2 }], {
      router,
    });
    const result = await client.quote(request);
    expect(validateExactOutputSwap(result, request)).toBe(101n);
    expect(
      validateExactOutputSwap({ ...result, transaction: v4(true) }, request),
    ).toBe(101n);
    const intermediate = "0x6666666666666666666666666666666666666666";
    const path = (currencies: `0x${string}`[], floors: bigint[]) =>
      envelope(
        "0x10",
        encodeAbiParameters(parseAbiParameters("bytes,bytes[]"), [
          "0x090c0f",
          [
            encodeAbiParameters(
              parseAbiParameters(
                "(address currencyOut,(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint256[] minHopPriceX36,uint128 amountOut,uint128 amountInMaximum) swap",
              ),
              [
                {
                  currencyOut: B,
                  path: currencies.map(
                    (intermediateCurrency) =>
                      ({
                        intermediateCurrency,
                        fee: 500,
                        tickSpacing: 10,
                        hooks: "0x0000000000000000000000000000000000000000",
                        hookData: "0x",
                      }) as const,
                  ),
                  minHopPriceX36: floors,
                  amountOut: 200n,
                  amountInMaximum: 101n,
                },
              ],
            ),
            encodeAbiParameters(parseAbiParameters("address,uint256"), [
              A,
              101n,
            ]),
            encodeAbiParameters(parseAbiParameters("address,uint256"), [
              B,
              200n,
            ]),
          ],
        ]),
      );
    expect(
      validateExactOutputSwap(
        {
          ...result,
          transaction: path([A, intermediate], [1n, 2n]),
        },
        request,
      ),
    ).toBe(101n);
    for (const transaction of [
      v4(false),
      v4(true, A),
      v4(true, USER, "06"),
      path([intermediate, A], [1n, 2n]),
      path([A, intermediate], [1n]),
      path([A, A], []),
    ]) {
      expect(() =>
        validateExactOutputSwap({ ...result, transaction }, request),
      ).toThrow();
    }
  });
});
function service(
  responses: unknown[],
  options: Partial<ConstructorParameters<typeof UniswapClient>[0]> = {},
) {
  const calls: {
    endpoint: string;
    headers: Headers;
    redirect?: RequestRedirect;
    body: Record<string, unknown>;
  }[] = [];
  const fetcher = vi.fn(
    async (url: string | URL | Request, options?: RequestInit) => {
      calls.push({
        endpoint: String(url).split("/").at(-1)!,
        headers: new Headers(options?.headers),
        redirect: options?.redirect,
        body: JSON.parse(options?.body as string),
      });
      const body = responses.shift();
      return body instanceof Response ? body : Response.json(body);
    },
  ) as typeof fetch;
  return {
    calls,
    client: new UniswapClient({
      apiKey: "server-secret",
      router: ROUTER,
      fetch: fetcher,
      ...options,
    }),
  };
}
describe("Uniswap SDK integration", () => {
  it("rejects redirects without forwarding the API key to another endpoint", async () => {
    const s = service([
      new Response(null, {
        status: 302,
        headers: { location: "https://elsewhere.test" },
      }),
    ]);
    await expect(s.client.price(input)).rejects.toThrow(
      "Swap provider unavailable",
    );
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].redirect).toBe("manual");
  });
  it("accepts split and mixed routes without requoting or decoding calldata", async () => {
    const split = response();
    split.quote.route.push([...split.quote.route[0]]);
    split.quote.route[1][0].type = "future-compatible-pool";
    const s = service([split]);
    const quote = await s.client.quote(input);
    expect(quote.transaction.data).toBe(split.swapTransaction.data);
    expect(s.calls.map((c) => c.endpoint)).toEqual(["quote"]);
    expect(s.calls[0].body.routingPreference).toBe("BEST_PRICE");
    expect(s.calls[0].body.protocols).toEqual(["V2", "V3", "V4"]);
    expect(s.calls[0].body).not.toHaveProperty("hooksOptions");
  });
  it("accepts native intermediates when ERC20 endpoints and zero transaction value are preserved", async () => {
    const native = response();
    native.quote.route[0][0].tokenOut.address =
      "0x0000000000000000000000000000000000000000";
    const s = service([native]);
    await s.client.quote(input);
    expect(s.calls).toHaveLength(1);
  });
  it("enforces an upstream request budget before each network request", async () => {
    const r = response();
    delete (r as Partial<typeof r>).swapTransaction;
    let requests = 0;
    const s = service([r], {
      beforeRequest: () => {
        if (++requests > 1) throw new Error("Budget exhausted");
      },
    });
    await expect(s.client.quote(input)).rejects.toThrow("Budget exhausted");
    expect(s.calls).toHaveLength(1);
  });
  it("fetches a non-executable AMM reference without building swap calldata", async () => {
    const r = response();
    delete (r as Partial<typeof r>).swapTransaction;
    const s = service([r]);
    const price = await s.client.price(input);
    expect(price.estimatedAmountOut).toBe("200");
    expect(price.minimumAmountOut).toBe("199");
    expect(price).not.toHaveProperty("transaction");
    expect(s.calls.map((c) => c.endpoint)).toEqual(["quote"]);
  });
  it.each([123, "123", 0, -1, "invalid", "999999999999999999999"])(
    "only exposes a valid quote block: %s",
    async (blockNumber) => {
      const r = { ...response(), quote: { ...response().quote, blockNumber } };
      const price = await service([r]).client.price(input);
      expect(price.blockNumber).toBe(
        blockNumber === 123 || blockNumber === "123" ? "123" : undefined,
      );
    },
  );
  it.each([-100, -1, 0, 1.99, 85.21, 100, undefined])(
    "preserves signed price-impact annotations without invalidating quotes: %s",
    async (priceImpact) => {
      const r = { ...response(), quote: { ...response().quote, priceImpact } };
      const price = await service([r]).client.price(input);
      expect(price.estimatedAmountOut).toBe("200");
      expect(price.priceImpact).toBe(priceImpact);
    },
  );
  it.each([-101, 101, "1", null])(
    "rejects malformed price-impact annotations: %s",
    async (priceImpact) => {
      const r = { ...response(), quote: { ...response().quote, priceImpact } };
      await expect(service([r]).client.price(input)).rejects.toThrow(
        "Invalid reference price impact",
      );
    },
  );
  it("requests exact onchain Permit2 authorization and pins router version", async () => {
    const r = response();
    delete (r as Partial<typeof r>).swapTransaction;
    const s = service([r, { swap: tx(ROUTER) }]);
    const q = await s.client.quote(input);
    expect(q.minimumAmountOut).toBe("199");
    expect(q.transaction.to.toLowerCase()).toBe(ROUTER.toLowerCase());
    expect(s.calls.map((c) => c.endpoint)).toEqual(["quote", "swap"]);
    for (const call of s.calls) {
      expect([...call.headers.keys()]).toEqual([
        "content-type",
        "x-api-key",
        "x-universal-router-version",
      ]);
      expect(call.headers.get("x-universal-router-version")).toBe("2.1.2");
      expect(call.body).not.toHaveProperty("signature");
      if (call.endpoint === "quote") {
        expect(call.body.generatePermitAsTransaction).toBe(true);
        expect(call.body.permitAmount).toBe("EXACT");
      } else {
        expect(call.body).not.toHaveProperty("generatePermitAsTransaction");
        expect(call.body).not.toHaveProperty("permitAmount");
      }
      expect(call.body).not.toHaveProperty("swapSource");
    }
  });
  it("builds custom-deadline calldata using only swap request fields", async () => {
    const deadline = Math.floor(Date.now() / 1000) + 180;
    const r = response();
    const s = service([r, { swap: tx(ROUTER) }]);
    await s.client.quote({ ...input, deadline });
    expect(s.calls.map((call) => call.endpoint)).toEqual(["quote", "swap"]);
    expect(s.calls[1].body).toEqual({
      quote: r.quote,
      deadline,
      safetyMode: "SAFE",
    });
  });
  it("returns a signature-free Permit2 route bound to the swapper", async () => {
    const s = service([response()]);
    const q = await s.client.quote(input);
    expect(q.transaction.to).toBe(ROUTER);
    expect(q.swapper).toBe(USER);
    expect(s.calls[0].body).toMatchObject({
      generatePermitAsTransaction: true,
      permitAmount: "EXACT",
      recipient: USER,
      routingPreference: "BEST_PRICE",
      protocols: ["V2", "V3", "V4"],
    });
    expect(s.calls[0].body).not.toHaveProperty("swapSource");
  });
  it("only requests the quote when executable calldata is included", async () => {
    const s = service([response()]);
    await s.client.quote(input);
    expect(s.calls.map((call) => call.endpoint)).toEqual(["quote"]);
  });
  it("returns the API-generated exact Permit2 transaction before the swap", async () => {
    const r = {
      ...response(),
      permitTransaction: {
        ...tx(PERMIT2),
        data: encodeFunctionData({
          abi: permit2Abi,
          functionName: "approve",
          args: [A, ROUTER, 100n, Math.floor(Date.now() / 1000) + 86400],
        }),
      },
    };
    const q = await service([r]).client.quote(input);
    expect(q.permitTransaction?.data).toBe(r.permitTransaction.data);
    expect(q.permitTransaction?.to).toBe(PERMIT2);
  });
  it.each(["spender", "token", "amount", "expiration"])(
    "rejects unsafe Permit2 %s",
    async (field) => {
      const args = [
        field === "token" ? B : A,
        field === "spender" ? A : ROUTER,
        field === "amount" ? 101n : 100n,
        field === "expiration" ? 0 : Math.floor(Date.now() / 1000) + 86400,
      ] as const;
      const r = {
        ...response(),
        permitTransaction: {
          ...tx(PERMIT2),
          data: encodeFunctionData({
            abi: permit2Abi,
            functionName: "approve",
            args,
          }),
        },
      };
      await expect(service([r]).client.quote(input)).rejects.toThrow(
        "Unsafe Permit2 authorization",
      );
    },
  );
  it.each([
    "target",
    "recipient",
    "chain",
    "permit",
    "routing",
    "minimum",
    "native-value",
    "cross-chain",
  ])("rejects unsafe %s", async (kind) => {
    const r = response();
    if (kind === "target") r.swapTransaction.to = A;
    if (kind === "recipient") r.quote.aggregatedOutputs[0].recipient = A;
    if (kind === "chain") r.swapTransaction.chainId = 1;
    if (kind === "permit") (r as Record<string, unknown>).permitData = {};
    if (kind === "routing") r.routing = "DUTCH_V3";
    if (kind === "minimum") r.quote.aggregatedOutputs[0].minAmount = "100";
    if (kind === "native-value") r.swapTransaction.value = "1";
    if (kind === "cross-chain") r.quote.chainId = 1;
    await expect(service([r]).client.quote(input)).rejects.toThrow();
  });
  it.each([422, 429, 504])(
    "filters upstream %i without exposing the response",
    async (status) => {
      await expect(
        service([new Response("secret diagnostic", { status })]).client.quote(
          input,
        ),
      ).rejects.not.toThrow("secret diagnostic");
    },
  );
  it("rejects native tokens, arbitrary calldata and unsupported chains", () => {
    for (const patch of [
      { tokenIn: "0x0000000000000000000000000000000000000000" },
      { chainId: 10 },
      { data: "0x00" },
      { slippage: 10 },
      { amount: "1e18" },
    ])
      expect(() => parseSwapInput({ ...input, ...patch })).toThrow();
  });
});
