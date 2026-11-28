import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  parseAbi,
  parseAbiParameters,
  type PublicClient,
} from "viem";
import { ROUTE_VERSION, permit2Abi, swapNetwork } from "./config.ts";
import {
  isSwapSlippage,
  minimumSwapOutput,
  same,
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
) {
  const network = swapNetwork(chainId);
  if (
    !network ||
    quote.mode !== "wallet-router" ||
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
  if (permitted < amount || expiration < Math.ceil(quote.expiresAt / 1000)) {
    const permit = quote.permitTransaction;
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

/** Validate exact-input ERC-20 routes before signing from an agent-owned wallet. */
export function validateAgentSwap(
  quote: SwapQuoteResult,
  input: SwapInput & { deadline: number },
  minimumOut: bigint,
) {
  const { transaction } = quote;
  const estimatedOutput = BigInt(quote.estimatedAmountOut);
  const minimumOutput = BigInt(quote.minimumAmountOut);
  const invalid = () =>
    new Error("Unsupported or unsafe Universal Router swap");
  if (
    quote.chainId !== input.chainId ||
    quote.routeVersion !== ROUTE_VERSION ||
    quote.mode !== input.mode ||
    !same(quote.tokenIn, input.tokenIn) ||
    !same(quote.tokenOut, input.tokenOut) ||
    quote.amountIn !== input.amount ||
    !isSwapSlippage(input.slippage) ||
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
  if (
    (commands !== "0x00" && commands !== "0x08") ||
    inputs.length !== 1 ||
    deadline !== BigInt(input.deadline) ||
    deadline <= BigInt(Math.floor(Date.now() / 1000)) ||
    encodeFunctionData({
      abi: routerAbi,
      functionName: "execute",
      args: [commands, inputs, deadline],
    }) !== transaction.data.toLowerCase()
  )
    throw invalid();

  const decoded =
    commands === "0x00"
      ? decodeAbiParameters(v3Swap, inputs[0])
      : decodeAbiParameters(v2Swap, inputs[0]);
  const [recipient, amount, minimum, path, payerIsUser, hopFloors] = decoded;
  const hops =
    typeof path === "string" ? (path.length - 42) / 46 : path.length - 1;
  const first = typeof path === "string" ? path.slice(0, 42) : path[0];
  const last = typeof path === "string" ? "0x" + path.slice(-40) : path.at(-1);
  const canonicalInput =
    commands === "0x00"
      ? encodeAbiParameters(
          v3Swap,
          decoded as ReturnType<typeof decodeAbiParameters<typeof v3Swap>>,
        )
      : encodeAbiParameters(
          v2Swap,
          decoded as ReturnType<typeof decodeAbiParameters<typeof v2Swap>>,
        );
  if (
    (!same(recipient, input.swapper) && !same(recipient, senderRecipient)) ||
    !payerIsUser ||
    amount !== BigInt(input.amount) ||
    minimum !== minimumOutput ||
    minimum <= 0n ||
    !Number.isInteger(hops) ||
    hops < 1 ||
    hops > 4 ||
    (hopFloors.length !== 0 && hopFloors.length !== hops) ||
    !same(first, input.tokenIn) ||
    !same(last, input.tokenOut) ||
    canonicalInput.toLowerCase() !== inputs[0].toLowerCase()
  )
    throw invalid();
}
