import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  pairIdFor,
  lensAbi,
  multiplyAbi,
  multiplyMarket,
  multiplyNetwork,
  predictPositionAccount,
  priceAtTick,
  Q128,
  resolverChainConfig,
  tickIdFor,
} from "@yld-cx/sdk/ethereum";
import {
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  erc20Abi,
  multicall3Abi,
  padHex,
  toFunctionSelector,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { multiplyPath } from "../../lib/multiply-route";
import { protocolAbi } from "../../packages/sdk/src/ethereum/abi";
import { multiplyDeployments } from "../../packages/sdk/src/ethereum/multiply.generated";
import { tokenFixture } from "./token-fixtures";
import { safeAbi, safeDeployment } from "@yld-cx/sdk/safe";
import safeRuntime from "../fixtures/safe-runtime.json" with { type: "json" };

const weth = resolverChainConfig[8453].wrappedNative;
const path = multiplyPath("base", weth);
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const pairId = pairIdFor(weth, usdc);
const pumpTick = tickIdFor(pairId, 1, 12_800);
const dumpTick = tickIdFor(pairId, 0, 12_800);
const tickPrice = priceAtTick(12_800);
const dumpTickPrice = (4n * Q128) / 10n;
const tickSelector = toFunctionSelector("getTick(uint256)");
const levelsSelector = toFunctionSelector(
  "getTicks(uint256,uint8,int32,int32,uint16)",
);
const executor = multiplyNetwork(8453).multiply;

test("keeps Multiply open with optional recovery for leftover balances", async ({
  page,
}) => {
  const owner = "0x00000000000000000000000000000000000000a1";
  const account = predictPositionAccount(owner, multiplyMarket("base", weth));
  const balances: Record<string, bigint> = {
    [usdc]: 7_000_000n,
    [weth.toLowerCase()]: 10n ** 18n,
  };
  let hasUnclearedMetadata = false;
  const read = (to: Address, data: Hex): Hex => {
    if (to.toLowerCase() === executor?.toLowerCase())
      return encodeFunctionResult({
        abi: multiplyAbi,
        functionName: "positions",
        result: hasUnclearedMetadata
          ? [1_000_000n, 2_000_000n, 1n]
          : [0n, 0n, 0n],
      });
    if (to.toLowerCase() === account.toLowerCase()) {
      const { functionName, args } = decodeFunctionData({ abi: safeAbi, data });
      switch (functionName) {
        case "getOwners":
          return encodeFunctionResult({
            abi: safeAbi,
            functionName,
            result: [owner],
          });
        case "getThreshold":
          return encodeFunctionResult({
            abi: safeAbi,
            functionName,
            result: 1n,
          });
        case "getModulesPaginated":
          return encodeFunctionResult({
            abi: safeAbi,
            functionName,
            result: [[], "0x0000000000000000000000000000000000000001"],
          });
        case "getStorageAt":
          return encodeFunctionResult({
            abi: safeAbi,
            functionName,
            result:
              args[0] === 0n
                ? padHex(safeDeployment.singleton, { size: 32 })
                : zeroHash,
          });
        case "nonce":
          return encodeFunctionResult({
            abi: safeAbi,
            functionName,
            result: 1n,
          });
        default:
          throw new Error(`Unexpected Safe read ${functionName}`);
      }
    }
    if (data.startsWith("0x82ad56cb")) {
      const { functionName, args } = decodeFunctionData({
        abi: multicall3Abi,
        data,
      });
      if (functionName !== "aggregate3")
        throw new Error("Unexpected multicall");
      return encodeFunctionResult({
        abi: multicall3Abi,
        functionName: "aggregate3",
        result: args[0].map(({ target, callData }) => {
          try {
            return { success: true, returnData: read(target, callData) };
          } catch {
            return { success: false, returnData: "0x" as const };
          }
        }),
      });
    }
    if (data.startsWith("0x70a08231")) {
      const { functionName, args } = decodeFunctionData({
        abi: erc20Abi,
        data,
      });
      if (functionName !== "balanceOf")
        throw new Error("Unexpected balance read");
      const [holder] = args;
      return encodeFunctionResult({
        abi: erc20Abi,
        functionName: "balanceOf",
        result:
          holder.toLowerCase() === account.toLowerCase()
            ? (balances[to.toLowerCase()] ?? 0n)
            : 0n,
      });
    }
    const { functionName } = decodeFunctionData({ abi: protocolAbi, data });
    if (functionName === "getUsePositions")
      return encodeFunctionResult({
        abi: protocolAbi,
        functionName,
        result: [],
      });
    if (functionName === "getPair")
      return encodeFunctionResult({
        abi: protocolAbi,
        functionName,
        result: [pairId, weth, usdc, false],
      });
    throw new Error(`Unexpected ABI read ${functionName}`);
  };
  await page.route(/https:\/\/mainnet\.base\.org\/?$/, async (route) => {
    const payload = route.request().postDataJSON();
    const respond = ({
      id,
      method,
      params,
    }: {
      id: number;
      method: string;
      params: [{ to: Address; data: Hex } | Address];
    }) => {
      const [input] = params ?? [];
      try {
        const result =
          method === "eth_call" && typeof input === "object"
            ? read(input.to, input.data)
            : method === "eth_getCode"
              ? typeof input === "string" &&
                input.toLowerCase() === account.toLowerCase()
                ? safeRuntime.proxy
                : "0x"
              : method === "eth_getBlockByNumber"
                ? {
                    number: "0x2000000",
                    timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
                  }
                : "0x2105";
        return { jsonrpc: "2.0", id, result };
      } catch {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: 3, message: "Execution reverted", data: "0x" },
        };
      }
    };
    await route.fulfill({
      json: Array.isArray(payload) ? payload.map(respond) : respond(payload),
    });
  });
  await page.route(/(?:https:\/\/md\.yld\.cx|\/api\/md)\/tokens\?/, (route) =>
    route.fulfill({ json: { tokens: [] } }),
  );
  await page.goto(`${path}?spy=${owner}`, { waitUntil: "domcontentloaded" });
  const multiply = page.getByRole("region", { name: "Multiply" });
  if (!executor) {
    await expect(multiply.getByText("Remaining USDC")).toBeVisible();
    await expect(multiply.getByText("$7", { exact: true })).toBeVisible();
    await expect(
      multiply.getByRole("button", { name: "Close", exact: true }),
    ).toBeEnabled();
    return;
  }
  const recover = multiply.getByRole("button", { name: "Recover assets" });
  await expect(recover).toBeEnabled();
  const durationBox = await multiply.getByText("7 days to play").boundingBox();
  const recoverBox = await recover.boundingBox();
  expect(durationBox).not.toBeNull();
  expect(recoverBox).not.toBeNull();
  expect(durationBox!.y + durationBox!.height / 2).toBeCloseTo(
    recoverBox!.y + recoverBox!.height / 2,
  );
  await expect(
    multiply.getByRole("group", { name: "Additional funding" }),
  ).toBeVisible();
  await expect(multiply.getByRole("definition")).toHaveText("$16");
  await expect(
    multiply.getByRole("button", { name: "Download screenshot" }),
  ).toBeVisible();

  hasUnclearedMetadata = true;
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(multiply.getByText("Remaining USDC")).toBeVisible();
  await expect(multiply.getByText("$7", { exact: true })).toBeVisible();
  await expect(
    multiply.getByRole("button", { name: "Close", exact: true }),
  ).toBeEnabled();
  await expect(
    multiply.getByText("Position size", { exact: true }),
  ).toHaveCount(0);
  await expect(
    multiply.getByRole("group", { name: "Additional funding" }),
  ).toHaveCount(0);
});

test("downloads the rendered Multiply card at 2×", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    const decode = Image.prototype.decode;
    Image.prototype.decode = function () {
      const prefix = "data:image/svg+xml;charset=utf-8,";
      if (this.src.startsWith(prefix)) {
        const svg = new DOMParser().parseFromString(
          decodeURIComponent(this.src.slice(prefix.length)),
          "image/svg+xml",
        );
        const card = svg.querySelector("foreignObject > div");
        sessionStorage.setItem(
          "multiply-card-capture",
          JSON.stringify({
            funding: card
              ?.querySelector("input[inputmode=decimal]")
              ?.getAttribute("value"),
            branded: card?.textContent?.includes("yld.cx"),
            hasShare: card?.textContent?.includes("Share"),
          }),
        );
      }
      return decode.call(this);
    };
  });
  await page.goto(path);
  const multiply = page.getByRole("region", { name: "Multiply" });
  await multiply.getByRole("button", { name: "$10+", exact: true }).click();
  await multiply
    .getByRole("textbox", { name: "Custom USDC funding" })
    .fill("12.34");
  const card = multiply.locator(":scope > div");
  const bounds = await card.boundingBox();
  const download = page.waitForEvent("download");
  await multiply.getByRole("button", { name: "Download screenshot" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("yld-multiply-weth.png");
  const output = testInfo.outputPath(file.suggestedFilename());
  await file.saveAs(output);
  const png = await readFile(output);
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
    Math.ceil(bounds!.width * 2),
    Math.ceil(bounds!.height * 2),
  ]);
  expect(png.length).toBeGreaterThan(10_000);
  expect(
    await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("multiply-card-capture") ?? "{}"),
    ),
  ).toEqual({
    funding: "12.34",
    branded: true,
    hasShare: true,
  });
});

for (const pairExists of [true, false]) {
  const marketState = pairExists ? "existing pair" : "missing pair";
  const behavior = executor
    ? "discovers liquidity and prepares opening actions before enabling them"
    : "disables opening until an executor is deployed";
  test(`${behavior} (${marketState})`, async ({ page, isMobile }) => {
    const tickBatches: number[] = [];
    const levelScans: [number, number][] = [];
    let pumpSupply = 30_000_000n;
    if (pairExists) await page.clock.install();
    const missing = encodeErrorResult({
      abi: protocolAbi,
      errorName: "NotFound",
    });
    let releaseRpc!: () => void;
    const rpcReady = new Promise<void>((resolve) => {
      releaseRpc = resolve;
    });
    let releaseQuote!: () => void;
    const quoteReady = new Promise<void>((resolve) => {
      releaseQuote = resolve;
    });
    let releaseObsoleteQuote!: () => void;
    const obsoleteQuote = new Promise<void>((resolve) => {
      releaseObsoleteQuote = resolve;
    });
    const swapAmounts: string[] = [];
    const swapInputs: string[] = [];
    await page.route("**/api/swap/quote", async (route) => {
      const { amount, tokenIn } = route.request().postDataJSON();
      swapAmounts.push(amount);
      swapInputs.push(tokenIn.toLowerCase());
      await quoteReady;
      if (tokenIn.toLowerCase() === usdc && amount === "37500000")
        await obsoleteQuote;
      return route.fulfill({
        status: 422,
        json: { error: "No compatible route" },
      });
    });
    const contractRead = (to: Address, data: Hex): Hex | undefined => {
      const selector = data.slice(0, 10);
      if (selector === "0x82ad56cb") {
        const { functionName, args } = decodeFunctionData({
          abi: multicall3Abi,
          data,
        });
        if (functionName !== "aggregate3")
          throw new Error(`Unexpected multicall ${functionName}`);
        if (args[0].every((call) => call.callData.startsWith(tickSelector))) {
          tickBatches.push(args[0].length);
        }
        return encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: args[0].map((call) => {
            const result = contractRead(call.target, call.callData);
            return {
              success: result !== undefined,
              returnData: result ?? missing,
            };
          }),
        });
      }
      if (selector === levelsSelector) {
        const { functionName, args } = decodeFunctionData({
          abi: lensAbi,
          data,
        });
        if (functionName !== "getTicks")
          throw new Error(`Unexpected Lens read ${functionName}`);
        const [, direction, from] = args;
        levelScans.push([direction, from]);
        const supply = direction === 1 ? pumpSupply : 200_000_000n;
        return encodeFunctionResult({
          abi: lensAbi,
          functionName: "getTicks",
          result: [
            [
              {
                priceTick: 12_800,
                availableSupply: supply,
                workingSupply: 0n,
                availableX36: supply * 10n ** 36n,
                linkedPrincipalX36: 0n,
                regularPrincipalX36: supply * 10n ** 36n,
                exitWorkingX36: 0n,
              },
            ],
            0,
            false,
          ],
        });
      }
      if (
        selector === "0x313ce567" ||
        selector === "0x95d89b41" ||
        selector === "0x06fdde03" ||
        selector === "0x70a08231"
      ) {
        const { functionName, args } = decodeFunctionData({
          abi: erc20Abi,
          data,
        });
        if (functionName === "balanceOf")
          return encodeFunctionResult({
            abi: erc20Abi,
            functionName,
            result:
              args[0].toLowerCase() ===
              multiplyDeployments.chains[8453].morpho.toLowerCase()
                ? 100_000_000n
                : 0n,
          });
        if (
          functionName === "decimals" ||
          functionName === "symbol" ||
          functionName === "name"
        )
          return encodeFunctionResult({
            abi: erc20Abi,
            functionName,
            result: tokenFixture(to)[functionName],
          });
      }
      const { functionName, args } = decodeFunctionData({
        abi: protocolAbi,
        data,
      });
      if (functionName === "getTick") {
        const pump = args[0] === pumpTick;
        if (!pump && args[0] !== dumpTick) return;
        return encodeFunctionResult({
          abi: protocolAbi,
          functionName,
          result: {
            asset: pump ? usdc : weth,
            quote: pump ? weth : usdc,
            durationDays: 7n,
            priceX128: pump ? tickPrice : dumpTickPrice,
            availableSupply: pump ? pumpSupply : 200_000_000n,
            availableX36: (pump ? pumpSupply : 200_000_000n) * 10n ** 36n,
            pairId,
            direction: pump ? 1 : 0,
            priceTick: 12_800,
            linkedPrincipalX36: 0n,
            totalShares: 0n,
            workingSupply: 0n,
            exitWorkingX36: 0n * 10n ** 36n,
            regularPrincipalX36: 30_000_000n * 10n ** 36n,
            settleCursor: 0n,
          },
        });
      }
      if (functionName === "quoteUse") {
        const price = args[0] === pumpTick ? tickPrice : dumpTickPrice;
        return encodeFunctionResult({
          abi: protocolAbi,
          functionName,
          result: [(args[1] * price + Q128 - 1n) / Q128, 1n],
        });
      }
      if (functionName === "pairs")
        return encodeFunctionResult({
          abi: protocolAbi,
          functionName,
          result: [weth, usdc, 100, 7n, pairExists, 0n],
        });
      if (functionName !== "getPair")
        throw new Error(`Unexpected ABI read ${functionName}`);
      return encodeFunctionResult({
        abi: protocolAbi,
        functionName,
        result: [pairId, weth, usdc, pairExists],
      });
    };
    await page.route(/https:\/\/mainnet\.base\.org\/?$/, async (route) => {
      await rpcReady;
      const payload = route.request().postDataJSON();
      const respond = ({
        id,
        method,
        params,
      }: {
        id: number;
        method: string;
        params: { to: Address; data: Hex }[];
      }) => ({
        jsonrpc: "2.0",
        id,
        result:
          method === "eth_call"
            ? contractRead(params[0].to, params[0].data)
            : method === "eth_getBlockByNumber"
              ? {
                  number: "0x2000000",
                  timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
                }
              : method === "eth_getCode"
                ? "0x"
                : "0x2105",
      });
      await route.fulfill({
        json: Array.isArray(payload) ? payload.map(respond) : respond(payload),
      });
    });
    await page.route(/(?:https:\/\/md\.yld\.cx|\/api\/md)\/tokens\?/, (route) =>
      route.fulfill({ json: { tokens: [] } }),
    );
    await page.route("**/api/market-price?**", (route) =>
      route.fulfill({
        json: {
          baseTick: 0,
          price: { amm: "310000000000" },
          timestamp: Date.now(),
        },
      }),
    );
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: async (data: ShareData) =>
          sessionStorage.setItem("multiply-share", JSON.stringify(data)),
      });
    });
    await page.goto("/multiply", { waitUntil: "domcontentloaded" });
    if (!executor) {
      releaseRpc();
      releaseQuote();
      releaseObsoleteQuote();
      await expect(
        page.getByText("Execution preview unavailable on this network"),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Pump 📈" }),
      ).toBeDisabled();
      expect(tickBatches).toEqual([]);
      expect(swapAmounts).toEqual([]);
      return;
    }
    try {
      await expect(page.getByText("Loading liquidity…")).toBeVisible();
    } finally {
      releaseRpc();
    }
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.getByText("USDC", { exact: true })).toBeVisible();
    const dump = page.getByRole("button", { name: "📉 Dump" });
    const pump = page.getByRole("button", { name: "Pump 📈" });
    const dumpTab = page.getByRole("tab", { name: "📉 Dump" });
    const pumpTab = page.getByRole("tab", { name: "Pump 📈" });
    const link = page.getByRole("link", {
      name: "Provide or Request liquidity",
    });
    try {
      if (pairExists) {
        await expect.poll(() => swapAmounts).toEqual(["2000000"]);
        await expect(page.getByText("Loading liquidity…")).toBeVisible();
        await expect(pump).toBeDisabled();
      }
    } finally {
      releaseQuote();
    }
    await expect(link).toHaveAttribute(
      "href",
      `/market/base/${weth.toLowerCase()}:${usdc}`,
    );
    await expect(pumpTab).toHaveAttribute("aria-selected", "true");
    await expect(dump).toHaveCount(0);
    await expect(pump).toBeDisabled();
    expect(tickBatches).toEqual(pairExists ? [1] : []);
    expect(levelScans).toEqual(pairExists ? [[1, -1000]] : []);
    expect(swapAmounts).toEqual(pairExists ? ["2000000"] : []);
    expect(swapInputs).toEqual(pairExists ? [usdc] : []);
    const share = page
      .getByRole("region", { name: "Multiply" })
      .locator("header")
      .getByRole("button", { name: "Share" });
    await expect(
      page.getByRole("switch", { name: "Onchain" }),
    ).not.toBeChecked();
    await share.click();
    expect(
      await page.evaluate(() => sessionStorage.getItem("multiply-share")),
    ).toBe(JSON.stringify({ url: `https://yld.cx${path}` }));
    await page.evaluate(() => {
      Object.defineProperty(navigator, "share", { value: undefined });
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (url: string) =>
            sessionStorage.setItem("multiply-clipboard", url),
        },
      });
    });
    await share.click();
    await expect(
      page.getByRole("button", { name: "Copied", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(() => sessionStorage.getItem("multiply-clipboard")),
    ).toBe(`https://yld.cx${path}`);
    await expect(
      page.getByRole("group", { name: "Additional funding" }),
    ).toBeVisible();
    const defaultPreset = page.getByRole("button", { name: "$1", exact: true });
    await expect(defaultPreset).toHaveAttribute("aria-pressed", "true");
    await expect(defaultPreset).toHaveCSS("color", "rgb(231, 185, 77)");
    await expect(page.getByText("$2", { exact: true })).toBeVisible();
    if (pairExists)
      await expect(page.getByRole("slider")).toHaveAttribute("max", "9");
    const fiveDollarPreset = page.getByRole("button", {
      name: "$5",
      exact: true,
    });
    if (!isMobile) {
      await fiveDollarPreset.hover();
      await expect(fiveDollarPreset).toHaveCSS("color", "rgb(231, 185, 77)");
    }
    await fiveDollarPreset.click();
    await expect(page.getByText("$10", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "$10+", exact: true }).click();
    await expect(
      page.locator('[data-slot="input-group-addon"][data-align="inline-end"]'),
    ).toHaveText("USDC");
    await page
      .getByRole("textbox", { name: "Custom USDC funding" })
      .fill("12.5");
    await expect(page.getByText("$25", { exact: true })).toBeVisible();
    if (pairExists) {
      const slider = page.getByRole("slider", { name: /Multiplier/ });
      await slider.press("End");
      await expect(slider).toHaveValue("3");
      try {
        await expect.poll(() => swapAmounts.at(-1)).toBe("37500000");
        expect(tickBatches).toEqual([1]);
        const canceled = page.waitForEvent(
          "requestfailed",
          (request) =>
            request.url().endsWith("/api/swap/quote") &&
            request.postDataJSON().amount === "37500000",
        );
        await dumpTab.click();
        await expect(dumpTab).toHaveAttribute("aria-selected", "true");
        await expect(slider).toHaveValue("2");
        await expect(pump).toHaveCount(0);
        await expect(dump).toBeDisabled();
        await canceled;
      } finally {
        releaseObsoleteQuote();
      }
      await expect(link).toBeVisible();
      expect(
        swapAmounts.filter(
          (_, index) => swapInputs[index] === weth.toLowerCase(),
        ),
      ).toEqual(["62500000"]);
      await expect(slider).toHaveAttribute("max", "4");
      expect(tickBatches).toEqual([1, 1]);
      expect(levelScans[1]).toEqual([0, -1100]);
    }
    await expect(link).toHaveAttribute(
      "href",
      `/market/base/${weth.toLowerCase()}:${usdc}`,
    );
    await expect(pairExists ? dump : pump).toBeDisabled();
    expect(tickBatches).toEqual(pairExists ? [1, 1] : []);
    if (pairExists) {
      await pumpTab.click();
      const slider = page.getByRole("slider", { name: /Multiplier/ });
      await expect(slider).toHaveAttribute("max", "3");
      await slider.press("End");
      await expect(slider).toHaveValue("3");
      pumpSupply = 13_000_000n;
      await page.clock.fastForward(60_000);
      await expect(slider).toHaveValue("2");
      await expect(slider).toHaveAttribute("max", "2");
      expect(tickBatches).toEqual([1, 1, 1]);
      expect(levelScans[2]).toEqual([1, -1000]);
    }
  });
}

test("defaults a connected wallet to Onchain and supports Simulation", async ({
  page,
}) => {
  await page.route(/https:\/\/mainnet\.base\.org\/?$/, (route) =>
    route.abort(),
  );
  await page.goto(`${path}?spy=0x00000000000000000000000000000000000000a1`);
  const mode = page.getByRole("switch", { name: "Onchain" });
  await expect(mode).toBeChecked();
  await mode.click();
  await expect(mode).not.toBeChecked();
  await mode.click();
  await expect(mode).toBeChecked();

  await expect(
    page.getByRole("banner").getByRole("group", { name: "Position ID" }),
  ).toHaveCount(0);
  await expect(
    page
      .getByRole("region", { name: "Multiply" })
      .locator(":scope > header")
      .getByText("Boosted Trading", { exact: true }),
  ).toBeVisible();
  const position = page
    .getByRole("region", { name: "Multiply" })
    .locator(":scope > header")
    .getByRole("group", { name: "Position ID" });
  await position.getByRole("button", { name: "Next Position ID" }).click();
  await expect(position.locator("output")).toHaveText("2");
  await expect(mode).toBeChecked();
});

test("keeps the picker token-only and switches Multiply networks through the header", async ({
  page,
}) => {
  await page.goto(path);
  await page.getByRole("button", { name: "Select token, WETH" }).click();
  const picker = page.getByRole("dialog", { name: "Choose a token" });
  await expect(
    picker.getByRole("combobox", { name: "Token selection" }),
  ).toBeVisible();
  await expect(picker.getByRole("combobox", { name: "Network" })).toHaveCount(
    0,
  );
  await picker.getByRole("button", { name: "Close", exact: true }).click();

  const network = page.getByRole("banner").getByRole("combobox", {
    name: "Network",
    exact: true,
  });
  await network.click();
  await page.getByRole("option", { name: "Ethereum", exact: true }).click();
  await expect(page).toHaveURL(
    /\/multiply\/ethereum\/0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2$/,
  );
  await expect(network).toContainText("Ethereum");
  await expect(page.getByText("USDC", { exact: true })).toBeVisible();

  await network.click();
  await page.getByRole("option", { name: "Robinhood", exact: true }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname ===
      multiplyPath("robinhood", resolverChainConfig[4663].wrappedNative),
  );
  await expect(page.getByText("USDG", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "$10+", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "Custom USDG funding" }),
  ).toBeVisible();
  await expect(
    page.locator('[data-slot="input-group-addon"][data-align="inline-end"]'),
  ).toHaveText("USDG");
});

test("opens the Yield market for the current token and Multiply for a different token", async ({
  page,
}) => {
  const picker = page.getByRole("dialog", { name: "Choose a token" });
  const token = "0x42000000000000000000000000000000000000aa";
  await page.route(/\/api\/tokens\?chainId=8453/, (route) =>
    route.fulfill({
      json: {
        tokens: [
          { address: usdc, symbol: "USDC", name: "USD Coin" },
          { address: token, symbol: "MOON", name: "Moon Token" },
        ],
      },
    }),
  );
  await page.goto(path);
  await page.getByRole("button", { name: "Select token, WETH" }).click();
  const openMarket = picker.getByRole("button", { name: "Open Yield Market" });
  await expect(openMarket.locator("svg")).toBeVisible();
  await openMarket.click();
  await expect(page).toHaveURL(
    (url) => url.pathname === `/market/base/${weth}:${usdc}`,
  );

  await page.goto(path);
  await page.getByRole("button", { name: "Select token, WETH" }).click();
  await picker.getByRole("combobox", { name: "Token selection" }).click();
  await expect(page.getByRole("option", { name: "MOON" })).toBeVisible();
  await expect(page.getByRole("option", { name: "USDC" })).toHaveCount(0);
  await page.getByRole("option", { name: "Import custom token" }).click();
  const input = picker.getByRole("textbox", { name: "Token address" });
  const multiply = picker.getByRole("button", { name: "Multiply" });
  await input.fill(usdc);
  await expect(multiply).toBeDisabled();
  await input.fill(token);
  await expect(multiply.locator("svg")).toHaveCount(0);
  await multiply.click();
  await expect(page).toHaveURL(
    (url) => url.pathname === multiplyPath("base", token),
  );
});

test("preselects the current Yield market asset from the Multiply nav", async ({
  page,
  isMobile,
}) => {
  const cbBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
  await page.goto(`/market/base/${usdc}:${cbBTC}`);
  if (isMobile)
    await page.getByRole("button", { name: "Open navigation menu" }).click();

  const link = page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Multiply" });
  const destination = multiplyPath("base", cbBTC);
  await expect(link).toHaveAttribute("href", destination);
  await link.click();
  await expect(page).toHaveURL((url) => url.pathname === destination);
});

test("normalizes Multiply routes and renders a dynamic sharing preview", async ({
  page,
  request,
}) => {
  await page.goto(`/multiply/BASE/${weth.toUpperCase()}`);
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  await expect(page.locator("link[rel=canonical]")).toHaveAttribute(
    "href",
    `https://yld.cx${path}`,
  );
  const image = await request.get(`${path}/og`);
  expect(image.ok()).toBe(true);
  expect(image.headers()["content-type"]).toContain("image/png");
  expect((await request.get("/multiply/base/0x0000/og")).status()).toBe(404);
});
