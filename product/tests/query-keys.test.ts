import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { pairIdFor } from "@yld-cx/sdk/ethereum";
import { QUERY_NAMES, queryKeys } from "@/lib/query-keys";

const a = "0x4200000000000000000000000000000000000006";
const b = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const c = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
const pair = `${a}:${b}`;
const reversed = `${b.toUpperCase().replace("0X", "0x")}:${a}`;

describe("shared RPC query keys", () => {
  it("preserves Multiply cache keys for real and simulated positions", () => {
    const market = { chainId: 8453, key: pair } as const;
    expect(queryKeys.multiplyPosition(market, a)).toEqual([
      "multiply-position",
      8453,
      pair,
      a,
    ]);
    expect(queryKeys.multiplyLiquidity(market, "pump", 0, 100)).toEqual([
      "multiply-liquidity",
      8453,
      pair,
      "pump",
      0,
      100,
    ]);
    expect(queryKeys.multiplyLiquidity(market, "dump", 0, 100)).not.toEqual(
      queryKeys.multiplyLiquidity(market, "pump", 0, 100),
    );
    expect(
      queryKeys.multiplyOpening(market, a, "pump", 0n, 2, 123n),
    ).not.toEqual(
      queryKeys.multiplyOpening(market, a, "pump", undefined, 2, 123n),
    );
    expect(queryKeys.multiplyPlay(market, b, 123)).toEqual([
      "multiply-play",
      8453,
      pair,
      b,
      123,
    ]);
    expect(queryKeys.multiplyClose(market, a, 42n, 123n)).toEqual([
      "multiply-close",
      8453,
      pair,
      a,
      "42",
      "123",
    ]);
  });

  it("shares Agent Wallet reads across aliases and keeps signer snapshots on their network and block", () => {
    expect(queryKeys.agentWallets("base", b.toUpperCase())).toEqual(
      queryKeys.agentWallets("eip155:8453", b),
    );
    expect(queryKeys.agentWallets("base", b)).not.toEqual(
      queryKeys.agentWallets("ethereum", b),
    );
    const signer = queryKeys.agentWalletSigner("base", a, b, 100n);
    expect(signer).toEqual(
      queryKeys.agentWalletSigner("eip155:8453", a, b.toUpperCase(), 100n),
    );
    expect(signer).not.toEqual(queryKeys.agentWalletSigner("base", a, b, 101n));
    expect(signer).not.toEqual(
      queryKeys.agentWalletSigner("ethereum", a, b, 100n),
    );
  });
  it("shares market lists across aliases while separating source", () => {
    const key = queryKeys.markets("base", "all");
    expect(key).toEqual(queryKeys.markets("eip155:8453", "all"));
    expect(key).not.toEqual(queryKeys.markets("ethereum", "all"));
    expect(key).not.toEqual(queryKeys.markets("base", "trending"));
  });
  it("keys lazy book reads by canonical pair, direction, duration, spacing and exact window", () => {
    const key = queryKeys.ticks("base", pair, 1, 7, 100, [-196000, -195900]);
    expect(key).toEqual(
      queryKeys.ticks("eip155:8453", reversed, 1, 7, 100, [-196000, -195900]),
    );
    for (const other of [
      queryKeys.ticks("ethereum", pair, 1, 7, 100, [-196000, -195900]),
      queryKeys.ticks("base", pair, 0, 7, 100, [-196000, -195900]),
      queryKeys.ticks("base", pair, 1, 7, 1000, [-196000, -195900]),
      queryKeys.ticks("base", pair, 1, 7, 100, [-195800, -195700]),
    ])
      expect(other).not.toEqual(key);
  });
  it("invalidates each read group on the current network using shared key prefixes", async () => {
    const client = new QueryClient();
    const affected = [
      queryKeys.ticks("base", pair, 0, 7, 100, [0]),
      queryKeys.ticks("base", `${b}:${c}`, 1, 7, 100, [1000]),
      queryKeys.pair("base", pair),
      queryKeys.pair("base", `${b}:${c}`),
      queryKeys.portfolio("base", a),
      queryKeys.portfolio("base", b),
      queryKeys.quote("base", pair, 1n, 10n),
      queryKeys.balance("base", a, b),
      queryKeys.assetTvl("base", a),
    ];
    const unaffected = [
      queryKeys.ticks("ethereum", pair, 0, 7, 100, [0]),
      queryKeys.pair("ethereum", pair),
      queryKeys.portfolio("ethereum", a),
      queryKeys.quote("ethereum", pair, 1n, 10n),
      queryKeys.balance("ethereum", a, b),
      queryKeys.assetTvl("ethereum", a),
      queryKeys.token("base", a),
      queryKeys.tokenMetadata("base", a),
      queryKeys.deployment("base"),
    ];
    for (const key of [...affected, ...unaffected])
      client.setQueryData(key, {});
    await Promise.all(
      [
        QUERY_NAMES.ticks,
        QUERY_NAMES.pair,
        QUERY_NAMES.portfolio,
        QUERY_NAMES.quote,
        QUERY_NAMES.balance,
        QUERY_NAMES.assetTvl,
      ].map((name) =>
        client.invalidateQueries({ queryKey: [name, "eip155:8453"] }),
      ),
    );
    for (const key of affected)
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    for (const key of unaffected)
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    client.clear();
  });
  it("shares concurrent pair reads across network aliases and display orientations", async () => {
    const client = new QueryClient();
    const read = vi.fn(async () => [pairIdFor(a, b), a, b, true]);
    const [first, second] = await Promise.all([
      client.fetchQuery({
        queryKey: queryKeys.pair("base", pair),
        queryFn: read,
      }),
      client.fetchQuery({
        queryKey: queryKeys.pair("eip155:8453", reversed),
        queryFn: read,
      }),
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
    expect(queryKeys.token("base", b.toUpperCase())).toEqual(
      queryKeys.token("eip155:8453", b),
    );
    expect(queryKeys.tokenMetadata("base", b.toUpperCase())).toEqual(
      queryKeys.tokenMetadata("eip155:8453", b),
    );
    expect(queryKeys.portfolio("base", b.toUpperCase())).toEqual(
      queryKeys.portfolio("eip155:8453", b),
    );
    expect(queryKeys.balance("base", a.toUpperCase(), b.toUpperCase())).toEqual(
      queryKeys.balance("eip155:8453", a, b),
    );
    for (const other of [
      queryKeys.balance("ethereum", a, b),
      queryKeys.balance("base", c, b),
      queryKeys.balance("base", a, c),
      queryKeys.balance("base", a),
    ])
      expect(other).not.toEqual(queryKeys.balance("base", a, b));
    client.clear();
  });
  it("separates fresh quote amounts and tick ids", () => {
    expect(queryKeys.quote("base", pair, 1n, 10n)).toEqual(
      queryKeys.quote("eip155:8453", reversed, 1n, 10n),
    );
    expect(queryKeys.quote("base", pair, 1n, 10n)).not.toEqual(
      queryKeys.quote("base", pair, 1n, 11n),
    );
    expect(queryKeys.quote("base", pair, 1n, 10n)).not.toEqual(
      queryKeys.quote("base", pair, 2n, 10n),
    );
  });
});
