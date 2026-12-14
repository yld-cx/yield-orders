import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import deployment from "../../protocol/ethereum/deployments/config.json" with { type: "json" };
import { createSkills } from "../dist/index.js";

const protocolPath = `/v${deployment.version}`;
const asset = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const quote = "0x4200000000000000000000000000000000000006";
const chainId = 8453;
const page = {
  ticks: [
    {
      asset,
      quote,
      chainId,
      tickId: "1",
      priceX128: "680564733841876926926749214863536422912",
      availableSupply: "10000000000000000000000000000000000000000",
      active: true,
    },
  ],
  page: 1,
  limit: 8,
  total: 11,
  totalPages: 2,
};
const params = `asset=${asset}&chainIds=1%2C8453&groupBy=market&limit=8&order=asc&page=3&sort=priceX128`;
const input = {
  asset: `0x${asset.slice(2).toUpperCase()}`,
  chainIds: [8453, 1],
  groupBy: "market",
  limit: 8,
  page: 3,
};

test("Skills data calls share the normalized transport and preserve indexed JSON values", async () => {
  const urls = [];
  const skills = createSkills({
    dataOrigin: "https://data.test",
    async dataFetch(request) {
      const url = new URL(request.url);
      urls.push(url.href);
      assert.equal(request.method, "GET");
      assert.equal(request.redirect, "manual");
      assert.ok(!request.signal.aborted);
      if (url.pathname === `${protocolPath}/ticks`)
        return Response.json(page);
      if (url.pathname === "/tokens")
        return Response.json({ tokens: [], upstream: "cache" });
      return Response.json({ events: [], nextCursor: "ab+/=" });
    },
  });
  assert.deepEqual(await skills.ticks(input), page);
  await skills.tokens({ chainId, addresses: [quote, input.asset, asset] });
  await skills.events({
    chainId,
    eventNames: ["Withdrawn", "Supplied"],
    owner: input.asset,
    cursor: "ab+/=",
  });
  assert.deepEqual(urls, [
    `https://data.test${protocolPath}/ticks?${params}`,
    `https://data.test/tokens?addresses=${quote}%2C${asset}&chainId=8453`,
    `https://data.test${protocolPath}/events?chainId=8453&cursor=ab%2B%2F%3D&eventNames=Supplied%2CWithdrawn&owner=${asset}`,
  ]);
  await assert.rejects(
    skills.events({ chainId, tickId: (1n << 256n).toString() }),
    /uint256/,
  );
  await assert.rejects(skills.ticks({ limit: 101 }));
  assert.equal(urls.length, 3);
  await assert.rejects(
    createSkills({
      dataFetch: async () =>
        Response.json(
          { error: "Invalid cursor for these filters" },
          { status: 400 },
        ),
    }).events({ chainId }),
    /Invalid cursor/,
  );
  await assert.rejects(
    createSkills({
      dataFetch: async () => new Response("x".repeat(256 * 1024 + 1)),
    }).ticks(),
    /size limit|too large/i,
  );
});

test("CLI data tools use the public origin, shared inputs and JSON output", () => {
  const path = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const responses = {
    [`https://md.yld.cx${protocolPath}/ticks?${params}`]: page,
    [`https://md.yld.cx/tokens?addresses=${asset}&chainId=8453`]: {
      tokens: [],
      upstream: "cache",
    },
    [`https://md.yld.cx${protocolPath}/events?chainId=8453&eventNames=Supplied`]: {
      events: [],
      nextCursor: null,
    },
  };
  const setup = `globalThis.fetch = async (request) => {
    const data = (${JSON.stringify(responses)})[request.url];
    if (!data) throw new Error("Unexpected URL " + request.url);
    return Response.json(data);
  };`;
  for (const [args, expected] of [
    [
      [
        "ticks",
        "--chain-ids=8453",
        "--chain-ids=1",
        "--asset",
        input.asset,
        "--group-by=market",
        "--limit=8",
        "--page=3",
      ],
      page,
    ],
    [
      ["tokens", "--chain-id=8453", "--addresses", input.asset],
      { tokens: [], upstream: "cache" },
    ],
    [
      ["events", "--chain-id=8453", "--event-names=Supplied"],
      { events: [], nextCursor: null },
    ],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(setup)}`,
        path,
        ...args,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
    const help = spawnSync(process.execPath, [path, args[0], "--help"], {
      encoding: "utf8",
    });
    assert.ok(JSON.parse(help.stdout).description);
  }
});
