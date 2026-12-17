import {
  concatHex,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  hashTypedData,
  isAddressEqual,
  keccak256,
  padHex,
  parseEventLogs,
  zeroAddress,
  zeroHash,
  type Address,
  type ContractFunctionArgs,
  type Hex,
  type WalletClient,
} from "viem";
import {
  BASIS_POINTS,
  MAX_PORTFOLIO_PAGE_SIZE,
  MAX_TRANSACTION_GAS,
  MAX_UINT256,
  TRANSACTION_DEFAULTS,
  UNIT,
} from "../constants.ts";
import {
  multicall,
  safeAbi,
  safeDeployment,
  type SafeCall,
} from "../safe/core.ts";
import {
  inspectPositionSafe,
  safeTxTypes,
  verifyPositionSafeDeployment,
} from "../safe/position.ts";
import { lensAbi, protocolAbi } from "./abi.ts";
import type { EthereumClient } from "./client.ts";
import { linkedCounterpart, tickIdFor, wideValue } from "./math.ts";
import { deploymentFor, getNetwork, type NetworkChainId } from "./networks.ts";
import { rangeAbi, rangeDeployments } from "./range.generated.ts";
import {
  allocateRange,
  deployRangeAccount,
  predictRangeAccount,
  rangeGrowth,
  MAX_RANGE_TICKS,
  type RangeAccount,
  type RangeAmounts,
  type RangeSelection,
} from "./range-math.ts";

export * from "./range-math.ts";
export { rangeAbi };

export const RANGE_ADDRESS = rangeDeployments.address as Address;
export const RangeAction = {
  Open: 0,
  Collect: 1,
  Close: 2,
  Recover: 3,
} as const;
export type RangeAction = (typeof RangeAction)[keyof typeof RangeAction];
export const RANGE_OPEN_LIMIT = MAX_RANGE_TICKS / 4;
const managementBatch = 16;
const clearancePage = 32;
const zeroAmounts = { asset: 0n, quote: 0n };
type ExecuteArgs = ContractFunctionArgs<
  typeof rangeAbi,
  "nonpayable",
  "execute"
>;
type Execution = ExecuteArgs[0];
type Step = ExecuteArgs[1][number];
type TickRead = Awaited<ReturnType<EthereumClient["getTick"]>>;
type EarnPosition = Awaited<ReturnType<EthereumClient["getEarnPosition"]>>;

export function rangeNetwork(chainId: NetworkChainId) {
  const config = rangeDeployments.chains[chainId];
  return {
    ...config,
    address: config.deploymentBlock == null ? null : RANGE_ADDRESS,
  };
}

function rangeContract(sdk: EthereumClient, key: RangeAccount) {
  const { address, runtimeCodeHash } = rangeNetwork(key.market.chainId);
  if (!address || sdk.chainId !== key.market.chainId)
    throw new Error("Range is unavailable on this network");
  return { address, runtimeCodeHash, abi: rangeAbi } as const;
}

export async function verifyRangeDeployment(
  sdk: EthereumClient,
  key: RangeAccount,
  blockNumber?: bigint,
) {
  const contract = rangeContract(sdk, key);
  const lens = deploymentFor(getNetwork(key.market.network).id);
  const [code, core, lensCode] = await Promise.all([
    sdk.publicClient.getCode({ address: contract.address, blockNumber }),
    sdk.publicClient.readContract({
      ...contract,
      functionName: "YLD",
      blockNumber,
    }),
    sdk.publicClient.getCode({ address: sdk.lens, blockNumber }),
    sdk.verifyDeployment(),
    verifyPositionSafeDeployment(
      sdk.publicClient,
      key.market.chainId,
      blockNumber,
    ),
  ]);
  if (
    !code ||
    keccak256(code) !== contract.runtimeCodeHash ||
    !isAddressEqual(core, sdk.address)
  )
    throw new Error("Unexpected YieldRange deployment");
  if (!lensCode || keccak256(lensCode) !== lens.lensRuntimeCodeHash)
    throw new Error("Unexpected Yield Orders Lens deployment");
  return contract;
}

function denominations(
  left: bigint,
  right: bigint,
  inverse: boolean,
): RangeAmounts {
  return inverse
    ? { asset: right, quote: left }
    : { asset: left, quote: right };
}

function add(a: RangeAmounts, b: RangeAmounts): RangeAmounts {
  return { asset: a.asset + b.asset, quote: a.quote + b.quote };
}

function hasFunds({ asset, quote }: RangeAmounts) {
  return asset > 0n || quote > 0n;
}

function fullClaim(position: EarnPosition, index: number) {
  const leg = position.legs[index];
  return (
    (wideValue(leg.exitClaimsX36.asset) +
      wideValue(leg.exitClaimsX36.yield) +
      wideValue(position.legs[1 - index].exitClaimsX36.quote) +
      wideValue(leg.outstandingYield) +
      leg.vestedCredit) /
    UNIT
  );
}

function available(tick: TickRead, principal: bigint) {
  const total = tick.regularPrincipalX36 + tick.linkedPrincipalX36;
  return total === 0n ? 0n : (principal * tick.availableX36) / total;
}

function marketHash({ pairId, asset, quote }: RangeAccount["market"]) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "address" }],
      [pairId, asset, quote],
    ),
  );
}

export const RangeStatus = {
  Empty: "empty",
  Active: "active",
  Closing: "closing",
  Exiting: "exiting",
  Recoverable: "recoverable",
  Unsupported: "unsupported",
} as const;

export async function readRangeState(
  sdk: EthereumClient,
  key: RangeAccount,
  blockNumber?: bigint,
) {
  const block = await sdk.publicClient.getBlock(
    blockNumber === undefined ? {} : { blockNumber },
  );
  const at = { blockNumber: block.number };
  const contract = await verifyRangeDeployment(sdk, key, block.number);
  const { owner, market } = key;
  const account = predictRangeAccount(key);
  const publicClient = sdk.publicClient;
  const core = { address: sdk.address, abi: protocolAbi, ...at } as const;
  const balance = (token: Address) =>
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account],
      ...at,
    });
  const [
    [assetAmount, quoteAmount, initialValue, timestamp, openNonce],
    storedMarket,
    managedNonce,
    proof,
    configuration,
    asset,
    quote,
    uses,
  ] = await Promise.all([
    publicClient.readContract({
      ...contract,
      functionName: "positions",
      args: [account],
      ...at,
    }),
    publicClient.readContract({
      ...contract,
      functionName: "markets",
      args: [account],
      ...at,
    }),
    publicClient.readContract({
      ...contract,
      functionName: "analyticsNonce",
      args: [account],
      ...at,
    }),
    publicClient.readContract({
      ...contract,
      functionName: "clearance",
      args: [account],
      ...at,
    }),
    inspectPositionSafe(publicClient, account, owner, block.number),
    balance(market.asset),
    balance(market.quote),
    publicClient.readContract({
      ...core,
      functionName: "getUsePositions",
      args: [account, 0n, 1n],
    }),
  ]);
  const expectedMarket = marketHash(market);
  const mismatch =
    (openNonce === 0n
      ? storedMarket !== zeroHash
      : storedMarket !== expectedMarket) || openNonce > configuration.nonce;
  let foreign = mismatch || uses.length !== 0;
  let referenceCount = 0;
  const balances = { asset, quote };
  const inverse = market.sellDirection === 1;
  const lens = { address: sdk.lens, abi: lensAbi, ...at } as const;
  const batchOptions = {
    ...at,
    multicallAddress: multicall,
    allowFailure: false,
  } as const;
  const tickCall = (id: bigint) =>
    ({
      ...core,
      functionName: "getTick",
      args: [id],
    }) as const;
  const readPool = (
    { id, tick, opposite }: { id: bigint; tick: TickRead; opposite: bigint },
    position: EarnPosition,
    preview: readonly [bigint, bigint, boolean],
    oppositeTick: TickRead,
  ) => {
    const [first, second] = position.legs;
    if (
      position.legs.length !== 2 ||
      first.tickId !== id ||
      second.tickId !== opposite
    )
      throw new Error("Unexpected linked provider reference");
    const ticks = [tick, oppositeTick] as const;
    const principalX36 = denominations(
      first.principalX36,
      second.principalX36,
      inverse,
    );
    const pendingX36 = denominations(
      first.exitPrincipalX36,
      second.exitPrincipalX36,
      inverse,
    );
    const collectible = denominations(preview[0], preview[1], inverse);
    const full = denominations(
      fullClaim(position, 0),
      fullClaim(position, 1),
      inverse,
    );
    const rows = position.legs.map((leg, index) => {
      const tick = ticks[index];
      const isAsset = tick.direction === market.sellDirection;
      const availableX36 = available(tick, leg.principalX36);
      return {
        id: leg.tickId,
        tick,
        isAsset,
        availableX36,
        rentedX36: leg.principalX36 - availableX36,
        pendingX36: leg.exitPrincipalX36,
        collectible: isAsset ? collectible.asset : collectible.quote,
        fullClaim: isAsset ? full.asset : full.quote,
      };
    });
    return {
      id,
      priceTick: tick.priceTick,
      position,
      principalX36,
      pendingX36,
      rows,
      collectible,
      full,
      pendingSettlement: preview[2],
    };
  };
  const readPage = (offset: bigint) =>
    publicClient.readContract({
      ...core,
      functionName: "getEarnPositions",
      args: [account, offset, BigInt(MAX_PORTFOLIO_PAGE_SIZE)],
    });
  const pools = new Map<bigint, ReturnType<typeof readPool>>();
  for (;;) {
    const page = await readPage(BigInt(referenceCount));
    const linked = [
      ...new Set(page.filter((ref) => ref.linked).map((ref) => ref.tickId)),
    ];
    if (page.some((ref) => !ref.linked)) foreign = true;
    const unread = linked.filter((id) => !pools.has(id));
    if (unread.length) {
      const ticks = await publicClient.multicall({
        ...batchOptions,
        contracts: unread.map(tickCall),
      });
      const supported = unread.flatMap((id, index) => {
        const tick = ticks[index];
        if (tick.pairId !== market.pairId || tick.direction !== 0) {
          foreign = true;
          return [];
        }
        const opposite = linkedCounterpart(market.pairId, 0, tick.priceTick);
        return [{ id, tick, opposite: opposite.id }];
      });
      if (supported.length) {
        const [positions, previews, oppositeTicks] = await Promise.all([
          publicClient.multicall({
            ...batchOptions,
            contracts: supported.map(
              ({ id }) =>
                ({
                  ...core,
                  functionName: "getEarnPosition",
                  args: [account, id, true],
                }) as const,
            ),
          }),
          publicClient.multicall({
            ...batchOptions,
            contracts: supported.map(
              ({ id }) =>
                ({
                  ...lens,
                  functionName: "previewCollect",
                  args: [account, id, true],
                }) as const,
            ),
          }),
          publicClient.multicall({
            ...batchOptions,
            contracts: supported.map(({ opposite }) => tickCall(opposite)),
          }),
        ]);
        for (const [index, entry] of supported.entries()) {
          pools.set(
            entry.id,
            readPool(
              entry,
              positions[index],
              previews[index],
              oppositeTicks[index],
            ),
          );
        }
      }
    }
    referenceCount += page.length;
    if (page.length < MAX_PORTFOLIO_PAGE_SIZE) break;
  }

  const ordered = [...pools.values()].sort((a, b) => a.priceTick - b.priceTick);
  const active = ordered.filter((pool) => pool.position.shares > 0n);
  const external =
    foreign ||
    (active.length > 0 &&
      (openNonce === 0n ||
        (managedNonce !== MAX_UINT256 &&
          managedNonce !== configuration.nonce)));
  const principalX36 = active.reduce(
    (total, pool) => add(total, pool.principalX36),
    zeroAmounts,
  );
  const availableX36 = active.reduce(
    (total, pool) =>
      pool.rows.reduce(
        (sum, row) =>
          add(
            sum,
            row.isAsset
              ? { asset: row.availableX36, quote: 0n }
              : { asset: 0n, quote: row.availableX36 },
          ),
        total,
      ),
    zeroAmounts,
  );
  const rentedX36 = {
    asset: principalX36.asset - availableX36.asset,
    quote: principalX36.quote - availableX36.quote,
  };
  const pendingX36 = ordered.reduce(
    (total, pool) => add(total, pool.pendingX36),
    zeroAmounts,
  );
  const collectible = ordered.reduce(
    (total, pool) => add(total, pool.collectible),
    zeroAmounts,
  );
  const full = ordered.reduce(
    (total, pool) => add(total, pool.full),
    zeroAmounts,
  );
  const unvested =
    full.asset > collectible.asset || full.quote > collectible.quote;
  const [proofNonce, proofOffset, proofMarket, complete] = proof;
  const currentProof =
    proofNonce === configuration.nonce && proofMarket === expectedMarket;
  const needsClearance =
    currentProof && complete
      ? false
      : BigInt(referenceCount) - (currentProof ? proofOffset : 0n) >=
        BigInt(clearancePage);
  const residualApprovals =
    configuration.deployed &&
    !foreign &&
    active.length === 0 &&
    !hasFunds(pendingX36) &&
    !unvested &&
    (
      await Promise.all(
        [market.asset, market.quote].flatMap((address) =>
          [contract.address, sdk.address].map((spender) =>
            publicClient.readContract({
              address,
              abi: erc20Abi,
              functionName: "allowance",
              args: [account, spender],
              ...at,
            }),
          ),
        ),
      )
    ).some((amount) => amount !== 0n);
  const state = mismatch
    ? RangeStatus.Unsupported
    : active.length > 0
      ? managedNonce === MAX_UINT256
        ? RangeStatus.Closing
        : RangeStatus.Active
      : hasFunds(pendingX36) || unvested
        ? RangeStatus.Exiting
        : foreign
          ? RangeStatus.Unsupported
          : hasFunds(collectible) ||
              hasFunds(balances) ||
              openNonce !== 0n ||
              residualApprovals ||
              needsClearance
            ? RangeStatus.Recoverable
            : RangeStatus.Empty;

  const canCollect = !mismatch && ordered.some(canCollectPool);
  const canClose =
    !mismatch &&
    active.length > 0 &&
    active.every((pool) => block.timestamp > pool.position.timestamp);
  return {
    ...configuration,
    block,
    key,
    account,
    state,
    external,
    balances,
    residualApprovals,
    needsClearance,
    ordered,
    active,
    principalX36,
    availableX36,
    rentedX36,
    pendingX36,
    collectible,
    full,
    canCollect,
    canClose,
    metadata: {
      assetAmount,
      quoteAmount,
      initialValue,
      timestamp,
      nonce: openNonce,
    },
    rangeYield:
      state === RangeStatus.Active &&
      !external &&
      openNonce !== 0n &&
      configuration.nonce === managedNonce
        ? rangeGrowth(market, active, initialValue)
        : null,
  };
}

export type RangeState = Awaited<ReturnType<typeof readRangeState>>;

export function canRecoverRange(state: RangeState) {
  return state.state === RangeStatus.Recoverable;
}

function call(to: Address, data: Hex): SafeCall {
  return { to, value: 0n, data };
}

function approve(token: Address, spender: Address, amount: bigint) {
  return call(
    token,
    encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, amount],
    }),
  );
}

function minimum(value: bigint, tolerance: bigint) {
  if (value === 0n) return 0n;
  // Round the minimum up so a one-unit principal output stays protected.
  return (
    (value * (BASIS_POINTS - tolerance) + BASIS_POINTS - 1n) / BASIS_POINTS
  );
}

export function authorizeRange(
  chainId: number,
  address: Address,
  order: Execution,
  steps: readonly Step[],
  data: Hex,
) {
  const typedData = {
    domain: { chainId, verifyingContract: order.account },
    primaryType: "SafeTx",
    types: safeTxTypes,
    message: {
      to: safeDeployment.multiSend,
      value: 0n,
      data,
      operation: 1,
      safeTxGas: 0n,
      baseGas: 0n,
      gasPrice: 0n,
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
      nonce: order.nonce,
    },
  } as const;
  const approvedHash = hashTypedData(typedData);
  const approval = call(
    order.account,
    encodeFunctionData({
      abi: safeAbi,
      functionName: "approveHash",
      args: [approvedHash],
    }),
  );
  const execute = (signature: Hex) =>
    call(
      address,
      encodeFunctionData({
        abi: rangeAbi,
        functionName: "execute",
        args: [order, steps, signature],
      }),
    );
  const approved = execute(
    concatHex([padHex(order.owner, { size: 32 }), zeroHash, "0x01"]),
  );
  return {
    approved,
    approval,
    sign: async (wallet: WalletClient) =>
      execute(
        await wallet.signTypedData({ ...typedData, account: order.owner }),
      ),
  };
}

function canCollectPool(pool: {
  collectible: RangeAmounts;
  pendingSettlement: boolean;
  pendingX36: RangeAmounts;
  rows: readonly { rentedX36: bigint }[];
}) {
  return (
    hasFunds(pool.collectible) ||
    (pool.pendingSettlement &&
      (hasFunds(pool.pendingX36) ||
        pool.rows.some((row) => row.rentedX36 > 0n)))
  );
}

function actionsFor(state: RangeState, kind: RangeAction) {
  const closing = kind === RangeAction.Close;
  const eligible = closing
    ? state.active
    : state.ordered.filter(canCollectPool).slice(0, managementBatch);
  return eligible.map((pool): Step => ({
    direction: 0,
    priceTick: pool.priceTick,
    amount: 0n,
    minAssetOut: 0n,
    minQuoteOut: 0n,
    settleOnly: !closing && !hasFunds(pool.collectible),
  }));
}

function isGasLimitError(error: unknown) {
  for (
    let cause = error, depth = 0;
    cause instanceof Error && depth < 12;
    cause = cause.cause, depth++
  ) {
    if (
      cause.name === "IntrinsicGasTooHighError" ||
      /out of gas|intrinsic gas too high|gas limit reached|gas required exceeds allowance|exceeds?.*(?:gas limit|gas cap)|(?:gas limit|gas cap|block gas).*exceeded/i.test(
        cause.message,
      )
    )
      return true;
  }
  return false;
}

async function fitManagementBatch<T>(
  steps: readonly Step[],
  simulate: (steps: readonly Step[]) => Promise<T>,
) {
  for (
    let batch = steps;
    ;
    batch = batch.slice(0, Math.ceil(batch.length / 2))
  ) {
    try {
      return await simulate(batch);
    } catch (error) {
      if (batch.length <= 1 || !isGasLimitError(error)) throw error;
    }
  }
}

export class RangeClient {
  constructor(
    readonly sdk: EthereumClient,
    readonly key: RangeAccount,
  ) {}

  read(blockNumber?: bigint) {
    return readRangeState(this.sdk, this.key, blockNumber);
  }

  private async preparation(
    state: RangeState,
    order: Execution,
    address: Address,
  ) {
    const calls: SafeCall[] = state.deployed
      ? []
      : [deployRangeAccount(state.key)];
    if (order.kind !== RangeAction.Open) return calls;
    const client = this.sdk.publicClient;
    for (const [token, amount] of [
      [order.asset, order.assetAmount],
      [order.quote, order.quoteAmount],
    ] as const) {
      if (amount === 0n) continue;
      const read = {
        address: token,
        abi: erc20Abi,
        blockNumber: state.block.number,
      } as const;
      const [balance, allowance] = await Promise.all([
        client.readContract({
          ...read,
          functionName: "balanceOf",
          args: [order.owner],
        }),
        client.readContract({
          ...read,
          functionName: "allowance",
          args: [order.owner, address],
        }),
      ]);
      if (balance < amount) throw new Error("Insufficient wallet balance");
      if (allowance === amount) continue;
      if (allowance !== 0n) calls.push(approve(token, address, 0n));
      calls.push(approve(token, address, amount));
    }
    return calls;
  }

  private async prepareBatch(
    state: RangeState,
    order: Execution,
    steps: readonly Step[],
  ) {
    const contract = rangeContract(this.sdk, state.key);
    const publicClient = this.sdk.publicClient;
    const verifyOnly =
      order.kind === RangeAction.Recover &&
      steps.length === 0 &&
      !hasFunds(state.balances) &&
      !state.residualApprovals;
    if (verifyOnly) {
      const verify = call(
        contract.address,
        encodeFunctionData({
          abi: rangeAbi,
          functionName: "verifyClearance",
          args: [order],
        }),
      );
      const gas = await publicClient.estimateGas({
        ...verify,
        account: order.owner,
      });
      return {
        gas,
        payout: zeroAmounts,
        steps,
        logs: [],
        calls: async () => [verify],
        requiresBatch: false,
        revalidate: async () => {
          await publicClient.call({ ...verify, account: order.owner });
        },
      };
    }

    const [data, preparation, code] = await Promise.all([
      publicClient.readContract({
        ...contract,
        functionName: "safeData",
        args: [order, steps],
        blockNumber: state.block.number,
      }),
      this.preparation(state, order, contract.address),
      publicClient.getCode({
        address: order.owner,
        blockNumber: state.block.number,
      }),
    ]);
    const authorization = authorizeRange(
      state.key.market.chainId,
      contract.address,
      order,
      steps,
      data,
    );
    const simulate = async (
      before: readonly SafeCall[],
      block: RangeState["block"],
    ) => {
      const limit =
        block.gasLimit < MAX_TRANSACTION_GAS
          ? block.gasLimit
          : MAX_TRANSACTION_GAS;
      const { results } = await publicClient.simulateCalls({
        account: order.owner,
        blockNumber: block.number,
        validation: false,
        calls: [
          ...before,
          authorization.approval,
          { ...authorization.approved, gas: limit },
        ],
      });
      const result = results.at(-1);
      const gas = results.reduce(
        (total, entry) =>
          total +
          ("maxUsedGas" in entry && typeof entry.maxUsedGas === "bigint"
            ? entry.maxUsedGas
            : entry.gasUsed),
        0n,
      );
      // The simulated executor includes Safe dispatch; an atomic wallet batch may also include preparation.
      // Safe wraps failed MultiSend calls in GS013. A gas-starved call can leave
      // the proxy, singleton, MultiSend and target with their EIP-150 reserves.
      const exhausted =
        result?.status === "failure" &&
        (result.gasUsed >= limit ||
          (result.gasUsed >= (limit * 63n ** 4n) / 64n ** 4n &&
            result.error?.message.includes("GS013")));
      if (gas > limit || exhausted)
        throw new Error(
          "Range transaction exceeds the gas limit. Reduce the number of ticks.",
        );
      for (const entry of results) {
        if (entry.status === "failure")
          throw entry.error ?? new Error("Range simulation failed");
      }
      if (!result || result.status !== "success")
        throw new Error("Range simulation returned no result");
      const [asset, quote] = decodeFunctionResult({
        abi: rangeAbi,
        functionName: "execute",
        data: result.data,
      });
      return { gas, payout: { asset, quote }, logs: result.logs ?? [] };
    };

    const simulation = await simulate(preparation, state.block);
    const contractOwner = !!code && code !== "0x";
    async function freshPreparation() {
      const latest = await publicClient.getBlock();
      if (latest.timestamp >= order.deadline)
        throw new Error("Range quote expired. Review it again.");
      const wallet = await inspectPositionSafe(
        publicClient,
        order.account,
        order.owner,
        latest.number,
      );
      if (wallet.nonce !== order.nonce)
        throw new Error("Position Account changed. Refresh and review.");
      return { ...state, block: latest, ...wallet };
    }
    return {
      ...simulation,
      steps,
      requiresBatch: preparation.length > 0 || contractOwner,
      revalidate: async () => {
        const latest = await freshPreparation();
        await simulate(
          await this.preparation(latest, order, contract.address),
          latest.block,
        );
      },
      calls: async (wallet: WalletClient, atomic: boolean) => {
        const prep = await this.preparation(
          await freshPreparation(),
          order,
          contract.address,
        );
        return atomic || contractOwner
          ? [...prep, authorization.approval, authorization.approved]
          : [...prep, await authorization.sign(wallet)];
      },
    };
  }

  async prepareOpenRange(
    selections: readonly RangeSelection[],
    amounts: RangeAmounts,
  ) {
    const state = await this.read();
    if (state.state !== RangeStatus.Empty)
      throw new Error("Select an empty Position ID");
    const { market } = state.key;
    const { allocations, initialValue } = allocateRange(
      market,
      selections,
      amounts,
    );
    if (allocations.length > RANGE_OPEN_LIMIT)
      throw new Error(`Open up to ${RANGE_OPEN_LIMIT} ticks in one Range`);
    const order = {
      ...this.execution(state, RangeAction.Open),
      assetAmount: amounts.asset,
      quoteAmount: amounts.quote,
      initialValue,
    };
    const steps = allocations.map(({ direction, priceTick, amount }): Step => ({
      direction,
      priceTick,
      amount,
      minAssetOut: 1n,
      minQuoteOut: 0n,
      settleOnly: false,
    }));
    const prepare = async (batch: readonly Step[]) => {
      try {
        return await this.prepareBatch(state, order, batch);
      } catch (error) {
        if (!isGasLimitError(error)) throw error;
        throw new Error(
          "Opening this Range exceeds the gas limit. Select fewer ticks.",
          { cause: error },
        );
      }
    };
    const preview = await prepare(steps);
    const logs = parseEventLogs({
      abi: protocolAbi,
      eventName: "Supplied",
      logs: preview.logs,
    });
    const ownership = new Map(
      logs
        .filter(
          ({ address, args }) =>
            isAddressEqual(address, this.sdk.address) &&
            isAddressEqual(args.owner, state.account) &&
            args.linked,
        )
        .map(({ args }) => [args.tickId, args.ownershipOut]),
    );
    const protectedSteps = steps.map((step, index) => {
      const shares = ownership.get(allocations[index].id);
      if (shares === undefined || shares === 0n)
        throw new Error("Could not verify linked ownership output");
      return {
        ...step,
        minAssetOut: minimum(shares, BigInt(TRANSACTION_DEFAULTS.toleranceBps)),
      };
    });
    return {
      ...(await prepare(protectedSteps)),
      allocations,
      initialValue,
    };
  }

  async prepareCollectRange() {
    const state = await this.read();
    if (!state.canCollect)
      throw new Error("No settlement or collection is currently available");
    return this.prepareCollection(state, RangeAction.Collect);
  }

  async prepareCloseRange() {
    const state = await this.read();
    if (!state.canClose)
      throw new Error(
        "Wait for the next block after providing or collecting before closing",
      );
    const order = this.execution(state, RangeAction.Close);
    const all = actionsFor(state, RangeAction.Close);
    return fitManagementBatch(all.slice(0, MAX_RANGE_TICKS), async (steps) => ({
      ...(await this.prepareClosing(state, order, steps)),
      remainingPools: all.length - steps.length,
    }));
  }

  private async prepareClosing(
    state: RangeState,
    order: Execution,
    steps: readonly Step[],
  ) {
    const preview = await this.prepareBatch(state, order, steps);
    const logs = parseEventLogs({
      abi: protocolAbi,
      eventName: "Withdrawn",
      logs: preview.logs,
    });
    const byId = new Map(
      logs
        .filter(
          ({ address, args }) =>
            isAddressEqual(address, this.sdk.address) &&
            isAddressEqual(args.owner, state.account) &&
            args.linked,
        )
        .map(({ args }) => [args.tickId, args]),
    );
    const inverse = state.key.market.sellDirection === 1;
    let immediate = zeroAmounts;
    let pendingX36 = zeroAmounts;
    let rent = zeroAmounts;
    let forfeitedX36 = zeroAmounts;
    const tolerance = BigInt(TRANSACTION_DEFAULTS.toleranceBps);
    const protectedSteps = steps.map((step) => {
      const entry = byId.get(tickIdFor(order.pairId, 0, step.priceTick));
      if (!entry) throw new Error("Could not verify linked withdrawal outputs");
      const asset = (entry.assetPrincipalX36 - entry.assetExitX36) / UNIT;
      const quote = (entry.quotePrincipalX36 - entry.quoteExitX36) / UNIT;
      immediate = add(immediate, denominations(asset, quote, inverse));
      rent = add(
        rent,
        denominations(entry.assetOut - asset, entry.quoteOut - quote, inverse),
      );
      pendingX36 = add(
        pendingX36,
        denominations(entry.assetExitX36, entry.quoteExitX36, inverse),
      );
      forfeitedX36 = add(
        forfeitedX36,
        denominations(
          wideValue(entry.assetForfeitedX36),
          wideValue(entry.quoteForfeitedX36),
          inverse,
        ),
      );
      return {
        ...step,
        minAssetOut: minimum(asset, tolerance),
        minQuoteOut: minimum(quote, tolerance),
      };
    });
    return {
      ...(await this.prepareBatch(state, order, protectedSteps)),
      immediate,
      pendingX36,
      rent,
      forfeitedX36,
    };
  }

  async prepareRecoverRange() {
    const state = await this.read();
    if (!canRecoverRange(state))
      throw new Error("This Position ID is not ready for recovery");
    return this.prepareCollection(state, RangeAction.Recover);
  }

  private async prepareCollection(
    state: RangeState,
    kind: typeof RangeAction.Collect | typeof RangeAction.Recover,
  ) {
    const order = this.execution(state, kind);
    return fitManagementBatch(actionsFor(state, kind), (steps) =>
      this.prepareCollectionBatch(state, order, steps),
    );
  }

  private async prepareCollectionBatch(
    state: RangeState,
    order: Execution,
    steps: readonly Step[],
  ) {
    const plan = await this.prepareBatch(state, order, steps);
    const events = parseEventLogs({
      abi: protocolAbi,
      eventName: "Collected",
      logs: plan.logs,
    });
    const paid = new Set(
      events
        .filter(
          ({ address, args }) =>
            isAddressEqual(address, this.sdk.address) &&
            isAddressEqual(args.owner, state.account) &&
            args.linked &&
            (args.assetOut > 0n || args.quoteOut > 0n),
        )
        .map(({ args }) => args.tickId),
    );
    const pools = new Map(state.ordered.map((pool) => [pool.priceTick, pool]));
    const worthwhile = steps.flatMap((step) => {
      const pool = pools.get(step.priceTick)!;
      if (step.settleOnly || paid.has(pool.id)) return [step];
      return pool.pendingSettlement ? [{ ...step, settleOnly: true }] : [];
    });
    if (
      worthwhile.every((step, index) => step === steps[index]) &&
      worthwhile.length === steps.length
    )
      return plan;
    if (order.kind === RangeAction.Collect && worthwhile.length === 0)
      throw new Error("No payout or settlement is currently available");
    return this.prepareBatch(state, order, worthwhile);
  }

  private execution(state: RangeState, kind: RangeAction): Execution {
    const { market, owner } = state.key;
    return {
      account: state.account,
      owner,
      pairId: market.pairId,
      asset: market.asset,
      quote: market.quote,
      nonce: state.nonce,
      kind,
      deadline: state.block.timestamp + TRANSACTION_DEFAULTS.deadlineSeconds,
      assetAmount: 0n,
      quoteAmount: 0n,
      initialValue: 0n,
    };
  }
}
