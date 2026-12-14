# Yield Orders v0.5 — Ethereum / EVM L2s

> Trade or rent tokens at your price.

Yield Orders is an immutable, permissionless protocol for supplying, using, or swapping ERC-20 tokens at a chosen price and duration. A user can return rented tokens with Yield before maturity or settle at the agreed price. There are no oracles, liquidations, or admin controls.

Visit [yld.cx](https://yld.cx) to learn about the product, or integrate directly with the contract using the published ABI.

## Deployments

The deployment configuration is published in [`deployments/config.json`](deployments/config.json) and exported by the npm package. It records the protocol version, Core, the immutable `YieldOrdersAccounts` library, Lens, fee recipient, salts, compiler settings and creation/runtime code hashes.

The current v0.5 contract is deployed at **`0x00005bb92400ff0D6FF5683aF63C61FBE56f29b0`** on:

| Network         | Chain ID | Explorer                                                                                        |
| --------------- | -------- | ----------------------------------------------------------------------------------------------- |
| Ethereum        | `1`      | [Etherscan](https://etherscan.io/address/0x00005bb92400ff0D6FF5683aF63C61FBE56f29b0#code)       |
| Base            | `8453`   | [BaseScan](https://basescan.org/address/0x00005bb92400ff0D6FF5683aF63C61FBE56f29b0#code)        |
| Robinhood Chain | `4663`   | [RobinScan](https://robin.etherscan.io/address/0x00005bb92400ff0D6FF5683aF63C61FBE56f29b0#code) |

**Each chain has independent liquidity and positions.** Identify markets and positions by chain ID, Core address, and ID. A common address does not bridge funds between chains. Verify the configured contracts and runtime hashes on the selected network before integration; a manifest entry alone does not establish a live deployment.

`YieldOrders.sol` is the economic Core. Its immutable `YieldOrdersAccounts` library reuses the internal mathematical libraries for provider accounting; `YieldOrdersLens.sol` is independent read-only periphery. There is no owner, proxy, upgrade mechanism, mutable fee, or rescue function. Compiler: Solidity 0.8.38, Cancun, optimizer runs 200, viaIR.

## How it works

A **Pair** specifies two unordered tokens, immutable grid spacing (100 ticks) and a duration in whole days. A directional **Tick** specifies the Asset token, Quote token and exact price within that Pair. Suppliers pool Asset liquidity in the Tick.

- **Regular:** directional principal. Swap and Close fund collectible net Quote.
- **Linked:** two corresponding Ticks form a logical pool. Providers own proportional shares of both token balances; net Swap and Close proceeds automatically become Available principal in the opposite Tick. Repay Yield remains separately claimable.

Both modes share actual Available liquidity and the same Use/Swap execution, Yield curve, maturity and Exit-first settlement.

| Action       | What happens                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Supply**   | Deposit Asset at a grid price; choose Regular or Linked ownership.                                                                     |
| **Use**      | Receive Asset now and lock 100% of Quote principal at the posted price. Full-term Asset Yield is fixed at opening.                     |
| **Repay**    | Before maturity, the position owner can return some or all Asset plus elapsed Yield and unlock the corresponding Quote.                |
| **Swap**     | Pay Quote and receive net available Asset immediately. Regular proceeds become claims; Linked proceeds are reinvested.                 |
| **Close**    | At or after maturity, the user keeps the Asset and locked Quote settles. Anyone may Close. No Asset Yield or keeper reward is paid.    |
| **Withdraw** | Redeem Regular principal or Linked shares. Available principal returns immediately; In Use becomes **Resolving** until Repay or Close. |
| **Collect**  | Claim resolved Asset, Quote proceeds and vested Asset Yield. Linked can return both tokens.                                            |
| **Flash**    | Borrow a token in custody and repay amount plus fee in the same transaction.                                                           |

**Important for suppliers:** liquidity can settle in **either Asset or Quote**. Repay returns Asset and funds Yield; Swap and Close convert principal into Quote at the chosen price. Linked ownership automatically reinvests the allocated net Quote, without changing shares. Withdrawing cannot recall Asset still In Use. A Linked withdrawal redeems both underlying balances proportionally.

Funded Asset Yield vests over the Tick duration, measured from the supplier's last Supply or Collect. **Both Supply and Collect reset the applicable vesting timestamp**, even if Collect pays nothing. Regular and Linked clocks remain independent; Linked has one clock for both legs. Withdraw pays vested Yield attributable to withdrawn ownership; its unvested funded Yield accrues to protocol fees. Resolved Asset and Quote and previously vested credits are unconditional. Repay and Close resolve Resolving principal first.

## Integrate with viem

```sh
npm i @yld-cx/ethereum-protocol viem
```

The package exports Core's ABI as JSON (also at `@yld-cx/ethereum-protocol/abi/YieldOrders.json`), Lens ABI at `@yld-cx/ethereum-protocol/abi/YieldOrdersLens.json`, deployment configuration at `@yld-cx/ethereum-protocol/deployments/config.json`, Solidity source under `contracts/*`, and rounding vectors under `vectors/*`. Node-based tooling requires Node.js 24+. The package does **not** include RPC clients or a transaction SDK.

The following TypeScript examples share this setup. They use an injected EIP-1193 wallet; replace `window.ethereum` with your wallet connector's provider where needed. **Configure an RPC URL for the selected chain** before running them.

```ts
import yieldOrdersAbi from "@yld-cx/ethereum-protocol" with { type: "json" };
import lensAbi from "@yld-cx/ethereum-protocol/abi/YieldOrdersLens.json" with { type: "json" };
import deployments from "@yld-cx/ethereum-protocol/deployments/config.json" with { type: "json" };
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getContract,
  http,
  keccak256,
  parseEventLogs,
  zeroAddress,
  type Abi,
  type Address,
  type EIP1193Provider,
  type Hex,
} from "viem";
import { base } from "viem/chains"; // Select mainnet or another supported chain as needed.

const chain = base;
if (!Object.values(deployments.networks).includes(chain.id)) {
  throw new Error("No protocol deployment for the selected chain");
}
const rpcUrl = "https://YOUR_RPC_URL"; // Replace with an RPC endpoint for this chain.
const protocolAddress = deployments.address as Address;
const abi = yieldOrdersAbi as Abi;

const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
const provider = (window as Window & { ethereum?: EIP1193Provider }).ethereum;
if (!provider) throw new Error("Connect an Ethereum wallet first");
const walletClient = createWalletClient({ chain, transport: custom(provider) });
const [account] = await walletClient.requestAddresses();
if (!account) throw new Error("No wallet account connected");
if ((await publicClient.getChainId()) !== chain.id) throw new Error("Incorrect RPC chain");
if ((await walletClient.getChainId()) !== chain.id) throw new Error("Switch your wallet to the selected chain");

const protocol = getContract({ address: protocolAddress, abi, client: publicClient });
const lens = getContract({ address: deployments.lens.address as Address, abi: lensAbi as Abi, client: publicClient });

// Check the selected deployment before relying on its addresses.
const runtime = await publicClient.getBytecode({ address: protocolAddress });
if (!runtime || keccak256(runtime).toLowerCase() !== deployments.runtimeCodeHash.toLowerCase()) {
  throw new Error("Core deployment missing or runtime hash mismatch");
}

async function confirm(hash: Hex) {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
  return receipt;
}
```

All amounts and IDs use `bigint`. Casting a JSON ABI to `Abi` does not preserve literal ABI types; generate typed ABI bindings in your application if you need compile-time argument/result checks.

### Find or create a market

Discover Pairs through `PairCreated` and Ticks through `TickCreated` events; use the Pair Bitmap and bounded Lens reads for executable levels. There is no global Pair enumeration method. For known tokens and configuration, `getPair(tokenA, tokenB, stepTicks, durationDays)` returns `[pairId, token0, token1, exists]`, even before creation.

Anyone can call `createPair(tokenA, tokenB, stepTicks, durationDays)` and then `createTick(pairId, direction, priceTick)`. Creation grants no special rights. Simulate writes, confirm receipts, and handle `AlreadyExists` if another transaction creates the market first.

- `direction = 0`: Asset is `token0` (lower-address token); Quote is `token1`.
- `direction = 1`: Asset is `token1`; Quote is `token0`.
- `stepTicks = 100`: supported grid spacing. `priceTick` must be aligned to spacing within `[-887272, 887272]` (aligned extrema -887200 and 887200); raw Quote/Asset price is approximately `1.0001 ** priceTick`.
- `durationDays`: positive whole days, part of Pair identity. One day is exactly `86400` seconds; the protocol enforces duration and maturity bounds.

Compute the Pair and Tick identities locally, then call `getTick(tickId)`. A missing Tick reverts with `NotFound`:

```ts
function pairIdFor(a: Address, b: Address, stepTicks: number, durationDays: bigint) {
  const [token0, token1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "uint16" }, { type: "uint64" }],
        [token0, token1, stepTicks, durationDays],
      ),
    ),
  );
}

function tickIdFor(pairId: bigint, direction: 0 | 1, priceTick: number) {
  return BigInt(
    keccak256(
      encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }, { type: "int32" }], [pairId, direction, priceTick]),
    ),
  );
}

// Corresponding Linked Tick (validate bounds and create if absent):
function counterpartTickId(pairId: bigint, direction: 0 | 1, priceTick: number, stepTicks = 100) {
  const oppositePrice = stepTicks - priceTick;
  if (oppositePrice < -887272 || oppositePrice > 887272 || oppositePrice % stepTicks !== 0) {
    throw new Error("Invalid Linked counterpart");
  }
  return tickIdFor(pairId, direction === 0 ? 1 : 0, oppositePrice);
}
```

Both Ticks must exist before Linked Supply. Direction 0 is the canonical Linked pool key; provider actions can receive either Tick and resolve it internally.

**All execution amounts and prices use raw token units.** `getTick` exposes `priceX128` (raw Quote units per raw Asset unit):

```text
quotePrincipal = ceil(assetAmount * priceX128 / 2^128)
human Quote per Asset = (priceX128 / 2^128) * 10^(assetDecimals - quoteDecimals)
```

For example, price tick `0` gives one raw Quote unit per raw Asset unit. With an 18-decimal Asset and 6-decimal Quote, that means `10^12` whole Quote tokens per whole Asset token. Account for **both token decimals** before displaying or selecting a price. Use integer arithmetic, `quoteUse`, and transaction simulations for exact rounded amounts.

`getTick.availableSupply` is directly executable whole-raw Available liquidity, independent of provider shares. Exact principal fields ending in `X36` use `1e36` sub-raw units. `lens.getMarket(pairId, radius, limit)` and `lens.getTicks(pairId, direction, fromTick, toTick, limit)` use the onchain Bitmap. Reference prices are informational, not protocol oracles.

### Read a market and quote a Use

For an existing Tick with available liquidity:

```ts
const tickId = 123n; // Replace with an existing Tick ID on the selected chain.
const assetAmount = 10n ** 18n; // Example: 1 Asset for an 18-decimal token.
const tick = await protocol.read.getTick([tickId]);
const [quotePrincipal, fullTermYieldAsset] = (await protocol.read.quoteUse([tickId, assetAmount])) as readonly [
  bigint,
  bigint,
];
console.log({ tick, quotePrincipal, fullTermYieldAsset });
```

`quoteUse` shows the current locked Quote and full-term Asset Yield; it does not reserve liquidity or project settlement. Actual results may change before execution.

### Preview and submit transactions

Use `simulateContract` to preview without changing state. Simulate with the actual account, balances, and allowances. **Approve the protocol address** for the required ERC-20 amount, wait for confirmation, and re-simulate before submission. Tokens requiring allowance resets may need `approve(spender, 0)` first.

Lens provides current-state `previewSupply`, `previewWithdraw`, `previewCollect`, `previewUse` and `previewSwap` with pending-settlement indicators. They do not execute settlement or validate every execution predicate. To preview an actual action **and its resulting balances**, simulate Core `multicall(bytes[])` with the economic action first and getters after it. Each result is separately ABI-encoded. Do not prepend `settle` to an ordinary action preview: Regular actions already attempt one source cursor step; Linked provider actions attempt one step per Tick, in canonical order.

#### Supply and preview the resulting balance

```ts
// Choose minOwnershipOut from the reviewed quote and user-approved slippage.
// Regular output is raw principal; Linked output is minted shares.
async function supplyAsset(tickId: bigint, assetAmount: bigint, linked: boolean, minOwnershipOut: bigint) {
  const tick = (await protocol.read.getTick([tickId])) as { asset: Address };
  await confirm(
    await walletClient.writeContract({
      account,
      address: tick.asset,
      abi: erc20Abi,
      functionName: "approve",
      args: [protocolAddress, assetAmount],
    }),
  );

  const deadline = (await publicClient.getBlock()).timestamp + 300n;
  const calls = [
    encodeFunctionData({
      abi,
      functionName: "supply",
      args: [tickId, assetAmount, linked, minOwnershipOut, deadline, zeroAddress],
    }),
    encodeFunctionData({ abi, functionName: "getEarnPosition", args: [account, tickId, linked] }),
    encodeFunctionData({ abi, functionName: "getTick", args: [tickId] }),
  ];
  const { result, request } = await publicClient.simulateContract({
    account,
    address: protocolAddress,
    abi,
    functionName: "multicall",
    args: [calls],
    blockTag: "pending",
  });
  const results = result as readonly Hex[];
  console.log(decodeFunctionResult({ abi, functionName: "supply", data: results[0] }));
  // The getters show resulting state.
  console.log(decodeFunctionResult({ abi, functionName: "getEarnPosition", data: results[1] }));
  console.log(decodeFunctionResult({ abi, functionName: "getTick", data: results[2] }));

  // Show the preview and obtain the user's approval before sending in a UI.
  return confirm(await walletClient.writeContract(request));
}
```

#### Use Asset and recover the confirmed position ID

`quoteUse(tickId, assetAmount)` returns Quote principal and full-term Asset Yield before approval. **Only Quote principal is locked on Use; Asset Yield is paid on Repay.** Full-term Yield is determined by the utilization curve, not a supplier-selected rate. Repay prorates the original Yield by both the repaid fraction of the original principal and the elapsed fraction of the term. The calculation uses at least one billable second and rounds up once to raw Asset units.

Choose an acceptable maximum Yield and a short deadline. This example accepts exactly the quoted Yield, so an increase before submission causes `Slippage`.

```ts
async function useAsset(tickId: bigint, assetAmount: bigint) {
  const tick = (await protocol.read.getTick([tickId])) as { quote: Address };
  const [quotePrincipal, maxFullTermYieldAsset] = (await protocol.read.quoteUse([tickId, assetAmount])) as readonly [
    bigint,
    bigint,
  ];
  await confirm(
    await walletClient.writeContract({
      account,
      address: tick.quote,
      abi: erc20Abi,
      functionName: "approve",
      args: [protocolAddress, quotePrincipal],
    }),
  );

  const deadline = (await publicClient.getBlock()).timestamp + 300n;
  const { result: simulatedPositionId, request } = await publicClient.simulateContract({
    account,
    address: protocolAddress,
    abi,
    functionName: "use",
    args: [tickId, assetAmount, maxFullTermYieldAsset, deadline, zeroAddress],
    blockTag: "pending",
  });
  console.log({ simulatedPositionId, quotePrincipal, maxFullTermYieldAsset, deadline });

  const receipt = await confirm(await walletClient.writeContract(request));
  const [opened] = parseEventLogs({
    abi,
    logs: receipt.logs.filter((log) => log.address.toLowerCase() === protocolAddress.toLowerCase()),
    eventName: "UseOpened",
  });
  if (!opened) throw new Error("UseOpened event missing from receipt");
  return (opened.args as { positionId: bigint }).positionId;
}
```

**Use the confirmed `UseOpened` event for the actual position ID.** A simulated ID can change if other transactions open positions first. For a `use + getPosition` preview, use `nextPositionId` from the same simulated state. Re-simulate after approvals or state changes, retain slippage bounds and deadlines, and check receipts before updating the UI. Repay Yield grows over time, so an exact simulated repayment cap may fail in a later block.

### Other actions

Follow the same **simulate → review → submit → receipt** flow. `referrer` is optional metadata; `zeroAddress` is valid and does not change fees or user rights.

| Method                                                                   | Approval                       | Key behavior                                                                                                                                               |
| ------------------------------------------------------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supply(tickId, amount, linked, minOwnershipOut, deadline, referrer)`    | Asset                          | Returns raw principal added (Regular) or shares minted (Linked).                                                                                           |
| `withdraw(tickId, amount, linked, minAssetOut, minQuoteOut, deadline)`   | None                           | Withdraws Regular raw principal or Linked shares. Returns actual Asset and Quote out, including vested Yield. Minimums protect immediate principal only.   |
| `collect(tickId, linked)`                                                | None                           | Returns actual Asset and Quote payouts; resets applicable vesting timestamp.                                                                               |
| `repay(positionId, assetAmount, maxYieldAsset)`                          | Asset repaid + gross Yield     | Returns `(assetPaid, quoteUnlocked)`. Asset amount must be positive and is capped at the remaining principal. The position owner can call before maturity. |
| `swap(tickId, assetAmount, maxQuoteIn, minAssetOut, deadline, referrer)` | Quote                          | Returns `(quoteIn, assetOut)`; gross Asset consumed minus raw Taker fee is actual Asset output. Maker fee is allocated by ownership domain.                |
| `close(positionId)`                                                      | None                           | Anyone may Close at or after maturity. No return value; detailed settlement is in `Closed` event.                                                          |
| `settle(tickId)`                                                         | None                           | Advances at most one cursor sequence (removed entry or mature position); does not drain the queue.                                                         |
| `flash(token, amount, data)`                                             | Repayment approval in callback | Borrow and repay amount plus 0.01% fee within one atomic transaction.                                                                                      |

For provider actions, Asset/Quote outputs and minimums follow the supplied directional Tick, even when Linked. Regular withdrawal's immediate Quote principal output is zero. Withdraw is permitted only when blockchain timestamp is **strictly later** than the applicable position's last Supply or Collect. Use `maxUint256` to withdraw complete Regular X36 principal or all provider shares. Fractional Available payout remains a funded claim. Zero minimums permit even a fully Resolving withdrawal; show that outcome before signing. `multicall` supports `withdraw + collect` and `settle + collect`. Resolved claims do not require another Withdraw.

Use `maxUint256` for full Repay. `maxYieldAsset` caps the gross Yield for this action. Each repayment unlocks `floor(lockedQuote * assetRepaid / remainingAsset)`, using both balances from before that action. A small repayment can unlock zero Quote. Full Repay unlocks the entire residual escrow. At maturity, Close settles only the remaining principal and Quote.

### Flash integration

A borrower contract implements `IYieldOrdersFlashCallback.onYieldOrdersFlash(token, amount, repayAmount, data)`. Authenticate the calling Core, execute authorized atomic operations, and approve Core to pull `repayAmount = amount + floor(amount/10000)` before returning. Flash transfer and repayment are exact. Only the borrowed token has bounded temporary backing credit; nested Flash and fee collection during Flash are rejected. Strict backing is checked after repayment and any failure reverts the entire transaction.

## Portfolio reads and event history

An indexer is **not required** to show current orders:

| Read                                                               | Purpose                                                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `getTick(tickId)`                                                  | Asset/Quote, duration, price, executable Available, raw Working, exact Available/Regular/Linked/Exit state and canonical shares.      |
| `getEarnPositions(owner, offset, limit)`                           | Page through typed `{tickId, linked}` provider references (Linked uses canonical direction 0).                                        |
| `getEarnPosition(owner, tickId, linked)`                           | Synchronized ownership, timestamp, one Regular leg or two canonical Linked legs with exact principal, Exit and claims.                |
| `getUsePositions(owner, offset, limit)`                            | Page through active Use position IDs.                                                                                                 |
| `getPosition(positionId)`                                          | User, Tick, remaining Asset and locked Quote, current gross Yield obligation, opening principal and Yield, opening time and maturity. |
| `lens.getPortfolio(owner, offset, limit)`                          | Bounded Earn and Use views together.                                                                                                  |
| `lens.getReference(pairId)`, `getMarket`, `getMarkets`, `getTicks` | Onchain market discovery.                                                                                                             |

Lens caps market queries at 64 levels per side, 16 markets and 256 total levels; portfolio pages contain up to 32 entries per category. Pin paginated reads to one block because positions can be removed and indices reordered. For a provider's collectible amounts use `lens.previewCollect(owner, tickId, linked)` or simulate actual Collect. Active principal is **Withdrawn**, not Collected. Exact wide X36 values are `{hi, lo}`; decode as `(hi << 256n) + lo`, and divide by `10n ** 36n` only when converting to whole raw units.

Partial Repay keeps the position ID, tick sequence, owner and maturity. It stays in `getUsePositions` and the Lens portfolio. `getPosition` returns the remaining `assetAmount` and `quotePrincipal`. `remainingYieldAsset` is the gross Yield to repay all remaining Asset at the read timestamp and is zero at or after maturity. `originalAssetAmount` and `fullTermYieldAsset` describe the opening rate.

`TermRepaid` includes the Asset principal repaid, Quote unlocked, settlement allocations and `remainingAssetPrincipal`. A zero remainder marks full Repay. Full Repay and Close remove the active position, after which `getPosition` reverts `NotFound`. For history, index `UseOpened`, `TermRepaid`, `Closed`, `Supplied`, `Withdrawn`, `Collected`, `Swapped` and `Flash`.

**Do not hide a supplier's claims just because displayed Active principal is zero.** Internal fractional principal or pending historical claims may still exist. Linked shares remain internal ownership units; display both underlying token balances. See the [EVM specification](https://github.com/yld-cx/yield-orders/blob/main/spec/ethereum.md).

## Fees and token compatibility

| Activity                   |                Immutable protocol fee |
| -------------------------- | ------------------------------------: |
| Repay                      | 1% of gross Asset Yield per repayment |
| Swap taker                 |                   0.1% of gross Asset |
| Regular Swap / Close maker |         0.1% of allocated gross Quote |
| Linked Swap / Close maker  |        0.01% of allocated gross Quote |
| Exit Close                 |         0.1% of allocated gross Quote |
| Flash                      |              0.01% of borrowed amount |

Fees floor to whole raw units. Close fee is determined at settlement, not frozen at Use. On Withdraw, funded unvested Yield attributable to withdrawn ownership accrues to protocol fees. There are no additional protocol fees on Repay principal, Quote refunds, Withdraw principal or Collect. Network gas fees are separate.

Transfers must deliver **at least the requested amount**. Use WETH rather than native ETH. Donations, positive rebases, and excess from transfer rounding are collectible as protocol surplus. Outgoing rounding is tolerated while user liabilities remain fully backed. Fee-on-transfer underpayments, negative rebases causing deficits, and reentrant callbacks are unsupported. Flash requires exact transfers. Permissionless market creation **does not certify token safety or compatibility**. The contract checks observable transfer amounts and tracked liabilities.

`tokenLiabilityX36(token)` exposes exact aggregate user liability; `tokenLiability(token)` is required whole-raw backing rounded up once per token. `collectProtocolFees(address token, uint256 amount)` is permissionless and sends only to immutable `FEE_TO`. Calculate positive collectible surplus offchain from token balance minus required backing. Zero requests and collection during Flash revert. Partial collection can leave room for transfer rounding. The protocol verifies treasury receipt and checks backing after transfer; unsafe stale/excessive requests revert atomically. No accrued-fee counter or admin rescue path.

## Troubleshooting

| Revert                              | Suggested response                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------------------- |
| `InsufficientLiquidity`             | Refresh Available liquidity or reduce the amount.                                   |
| `Slippage`                          | Re-quote and ask the user to review changed amounts.                                |
| `Expired`                           | Refresh the deadline and re-simulate.                                               |
| `Cooldown`                          | Wait until blockchain time is later than the last Supply or Collect.                |
| `InvalidState`                      | Refresh the position; it may be resolved, too early to Close, or too late to Repay. |
| `Unauthorized`                      | Repay using the position owner's wallet.                                            |
| `NotFound` / `AlreadyExists`        | Refresh market/position state; another transaction may have changed it.             |
| `InvalidInput` / `UnsupportedToken` | Check bounds, amounts, and token transfer compatibility.                            |

ERC-20 balance or allowance failures can also originate in the token contract. Preserve the user's limits when retrying.

## Periphery deployments

The [Resolver](deployments/resolver.json) and [Multiply](deployments/multiply.json) manifests pin the CreateX addresses and runtime hashes. Run `npm run test:periphery:fork:base` and the Ethereum and Robinhood equivalents before production. Use `YLD_CHECK_ONLY=true` with the deployment scripts for a read-only preflight. Deploy and verify on Base first, then roll out to the other supported chains and run `npm run sync:abi` in `product`.

## References and development

- [Lens and Grid tests](https://github.com/yld-cx/yield-orders/blob/main/protocol/ethereum/test/GridLens.ts) — bounded onchain discovery and previews.
- [Linked reference tests](https://github.com/yld-cx/yield-orders/blob/main/protocol/ethereum/test/LinkedReference.ts) — shared-share accounting.
- [Multicall integration tests](https://github.com/yld-cx/yield-orders/blob/main/protocol/ethereum/test/PreviewIntegration.ts) — simulations, decoding, approvals, and real transaction comparisons.
- [Protocol specification](https://github.com/yld-cx/yield-orders/blob/main/spec/protocol.md) and [EVM specification](https://github.com/yld-cx/yield-orders/blob/main/spec/ethereum.md) — exact rules and accounting.
- [Product specification](https://github.com/yld-cx/yield-orders/blob/main/spec/product.md) — UI terminology and behavior.
- [rounding vectors](https://github.com/yld-cx/yield-orders/blob/main/protocol/ethereum/vectors/golden.json) — raw-unit boundary cases, also exported as `@yld-cx/ethereum-protocol/vectors/golden.json`.

To develop or test the protocol itself, clone the repo and run from `protocol/ethereum`:

```sh
npm ci
npm run build
npm run typecheck
npm test
npm run size
npm run test:gas
npm run build:production
```
