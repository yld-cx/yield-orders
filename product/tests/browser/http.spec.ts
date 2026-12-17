import { test, expect } from "@playwright/test";
import sharp from "sharp";
import { encodePlayStrategy, playPath, PlayStrategy } from "../../lib/play";
import { rangePath } from "../../lib/range-route";

const a = "0x4200000000000000000000000000000000000006",
  b = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  key = `${a}:${b}`;

test("Agent Wallets serves a custom social preview to crawlers", async ({
  request,
}) => {
  const page = await request.get("/agents", {
    headers: { "User-Agent": "TelegramBot (like TwitterBot)" },
  });
  expect(page.status()).toBe(200);
  const head = (await page.text()).split("</head>")[0];
  const url = "https://yld.cx/agents";
  expect(head).toContain(`property="og:url" content="${url}"`);
  expect(head).toContain('property="og:title" content="Agent Wallets"');
  expect(head).toContain(`property="og:image" content="${url}/og"`);
  expect(head).toContain('name="twitter:card" content="summary_large_image"');
  expect(head).toContain(`name="twitter:image" content="${url}/og"`);

  const preview = await request.get("/agents/og");
  expect(preview.status()).toBe(200);
  expect(preview.headers()["content-type"]).toContain("image/png");
  expect(await sharp(await preview.body()).metadata()).toMatchObject({
    format: "png",
    width: 1200,
    height: 630,
  });
});

test("Yield Explorer serves PNG previews for network and scenario links", async ({
  request,
}) => {
  const scenario = encodePlayStrategy({
    id: PlayStrategy.Long,
    token: a,
    amount: "1000",
    entry: "10",
    target: "14.7651257629",
    targetTick: -249400,
    rate: "0.07",
  });
  for (const path of [
    playPath(),
    playPath("base"),
    playPath("base", scenario),
  ]) {
    const page = await request.get(path, {
      headers: { "User-Agent": "TelegramBot (like TwitterBot)" },
    });
    expect(page.status()).toBe(200);
    const head = (await page.text()).split("</head>")[0];
    expect(head).toContain(
      `<link rel="canonical" href="https://yld.cx${path}"`,
    );
    expect(head).toContain(`property="og:url" content="https://yld.cx${path}"`);
    expect(head).toContain(
      `property="og:image" content="https://yld.cx${path}/og"`,
    );
    const preview = await request.get(`${path}/og`);
    expect(preview.status()).toBe(200);
    expect(preview.headers()["content-type"]).toContain("image/png");
    expect(preview.headers()["cache-control"]).toBe(
      "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
    );
  }
});

test("Safe manifest and icon are public and allow cross-origin discovery", async ({
  request,
}) => {
  const response = await request.get("/manifest.json", {
    headers: { Origin: "https://app.safe.global" },
  });
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("application/json");
  expect(response.headers()["access-control-allow-origin"]).toBe("*");
  expect(response.headers()["access-control-allow-methods"]).toBe("GET");
  expect(response.headers()["access-control-allow-headers"]).toBe(
    "X-Requested-With, content-type, Authorization",
  );
  const manifest = await response.json();
  expect(manifest.name.length).toBeLessThanOrEqual(50);
  expect(manifest.description.length).toBeLessThanOrEqual(200);
  const icon = await request.get(`/${manifest.iconPath}`);
  expect(icon.status()).toBe(200);
  expect(icon.headers()["content-type"]).toContain("image/svg+xml");
  expect(await icon.text()).toContain('width="128" height="128"');
  const app = await request.get("/");
  expect(app.headers()["x-frame-options"]).toBeUndefined();
  expect(app.headers()["content-security-policy"]).toContain(
    "frame-ancestors 'self' https://app.safe.global https://safe.global",
  );
});

test("canonical redirect, server metadata and OG without wallet or RPC", async ({
  request,
}) => {
  const response = await request.get(`/market/BASE/${b}:${a}`, {
    maxRedirects: 0,
  });
  expect(response.status()).toBe(308);
  expect(response.headers().location).toBe(`/market/base/${key}`);
  const page = await request.get(`/market/base/${key}`);
  expect(page.status()).toBe(200);
  expect(await page.text()).toContain(`https://yld.cx/market/base/${key}/og`);
  const csp = page.headers()["content-security-policy"];
  expect(csp).toContain("nonce-");
  const imageSources = csp.split("; ").find((d) => d.startsWith("img-src "))!;
  expect(imageSources.split(" ")).toEqual([
    "img-src",
    "'self'",
    "data:",
    "blob:",
    "https://md.yld.cx",
    "https://cdn.yld.cx",
  ]);
  const scripts = csp.split("; ").find((d) => d.startsWith("script-src"))!;
  expect(scripts).not.toContain("unsafe-inline");
  expect(csp).toContain("style-src 'self' 'unsafe-inline'");
  expect(scripts.includes("unsafe-eval")).toBe(
    process.env.PLAYWRIGHT_SERVER === "development",
  );
  const og = await request.get(`/market/base/${key}/og`);
  expect(og.status()).toBe(200);
  expect(og.headers()["content-type"]).toContain("image/png");
  expect((await og.body()).length).toBeGreaterThan(10000);
  expect(og.headers()["cache-control"]).toContain("s-maxage=86400");
  const favicon = await request.get("/icon.svg");
  expect(favicon.status()).toBe(200);
  expect(await favicon.text()).toContain("👑");
  const generic = await request.get("/opengraph-image");
  expect(generic.status()).toBe(200);
  expect(generic.headers()["content-type"]).toContain("image/png");
});

test("Range redirects to an explicit network and market", async ({
  request,
}) => {
  const baseMarket = rangePath("base", key);
  const ethereumKey =
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const ethereumMarket = rangePath("ethereum", ethereumKey);

  for (const [path, destination, cookie] of [
    ["/range", baseMarket, ""],
    ["/range", ethereumMarket, "ethereum"],
    ["/range?network=base", baseMarket, "ethereum"],
    [
      `/range?network=base&market=${b}:${a}&ref=markets`,
      `${baseMarket}&ref=markets`,
      "",
    ],
    ["/range?network=base&market=invalid", baseMarket, ""],
  ]) {
    const response = await request.get(path, {
      maxRedirects: 0,
      headers: cookie ? { Cookie: `yld.network=${cookie}` } : {},
    });
    expect(response.status()).toBe(307);
    expect(response.headers().location).toBe(destination);
  }

  const market = await request.get(baseMarket, { maxRedirects: 0 });
  expect(market.status()).toBe(200);
});

test("Range and Multiply serve strategy titles and descriptions to crawlers", async ({
  request,
}) => {
  const rangeDescription =
    "Choose your ticks. Provide one or both tokens. Capture volatility and earn rental yield.";
  const cases = [
    {
      path: `/multiply/base/${a}`,
      title: "WETH · Boosted Trading on Base | yld.cx",
      description:
        "Dump or Pump. Choose an amount and a multiplier. Seven days to play.",
    },
    {
      path: `/range?network=base&market=${b}:${a}`,
      title: "WETH / USDC · Dual Investment on Base | yld.cx",
      description: rangeDescription,
    },
    {
      path: "/range",
      title: "WETH / USDC · Dual Investment on Base | yld.cx",
      description: rangeDescription,
    },
    {
      path: "/range?network=base&market=invalid",
      title: "WETH / USDC · Dual Investment on Base | yld.cx",
      description: rangeDescription,
    },
  ];

  for (const { path, title, description } of cases) {
    const response = await request.get(path, {
      headers: { "User-Agent": "TelegramBot (like TwitterBot)" },
    });
    expect(response.ok()).toBe(true);
    const head = (await response.text()).split("</head>")[0];
    expect(head).toContain(`<title>${title}</title>`);
    expect(head).toContain(`name="description" content="${description}"`);
    expect(head).toContain(`property="og:title" content="${title}"`);
    expect(head).toContain(`name="twitter:title" content="${title}"`);
    expect(head).toContain(
      `property="og:description" content="${description}"`,
    );
    expect(head).toContain(
      `name="twitter:description" content="${description}"`,
    );
  }
});
