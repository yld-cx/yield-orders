import { expect, test } from "@playwright/test";
import { resolverChainConfig } from "@yld-cx/sdk/ethereum";
import { multiplyPath } from "../../lib/multiply-route";

const weth = resolverChainConfig[8453].wrappedNative;
const path = multiplyPath("base", weth);
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

test("opens the canonical WETH playground and restores a wallet-free play", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "share", {
      value: async ({ text }: ShareData) =>
        sessionStorage.setItem("multiply-share", text ?? ""),
    });
  });
  await page.route(/\/api\/market-price\?/, (route) =>
    route.fulfill({
      json: {
        baseToken: weth,
        quoteToken: usdc,
        source: "metadata",
        price: { meta: "2000" },
        timestamp: Date.now(),
      },
    }),
  );
  await page.goto("/multiply");
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  await expect(
    page.getByRole("button", { name: "Select token, WETH" }),
  ).toBeVisible();
  await expect(page.getByText("USDC", { exact: true })).toBeVisible();
  await expect(page.getByText("Simulation mode · Hypothetical")).toHaveCount(0);
  const share = page
    .getByRole("region", { name: "Multiply" })
    .locator("header")
    .getByRole("button", { name: "Share" });
  const onchain = page.getByRole("switch", { name: "Onchain" });
  await expect(onchain).toBeDisabled();
  await expect(onchain).not.toBeChecked();
  await expect(page.getByText("Simulation", { exact: true })).toBeVisible();
  await share.click();
  expect(
    await page.evaluate(() => sessionStorage.getItem("multiply-share")),
  ).toContain(`https://yld.cx${path}`);
  await expect(
    page.getByRole("button", { name: "$1", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Position size", { exact: true })).toBeVisible();
  await expect(page.getByText("$2", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "$5", exact: true }).click();
  await expect(page.getByText("$10", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "$10+", exact: true }).click();
  await expect(
    page.locator('[data-slot="input-group-addon"][data-align="inline-end"]'),
  ).toHaveText("USDC");
  await page.getByRole("textbox", { name: "Custom USDC amount" }).fill("12.5");
  await expect(page.getByText("$25", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Pump 📈" }).click();
  await expect(page.getByText("Hypothetical PnL")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Close · $12.5" }),
  ).toBeVisible();
  await share.click();
  expect(
    await page.evaluate(() => sessionStorage.getItem("multiply-share")),
  ).toContain("Virtual simulation");

  await page.reload();
  await expect(
    page.getByRole("button", { name: "Close · $12.5" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close · $12.5" }).click();
  await expect(page.getByText("Virtual result")).toBeVisible();
  await page.getByRole("button", { name: "Play again" }).click();
  await expect(
    page.getByRole("button", { name: "$1", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "📉 Dump" })).toBeEnabled();
});

test("keeps the picker token-only and switches Multiply networks through the header", async ({
  page,
}) => {
  await page.goto(path);
  await page.getByRole("button", { name: "Select token, WETH" }).click();
  const picker = page.getByRole("dialog", { name: "Select token" });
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
    page.getByRole("textbox", { name: "Custom USDG amount" }),
  ).toBeVisible();
  await expect(
    page.locator('[data-slot="input-group-addon"][data-align="inline-end"]'),
  ).toHaveText("USDG");
});

test("opens the Yield market for the current token and Multiply for a different token", async ({
  page,
}) => {
  const picker = page.getByRole("dialog", { name: "Select token" });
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
