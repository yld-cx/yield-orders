import assert from "node:assert/strict";
import test from "node:test";
import { createSkills, commandInputs } from "../dist/index.js";

const weth = "0x4200000000000000000000000000000000000006";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

test("price and book use baseTick and fail when Uniswap is unavailable", async () => {
  const reference = {
    referencePrice: "3000",
    source: "uniswap",
    timestamp: Date.now(),
    baseTick: -196000,
  };
  let calls = 0;
  const client = () => ({ getChainId: async () => 8453 });
  const api = createSkills({
    client,
    referencePrice: async (chainId, a, b) => {
      assert.deepEqual([chainId, a, b], [8453, weth, usdc]);
      calls++;
      return reference;
    },
  });
  assert.deepEqual(await api.price({ tokenA: usdc, tokenB: weth }), reference);
  assert.equal(calls, 1);
  assert.throws(() =>
    commandInputs.book.parse({ tokenA: weth, tokenB: usdc, baseTick: -196001 }),
  );
  assert.throws(() =>
    commandInputs.book.parse({
      tokenA: weth,
      tokenB: usdc,
      baseTick: -196000,
      referencePrice: "3000",
    }),
  );
  assert.throws(() =>
    commandInputs.book.parse({
      tokenA: weth,
      tokenB: usdc,
      centerTick: -196000,
    }),
  );
  await assert.rejects(
    createSkills({
      client,
      referencePrice: async () => {
        throw new Error("unavailable");
      },
    }).book({ tokenA: weth, tokenB: usdc }),
    /Specify baseTick or referencePrice/,
  );
});
