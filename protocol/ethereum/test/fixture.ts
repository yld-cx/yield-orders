import { artifactGraph } from "../scripts/artifact-graph.ts";
import { network } from "hardhat";
import { encodeAbiParameters, getAddress, keccak256, maxUint256, type Address } from "viem";

export const U = 10n ** 36n;
export const SHARE = 10n ** 18n;
export const TERM = 604800n;
export const rangeRef = { domain: 0, generation: 0n } as const;
export const bounds = { minTick: -690800, maxTick: 690800 };
export const deadlines = maxUint256;
export const rentLimits = (target: number, overrides = {}) => ({
  price: bounds,
  target,
  maxQuote: 10n ** 30n,
  maxYield: 10n ** 30n,
  minAsset: 1n,
  partialFill: false,
  ...overrides,
});
export const exactOutput = (maxQuote = 10n ** 30n) => ({
  price: bounds,
  minAsset: 1n,
  maxQuote,
  exactOutput: true,
  partialFill: false,
});

export function marketId(first: Address, second: Address) {
  const tokens = (first.toLowerCase() < second.toLowerCase() ? [first, second] : [second, first]) as [Address, Address];
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }], tokens));
}

export function tokenDirection(token: Address, counter: Address): 0 | 1 {
  return token.toLowerCase() < counter.toLowerCase() ? 0 : 1;
}

export async function fixture() {
  const { viem, networkHelpers } = await network.create();
  const [owner, alice, bob, renter, treasury, stranger] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const tokenA = await viem.deployContract("MockERC20", ["A", "A", 18]);
  const tokenB = await viem.deployContract("MockERC20", ["B", "B", 6]);
  const [token0, token1] =
    tokenA.address.toLowerCase() < tokenB.address.toLowerCase() ? [tokenA, tokenB] : [tokenB, tokenA];
  const graph = await artifactGraph();
  const addresses: Record<string, Address> = {};
  const linksFor = (name: string) =>
    Object.fromEntries(graph.find((entry) => entry.name === name)!.links.map((name) => [name, addresses[name]]));
  for (const { name, library } of graph) {
    if (library) addresses[name] = (await viem.deployContract(name, [], { libraries: linksFor(name) })).address;
  }
  const core = await viem.deployContract("YieldOrders", [treasury.account.address], {
    libraries: linksFor("YieldOrders"),
  });
  const lens = await viem.deployContract("YieldLens", [core.address], { libraries: linksFor("YieldLens") });
  const flash = await viem.deployContract("YieldFlash", [core.address]);
  const pair = [getAddress(token0.address), getAddress(token1.address)] as const;
  const market = marketId(...pair);
  await core.write.createMarket([pair[1], pair[0]]);
  for (const wallet of [owner, alice, bob, renter, stranger]) {
    for (const token of [token0, token1]) {
      await token.write.mint([wallet.account.address, 10n ** 28n]);
      await token.write.approve([core.address, maxUint256], { account: wallet.account });
    }
  }

  function provide(account: typeof owner.account, lower: number, amount0: bigint, amount1 = 0n, exit = false) {
    return core.write.provide(
      [
        market,
        lower,
        [{ amount0, amount1, minOwnership: [amount0 === 0n ? 0n : 1n, amount1 === 0n ? 0n : 1n] }],
        exit,
        deadlines,
      ],
      { account },
    );
  }

  async function seedRef() {
    await provide(owner.account, -100, 1_000_000n);
    await core.write.swap([market, 0, 100n, exactOutput(), deadlines], { account: renter.account });
  }

  async function backing() {
    for (const token of [token0, token1]) {
      const expected = await core.read.tokenLiabilityX36([token.address]);
      const actual = await token.read.balanceOf([core.address]);
      if (actual * U < expected) throw new Error(`unbacked liability ${token.address}`);
    }
  }

  return {
    viem,
    networkHelpers,
    publicClient,
    owner,
    alice,
    bob,
    renter,
    treasury,
    stranger,
    token0,
    token1,
    core,
    lens,
    flash,
    market,
    provide,
    seedRef,
    backing,
    libraries: addresses,
  };
}
