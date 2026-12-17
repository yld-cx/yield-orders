import { expect, test } from "@playwright/test";
import {
  lensAbi,
  pairIdFor,
  protocolAbi,
  RANGE_OPEN_LIMIT,
  rangeNetwork,
} from "@yld-cx/sdk/ethereum";
import {
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  multicall3Abi,
  type Address,
  type Hex,
} from "viem";
import { rangePath } from "../../lib/range-route";
import { tokenFixture } from "./token-fixtures";

const weth = "0x4200000000000000000000000000000000000006";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

const customToken = "0x1111111111111111111111111111111111111111";
const newToken = "0x2222222222222222222222222222222222222222";

test("selects Buy and Sell ticks independently and keeps the grid when navigating prices", async ({
  page,
  isMobile,
}) => {
  function read(to: Address, data: Hex): Hex {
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
        result: args[0].map(({ target, callData }) => ({
          success: true,
          returnData: read(target, callData),
        })),
      });
    }
    const token = tokenFixture(to);
    if ([weth, usdc, customToken, newToken].includes(to.toLowerCase())) {
      const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
      switch (functionName) {
        case "decimals":
          return encodeFunctionResult({
            abi: erc20Abi,
            functionName,
            result: token.decimals,
          });
        case "symbol":
          return encodeFunctionResult({
            abi: erc20Abi,
            functionName,
            result: token.symbol,
          });
        case "name":
          return encodeFunctionResult({
            abi: erc20Abi,
            functionName,
            result: token.name,
          });
      }
    }
    const [pair, reference] = [
      { abi: protocolAbi, functionName: "getPair" },
      { abi: lensAbi, functionName: "getReference" },
    ] as const;
    try {
      const call = decodeFunctionData({ abi: pair.abi, data });
      if (call.functionName === pair.functionName) {
        const [first, second] = call.args;
        const [a, b] = [first, second].sort((a, b) =>
          a.toLowerCase().localeCompare(b.toLowerCase()),
        );
        return encodeFunctionResult({
          ...pair,
          result: [pairIdFor(a, b), a, b, ![a, b].includes(newToken)],
        });
      }
    } catch {}
    return encodeFunctionResult({
      ...reference,
      result: [0, -200_000, false, true],
    });
  }

  let releaseMarketRequest!: () => void;
  const marketRequest = new Promise<void>((resolve) => {
    releaseMarketRequest = resolve;
  });
  await page.route(/https:\/\/mainnet\.base\.org\/?$/, async (route) => {
    await marketRequest;
    const payload = route.request().postDataJSON();
    const respond = ({
      id,
      method,
      params,
    }: {
      id: number;
      method: string;
      params?: [{ to: Address; data: Hex }];
    }) => ({
      jsonrpc: "2.0",
      id,
      result:
        method === "eth_call" && params
          ? read(params[0].to, params[0].data)
          : "0x2105",
    });
    await route.fulfill({
      json: Array.isArray(payload) ? payload.map(respond) : respond(payload),
    });
  });
  await page.route("**/api/tokens?**", (route) =>
    route.fulfill({ json: { tokens: [] } }),
  );
  await page.route(/(?:https:\/\/md\.yld\.cx|\/api\/md)\/tokens\?/, (route) => {
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({
      json: {
        tokens: (params.get("addresses") ?? "").split(",").map((address) => ({
          ...tokenFixture(address),
          address,
          chainId: Number(params.get("chainId")),
          status: "available",
        })),
      },
    });
  });
  const range = page.getByRole("region", { name: "Range" });
  let loadingWidth: number | undefined;
  try {
    await page.goto("/range?network=base");
    await expect(page).toHaveURL(rangePath("base", `${weth}:${usdc}`));
    await expect(
      range.getByRole("status").filter({ hasText: "Loading Yield Market…" }),
    ).toHaveCount(1);
    await expect(range.locator('[data-slot="skeleton"]').first()).toBeVisible();
    loadingWidth = (await range.boundingBox())?.width;
  } finally {
    releaseMarketRequest();
  }
  const tickPanel = range.getByRole("region", { name: "Tick selection" });
  const fundingPanel = range.getByRole("region", { name: "Funding" });
  const marketSelector = tickPanel.getByRole("button", {
    name: "Select Yield Market",
  });
  const assetAmount = fundingPanel.getByRole("textbox", {
    name: "Provide WETH",
  });
  await expect(marketSelector).toHaveText("WETH / USDC");
  await expect(
    fundingPanel.getByText(`0 / ${RANGE_OPEN_LIMIT}`, { exact: true }),
  ).toBeVisible();
  const fields = fundingPanel.locator('[data-slot="field"]');
  const [ticks, funding, assetField, quoteField, loadedRange] =
    await Promise.all([
      tickPanel.boundingBox(),
      fundingPanel.boundingBox(),
      fields.first().boundingBox(),
      fields.nth(1).boundingBox(),
      range.boundingBox(),
    ]);
  if (!ticks || !funding || !assetField || !quoteField || !loadedRange)
    throw new Error("Range panels or funding fields are missing");
  expect(loadedRange.width).toBe(loadingWidth);
  expect(assetField.y + assetField.height).toBeLessThan(quoteField.y);
  if (isMobile) {
    expect(ticks.y + ticks.height).toBeLessThan(funding.y);
  } else {
    expect(ticks.x + ticks.width).toBeLessThan(funding.x);
    expect(ticks.y).toBe(funding.y);
    const [selectorBox, amountBox] = await Promise.all([
      marketSelector.boundingBox(),
      assetAmount.boundingBox(),
    ]);
    if (!selectorBox || !amountBox) throw new Error("Top inputs are missing");
    expect(selectorBox.y).toBe(amountBox.y);
  }
  await range.getByRole("textbox", { name: "Provide USDC" }).fill("10");
  const rows = tickPanel.getByRole("button", {
    name: /, (buy|sell|unselected)$/,
  });
  const sellTick = rows.nth(0);
  const buyTick = rows.nth(1);
  const buyTab = tickPanel.getByRole("tab", { name: "Buy" });
  const sellTab = tickPanel.getByRole("tab", { name: "Sell" });
  const highlighted = tickPanel.locator('button[class~="bg-primary/10"]');

  await buyTick.click();
  await page.mouse.move(0, 0);
  const gold = await buyTick.evaluate(
    (tick) => getComputedStyle(tick).backgroundColor,
  );
  expect(gold).not.toBe("rgba(0, 0, 0, 0)");
  await expect(sellTick).toHaveCSS("background-color", gold);
  await expect(sellTick).toHaveAccessibleName(/linked, unselected$/);
  await expect(sellTick).toHaveAttribute("aria-pressed", "false");
  await expect(sellTick.locator('[aria-hidden="true"]')).toHaveClass(
    /bg-muted-foreground\/30/,
  );
  await expect(buyTick.locator('[aria-hidden="true"]')).toHaveClass(/text-bid/);
  await expect(highlighted).toHaveCount(2);

  await sellTab.click();
  await assetAmount.fill("0.25");
  const distantSell = rows.nth(5);
  await distantSell.click();
  await expect(highlighted).toHaveCount(4);
  await expect(rows.nth(3)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await distantSell.click();
  await sellTick.click();
  await expect(sellTick.locator('[aria-hidden="true"]')).toHaveClass(
    /text-ask/,
  );

  await buyTab.click();
  await buyTick.click();
  await expect(buyTick).toHaveAccessibleName(/linked, unselected$/);
  await expect(sellTick).toHaveAttribute("aria-pressed", "true");
  await expect(highlighted).toHaveCount(2);

  await sellTab.click();
  await sellTick.click();
  await expect(highlighted).toHaveCount(0);

  await sellTick.click();
  await buyTab.click();
  await buyTick.click();
  await expect(range.getByRole("button", { name: /, buy$/i })).toContainText(
    "10 USDC",
  );
  await expect(range.getByRole("button", { name: /, sell$/i })).toContainText(
    "0.25 WETH",
  );
  await range.getByRole("button", { name: "Higher prices" }).click();
  await range.getByRole("button", { name: "Lower prices" }).click();
  await range.getByRole("button", { name: "Invert price display" }).click();
  await expect(range.getByRole("button", { name: /, buy$/i })).toContainText(
    "10 USDC",
  );
  await expect(range.getByRole("button", { name: /, sell$/i })).toContainText(
    "0.25 WETH",
  );
  await expect(
    range.getByRole("button", { name: "Open Range" }),
  ).toBeDisabled();
  await expect(
    range.getByText("Sign in to transact.", { exact: true }),
  ).toBeVisible();
  await expect(
    range.getByRole("button", { name: "Sign in", exact: true }),
  ).toHaveCount(0);
  if (!rangeNetwork(8453).address) {
    await expect(
      range.getByText("Range is unavailable on Base."),
    ).toBeVisible();
  }

  await expect(
    range.getByRole("heading", { name: "Range", exact: true }),
  ).toHaveCount(0);
  await expect(
    range.getByRole("heading", { name: "Yield Market" }),
  ).toBeVisible();
  await expect(range.getByRole("tab", { name: "Buy" })).toHaveAttribute(
    "data-intent",
    "bid",
  );
  await expect(range.getByRole("tab", { name: "Sell" })).toHaveAttribute(
    "data-intent",
    "ask",
  );
  await expect(
    page.getByRole("banner").getByRole("group", { name: "Position ID" }),
  ).toHaveCount(0);
  await expect(
    page
      .getByRole("region", { name: "Range" })
      .locator(":scope > header")
      .getByText("Dual Investment", { exact: true }),
  ).toBeVisible();
  const position = range
    .locator(":scope > header")
    .getByRole("group", { name: "Position ID" });
  await expect(
    position.getByRole("button", { name: "Previous Position ID" }),
  ).toBeDisabled();
  await position.getByRole("button", { name: "Next Position ID" }).click();
  await expect(position.locator("output")).toHaveText("2");
  await expect(
    range.getByRole("textbox", { name: "Provide WETH" }),
  ).toHaveValue("");

  await range.getByRole("button", { name: "Select Yield Market" }).click();
  const picker = page.getByRole("dialog", { name: "Yield Market" });
  await expect(
    picker.getByRole("heading", { name: "Choose your tokens" }),
  ).toBeVisible();
  await expect(picker.getByText("Base", { exact: true })).toBeVisible();

  const firstToken = picker.getByRole("combobox", {
    name: "Token A selection",
  });
  const secondToken = picker.getByRole("combobox", {
    name: "Token B selection",
  });
  await expect(firstToken).toContainText("WETH");
  await expect(secondToken).toContainText("USDC");
  await picker
    .getByRole("button", { name: "Swap Token A and Token B" })
    .click();
  await expect(firstToken).toContainText("USDC");
  await expect(secondToken).toContainText("WETH");

  await firstToken.click();
  await page.getByRole("option", { name: "Import custom token" }).click();
  const customAddress = picker.getByRole("textbox", {
    name: "Token A address",
  });
  await customAddress.fill(newToken);
  await expect(
    picker.getByRole("button", { name: "Preview Create Market" }),
  ).toBeVisible();
  await expect(picker.getByText("Select market", { exact: true })).toHaveCount(
    0,
  );

  await customAddress.fill(customToken);
  const marketInfo = picker
    .locator('[data-slot="alert-description"]')
    .filter({ hasText: "Market found" });
  await expect(marketInfo).toBeVisible();
  await expect(marketInfo).toHaveCSS("word-break", "normal");
  await expect(marketInfo).toHaveCSS("overflow-wrap", "anywhere");
  await picker.getByText("Select market", { exact: true }).click();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("market") === `${customToken}:${weth}`,
  );
  await expect(picker).toHaveCount(0);
  await expect(
    range.getByRole("button", { name: "Select Yield Market" }),
  ).toHaveText("TKN111111 / WETH");
});

test("opens Range for both tokens in the current Yield Market", async ({
  page,
  isMobile,
}) => {
  const cbBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
  const pair = `${weth}:${cbBTC}`;
  await page.goto(`/market/base/${pair}`);
  if (isMobile)
    await page.getByRole("button", { name: "Open navigation menu" }).click();

  const link = page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Range" });
  await expect(link).toHaveAttribute("href", rangePath("base", pair));
  await link.click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/range" &&
      url.searchParams.get("network") === "base" &&
      url.searchParams.get("market") === pair,
  );
  await expect(page).toHaveTitle(
    "WETH / cbBTC · Dual Investment on Base | yld.cx",
  );
});
