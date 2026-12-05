import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
  type AbiParameter,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { ROUTE_VERSION, permit2Abi, swapNetwork } from "./config.ts";
import {
  isSwapSlippage,
  maximumSwapInput,
  minimumSwapOutput,
  same,
  SwapTradeType,
  type SwapInput,
  type SwapQuoteResult,
} from "./types.ts";

/** Plan exact onchain approvals from fresh RPC state, without approval APIs. */
export async function swapCalls(
  client: PublicClient,
  quote: SwapQuoteResult,
  owner: `0x${string}`,
  chainId: number,
  now = Date.now(),
  { exactPermit = false }: { exactPermit?: boolean } = {},
) {
  const network = swapNetwork(chainId);
  if (
    !network ||
    !same(quote.swapper, owner) ||
    quote.maximumAmountIn !== undefined ||
    quote.chainId !== chainId ||
    quote.expiresAt <= now ||
    !same(quote.transaction.to, network.router) ||
    quote.transaction.chainId !== chainId ||
    BigInt(quote.transaction.value) !== 0n
  )
    throw new Error("Swap changed or expired. Request a fresh quote.");
  const amount = BigInt(quote.amountIn);
  if (amount <= 0n || amount >= 2n ** 160n)
    throw new Error("Invalid swap amount");
  const [balance, allowance, [permitted, expiration]] = await client.multicall({
    allowFailure: false,
    contracts: [
      {
        address: quote.tokenIn,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [owner],
      },
      {
        address: quote.tokenIn,
        abi: erc20Abi,
        functionName: "allowance",
        args: [owner, network.permit2],
      },
      {
        address: network.permit2,
        abi: permit2Abi,
        functionName: "allowance",
        args: [owner, quote.tokenIn, quote.transaction.to],
      },
    ],
  });
  if (balance < amount) throw new Error("Check your available token balance");
  const calls: { to: `0x${string}`; data: `0x${string}`; value: bigint }[] = [];
  const approve = (value: bigint) => ({
    to: quote.tokenIn,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [network.permit2, value],
    }),
    value: 0n,
  });
  if (allowance < amount) {
    // Reset insufficient nonzero allowances for zero-first ERC-20 compatibility.
    if (allowance > 0n) calls.push(approve(0n));
    calls.push(approve(amount));
  }
  const permitExpiry = Math.ceil(quote.expiresAt / 1000);
  if (exactPermit || permitted < amount || expiration < permitExpiry) {
    const permit = exactPermit
      ? {
          to: network.permit2,
          value: "0",
          chainId,
          data: encodeFunctionData({
            abi: permit2Abi,
            functionName: "approve",
            args: [quote.tokenIn, network.router, amount, permitExpiry],
          }),
        }
      : quote.permitTransaction;
    if (!permit)
      throw new Error("Permit2 allowance changed. Request a fresh quote.");
    if (
      !same(permit.to, network.permit2) ||
      permit.chainId !== chainId ||
      BigInt(permit.value) !== 0n
    )
      throw new Error("Unsafe Permit2 authorization");
    calls.push({ to: permit.to, data: permit.data, value: 0n });
  }
  calls.push({
    to: quote.transaction.to,
    data: quote.transaction.data,
    value: 0n,
  });
  return calls;
}
const routerAbi = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
]);
const v2Swap = parseAbiParameters(
  "address recipient, uint256 amountIn, uint256 minimumOut, address[] path, bool payerIsUser, uint256[] minHopPriceX36",
);
const v3Swap = parseAbiParameters(
  "address recipient, uint256 amountIn, uint256 minimumOut, bytes path, bool payerIsUser, uint256[] minHopPriceX36",
);
const senderRecipient = "0x0000000000000000000000000000000000000001";
const v4Swap = parseAbiParameters("bytes actions, bytes[] inputs");
const v4Single = parseAbiParameters(
  "((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, uint256 minHopPriceX36, bytes hookData) swap",
);
const v4Path = parseAbiParameters(
  "(address currencyIn, (address intermediateCurrency, uint24 fee, int24 tickSpacing, address hooks, bytes hookData)[] path, uint256[] minHopPriceX36, uint128 amountIn, uint128 amountOutMinimum) swap",
);
const v4SingleOutput = parseAbiParameters(
  "((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 amountOut, uint128 amountInMaximum, uint256 minHopPriceX36, bytes hookData) swap",
);
const v4PathOutput = parseAbiParameters(
  "(address currencyOut, (address intermediateCurrency, uint24 fee, int24 tickSpacing, address hooks, bytes hookData)[] path, uint256[] minHopPriceX36, uint128 amountOut, uint128 amountInMaximum) swap",
);
const currencyAndAmount = parseAbiParameters(
  "address currency, uint256 amount",
);
const settle = parseAbiParameters(
  "address currency, uint256 amount, bool payerIsUser",
);
const take = parseAbiParameters(
  "address currency, address recipient, uint256 amount",
);
const routerCommand = {
  v3: "00",
  v3ExactOutput: "01",
  refund: "04",
  v2: "08",
  v2ExactOutput: "09",
  v4: "10",
} as const;
const v4Action = {
  single: "06",
  path: "07",
  singleOutput: "08",
  pathOutput: "09",
  settle: "0b",
  settleAll: "0c",
  take: "0e",
  takeAll: "0f",
} as const;
const maxRouteLegs = 4;
const openDelta = 0n;
const invalid = () => new Error("Unsupported or unsafe Universal Router swap");

/** Canonicalize the trading API's envelope and keep the requested deadline. */
export function capAgentSwapDeadline(
  quote: SwapQuoteResult,
  deadline: number,
): SwapQuoteResult {
  const { transaction } = quote;
  if (transaction.data.length > 8_194) throw invalid();
  const { args } = decodeFunctionData({
    abi: routerAbi,
    data: transaction.data,
  });
  const canonical = encodeFunctionData({
    abi: routerAbi,
    functionName: "execute",
    args,
  });
  const data = transaction.data.toLowerCase();
  // The Trading API may append a 22-byte suffix tagged with ASCII "unix".
  if (
    !data.startsWith(canonical) ||
    (data !== canonical &&
      !/^756e6978[0-9a-f]{36}$/.test(data.slice(canonical.length)))
  )
    throw invalid();
  const [commands, inputs, quotedDeadline] = args;
  return {
    ...quote,
    transaction: {
      ...transaction,
      data: encodeFunctionData({
        abi: routerAbi,
        functionName: "execute",
        args: [
          commands,
          inputs,
          quotedDeadline < BigInt(deadline) ? quotedDeadline : BigInt(deadline),
        ],
      }),
    },
  };
}

function decodeCanonical<const Params extends readonly AbiParameter[]>(
  params: Params,
  data: Hex,
) {
  const decoded = decodeAbiParameters(params, data);
  if (
    encodeAbiParameters(params as readonly AbiParameter[], decoded) !==
    data.toLowerCase()
  )
    throw invalid();
  return decoded;
}

function walletRecipient(recipient: Address, wallet: Address) {
  return same(recipient, wallet) || same(recipient, senderRecipient);
}

function swapRecipient(recipient: Address, input: SwapInput) {
  return input.recipient && !same(input.recipient, input.swapper)
    ? same(recipient, input.recipient) && !same(recipient, senderRecipient)
    : walletRecipient(recipient, input.swapper);
}

function validateV4Pool(
  fee: number,
  tickSpacing: number,
  hook: Address,
  hookData: Hex,
) {
  if (
    (fee > 1_000_000 && fee !== 0x800000) ||
    tickSpacing < 1 ||
    tickSpacing > 32767 ||
    hookData.length > 2050 ||
    (same(hook, zeroAddress) && hookData !== "0x")
  )
    throw invalid();
}

function validateV4Swap(data: Hex, input: SwapInput) {
  const output = input.tradeType === SwapTradeType.ExactOutput;
  const [actions, args] = decodeCanonical(v4Swap, data);
  const steps = actions.slice(2).match(/../g) ?? [];
  const swaps = steps.slice(0, -2);
  if (
    steps.length !== args.length ||
    !swaps.length ||
    swaps.length > maxRouteLegs
  )
    throw invalid();
  let amount = 0n;
  let limit = 0n;
  let exactPermit = false;
  for (const [index, action] of swaps.entries()) {
    if (action === (output ? v4Action.singleOutput : v4Action.single)) {
      const [swap] = output
        ? decodeCanonical(v4SingleOutput, args[index])
        : decodeCanonical(v4Single, args[index]);
      const { currency0, currency1, fee, tickSpacing, hooks } = swap.poolKey;
      const specified = "amountOut" in swap ? swap.amountOut : swap.amountIn;
      const bound =
        "amountInMaximum" in swap
          ? swap.amountInMaximum
          : swap.amountOutMinimum;
      if (
        BigInt(currency0) >= BigInt(currency1) ||
        !same(swap.zeroForOne ? currency0 : currency1, input.tokenIn) ||
        !same(swap.zeroForOne ? currency1 : currency0, input.tokenOut) ||
        specified === openDelta ||
        (output && bound === 0n)
      )
        throw invalid();
      validateV4Pool(fee, tickSpacing, hooks, swap.hookData);
      amount += specified;
      limit += bound;
    } else if (action === (output ? v4Action.pathOutput : v4Action.path)) {
      const [swap] = output
        ? decodeCanonical(v4PathOutput, args[index])
        : decodeCanonical(v4Path, args[index]);
      const { path, minHopPriceX36 } = swap;
      const start = "currencyOut" in swap ? swap.currencyOut : swap.currencyIn;
      const specified = "amountOut" in swap ? swap.amountOut : swap.amountIn;
      const bound =
        "amountInMaximum" in swap
          ? swap.amountInMaximum
          : swap.amountOutMinimum;
      if (
        !same(start, output ? input.tokenOut : input.tokenIn) ||
        !path.length ||
        path.length > maxRouteLegs ||
        (minHopPriceX36.length && minHopPriceX36.length !== path.length) ||
        !same(
          output
            ? path[0].intermediateCurrency
            : path.at(-1)?.intermediateCurrency,
          output ? input.tokenIn : input.tokenOut,
        ) ||
        specified === openDelta ||
        (output && bound === 0n)
      )
        throw invalid();
      const currencies = new Set([start.toLowerCase(), zeroAddress]);
      for (const hop of path) {
        const currency = hop.intermediateCurrency.toLowerCase();
        if (currencies.has(currency)) throw invalid();
        currencies.add(currency);
        validateV4Pool(hop.fee, hop.tickSpacing, hop.hooks, hop.hookData);
      }
      amount += specified;
      limit += bound;
    } else throw invalid();
  }
  const settlement = args[swaps.length];
  const inputLimit = output ? limit : amount;
  switch (steps.at(-2)) {
    case v4Action.settleAll: {
      const [currency, maximum] = decodeCanonical(
        currencyAndAmount,
        settlement,
      );
      if (!same(currency, input.tokenIn) || maximum !== inputLimit)
        throw invalid();
      break;
    }
    case v4Action.settle: {
      const [currency, paid, payerIsUser] = decodeCanonical(settle, settlement);
      if (
        !same(currency, input.tokenIn) ||
        !payerIsUser ||
        (paid !== openDelta && (output || paid !== inputLimit))
      )
        throw invalid();
      exactPermit = paid === openDelta;
      break;
    }
    default:
      throw invalid();
  }
  const payout = args[swaps.length + 1];
  switch (steps.at(-1)) {
    case v4Action.takeAll: {
      const [currency, minimumTaken] = decodeCanonical(
        currencyAndAmount,
        payout,
      );
      if (
        !swapRecipient(senderRecipient, input) ||
        !same(currency, input.tokenOut) ||
        (output && minimumTaken > amount)
      )
        throw invalid();
      if (!output && minimumTaken > limit) limit = minimumTaken;
      break;
    }
    case v4Action.take: {
      const [currency, recipient, taken] = decodeCanonical(take, payout);
      if (
        !same(currency, input.tokenOut) ||
        !swapRecipient(recipient, input) ||
        taken !== openDelta
      )
        throw invalid();
      break;
    }
    default:
      throw invalid();
  }
  return { amount, minimum: limit, exactPermit };
}

function validateLegacySwap(command: string, data: Hex, input: SwapInput) {
  const v3 =
    command === routerCommand.v3 || command === routerCommand.v3ExactOutput;
  const [recipient, amount, minimum, path, payerIsUser, hopFloors] = v3
    ? decodeCanonical(v3Swap, data)
    : decodeCanonical(v2Swap, data);
  const hops =
    typeof path === "string" ? (path.length - 42) / 46 : path.length - 1;
  const currencies =
    typeof path === "string"
      ? [
          path.slice(0, 42),
          ...Array.from(
            { length: Math.floor(hops) },
            (_, i) => "0x" + path.slice(48 + i * 46, 88 + i * 46),
          ),
        ]
      : path;
  const first = currencies[0];
  const last = currencies.at(-1);
  if (
    !swapRecipient(recipient, input) ||
    !payerIsUser ||
    amount <= 0n ||
    minimum <= 0n ||
    !Number.isInteger(hops) ||
    hops < 1 ||
    hops > maxRouteLegs ||
    (hopFloors.length !== 0 && hopFloors.length !== hops) ||
    new Set(currencies.map((currency) => currency.toLowerCase())).size !==
      currencies.length ||
    currencies.some((currency) => same(currency, zeroAddress)) ||
    !same(first, v3 && input.tradeType ? input.tokenOut : input.tokenIn) ||
    !same(last, v3 && input.tradeType ? input.tokenIn : input.tokenOut)
  )
    throw invalid();
  return { amount, minimum, exactPermit: false };
}

/** Exact-input ERC-20 paths and splits whose legs pay and settle directly from/to the wallet. */
export function validateAgentSwap(
  quote: SwapQuoteResult,
  input: SwapInput & { deadline: number },
  minimumOut: bigint,
) {
  if (input.tradeType || quote.maximumAmountIn !== undefined) throw invalid();
  const { transaction } = quote;
  const estimatedOutput = BigInt(quote.estimatedAmountOut);
  const minimumOutput = BigInt(quote.minimumAmountOut);
  if (
    quote.chainId !== input.chainId ||
    quote.routeVersion !== ROUTE_VERSION ||
    !same(quote.swapper, input.swapper) ||
    same(input.tokenIn, zeroAddress) ||
    same(input.tokenOut, zeroAddress) ||
    same(input.tokenIn, input.tokenOut) ||
    !same(quote.tokenIn, input.tokenIn) ||
    !same(quote.tokenOut, input.tokenOut) ||
    quote.amountIn !== input.amount ||
    !isSwapSlippage(input.slippage) ||
    minimumOutput <= 0n ||
    minimumOutput < minimumOut ||
    minimumOutput > estimatedOutput ||
    minimumOutput < minimumSwapOutput(estimatedOutput, input.slippage) ||
    transaction.chainId !== input.chainId ||
    transaction.value !== "0" ||
    !same(transaction.to, swapNetwork(input.chainId)?.router ?? "") ||
    transaction.data.length > 8_194
  )
    throw invalid();

  const {
    args: [commands, inputs, deadline],
  } = decodeFunctionData({ abi: routerAbi, data: transaction.data });
  const legs = commands.slice(2).match(/../g) ?? [];
  const refund = legs.at(-1) === routerCommand.refund;
  if (refund) legs.pop();
  if (
    !legs.length ||
    legs.length > maxRouteLegs ||
    legs.length + Number(refund) !== inputs.length ||
    deadline !== BigInt(input.deadline) ||
    deadline <= BigInt(Math.floor(Date.now() / 1000)) ||
    encodeFunctionData({
      abi: routerAbi,
      functionName: "execute",
      args: [commands, inputs, deadline],
    }) !== transaction.data.toLowerCase()
  )
    throw invalid();
  if (refund) {
    const [currency, recipient, minimum] = decodeCanonical(
      take,
      inputs[legs.length],
    );
    if (
      !same(currency, zeroAddress) ||
      !walletRecipient(recipient, input.swapper) ||
      minimum !== 0n
    )
      throw invalid();
  }

  let amount = 0n;
  let minimum = 0n;
  let exactPermit = false;
  for (const [index, command] of legs.entries()) {
    if (
      command !== routerCommand.v2 &&
      command !== routerCommand.v3 &&
      command !== routerCommand.v4
    )
      throw invalid();
    const swap =
      command === routerCommand.v4
        ? validateV4Swap(inputs[index], input)
        : validateLegacySwap(command, inputs[index], input);
    amount += swap.amount;
    minimum += swap.minimum;
    exactPermit ||= swap.exactPermit;
  }
  if (amount !== BigInt(input.amount) || minimum < minimumOutput)
    throw invalid();
  if (
    legs.length === 1 &&
    legs[0] !== routerCommand.v4 &&
    minimum !== minimumOutput
  )
    throw invalid();
  // Open debt settlement is safe only with an exact Permit2 approval in this batch.
  return { exactPermit };
}

/** Validate a wallet-funded exact-output route and return the total spending limit. */
export function validateExactOutputSwap(
  quote: SwapQuoteResult,
  input: SwapInput & { deadline: number },
) {
  const { transaction } = quote;
  const output = BigInt(input.amount);
  const estimatedIn = BigInt(quote.amountIn);
  const maxInput = BigInt(quote.maximumAmountIn ?? 0);
  if (
    input.tradeType !== SwapTradeType.ExactOutput ||
    input.recipient !== undefined ||
    !same(quote.swapper, input.swapper) ||
    quote.chainId !== input.chainId ||
    quote.routeVersion !== ROUTE_VERSION ||
    !isSwapSlippage(input.slippage) ||
    !same(quote.tokenIn, input.tokenIn) ||
    !same(quote.tokenOut, input.tokenOut) ||
    same(input.tokenIn, input.tokenOut) ||
    same(input.tokenIn, zeroAddress) ||
    same(input.tokenOut, zeroAddress) ||
    output <= 0n ||
    BigInt(quote.estimatedAmountOut) !== output ||
    BigInt(quote.minimumAmountOut) !== output ||
    estimatedIn <= 0n ||
    maxInput < estimatedIn ||
    maxInput > maximumSwapInput(estimatedIn, input.slippage) ||
    maxInput >= 2n ** 160n ||
    transaction.chainId !== input.chainId ||
    transaction.value !== "0" ||
    !same(transaction.to, swapNetwork(input.chainId)?.router ?? "") ||
    transaction.data.length > 8_194
  )
    throw invalid();
  const { args } = decodeFunctionData({
    abi: routerAbi,
    data: transaction.data,
  });
  const [commands, inputs, deadline] = args;
  const legs = commands.slice(2).match(/../g) ?? [];
  if (
    !legs.length ||
    legs.length > maxRouteLegs ||
    legs.length !== inputs.length ||
    deadline !== BigInt(input.deadline) ||
    deadline <= BigInt(Math.floor(Date.now() / 1000)) ||
    encodeFunctionData({ abi: routerAbi, functionName: "execute", args }) !==
      transaction.data.toLowerCase()
  )
    throw invalid();
  let amountOut = 0n;
  let maximumIn = 0n;
  for (const [index, command] of legs.entries()) {
    if (
      command !== routerCommand.v2ExactOutput &&
      command !== routerCommand.v3ExactOutput &&
      command !== routerCommand.v4
    )
      throw invalid();
    const leg =
      command === routerCommand.v4
        ? validateV4Swap(inputs[index], input)
        : validateLegacySwap(command, inputs[index], input);
    amountOut += leg.amount;
    maximumIn += leg.minimum;
  }
  if (amountOut !== output || maximumIn !== maxInput) throw invalid();
  return maximumIn;
}
