import { formatUnits, type TransactionReceipt } from "viem";
import {
  getNetwork,
  MULTIPLY_TERM,
  type MultiplyClient,
  type MultiplyPlan,
} from "@yld-cx/sdk/ethereum";
import type { PreparedWalletAction } from "@/components/transactions/transaction-flow";
import { amountText, timestampText } from "@/lib/utils";
import { MULTIPLY_TEXT } from "./multiply-config";
import { formatMultiplyMoney } from "./multiply-format";
import type { MultiplyDisplayTokens } from "./multiply-position";

const text = MULTIPLY_TEXT.review;

export async function prepareMultiplyWalletAction(
  client: MultiplyClient,
  plan: MultiplyPlan,
  { quote, token }: MultiplyDisplayTokens,
  onReceipt: (receipt: TransactionReceipt) => void,
): Promise<PreparedWalletAction> {
  const { state, order, simulation } = plan;
  const isOpen = plan.kind === "open";
  const position = isOpen ? simulation.position : state.position;
  const positionAmount = isOpen ? plan.opening.amount : position.amount;
  const maturity = isOpen
    ? simulation.timestamp + MULTIPLY_TERM
    : state.maturity;
  const nativeCurrency = getNetwork(state.market.network).chain.nativeCurrency;
  const [gasPrice, submission] = await Promise.all([
    client.sdk.publicClient.getGasPrice().catch(() => undefined),
    client.prepareSubmission(plan),
  ]);
  const details: { label: string; value: string }[] = [
    {
      label: isOpen
        ? text.walletFunding
        : MULTIPLY_TEXT.position.recordedAmount,
      value: formatMultiplyMoney(positionAmount, quote.decimals),
    },
    {
      label: MULTIPLY_TEXT.position.size,
      value: formatMultiplyMoney(position.size, quote.decimals),
    },
  ];
  if (isOpen) {
    const asset = plan.opening.input.side === "pump" ? quote : token;
    details.push({
      label: text.estimatedYield,
      value: `${amountText(plan.opening.fullYield, asset.decimals)} ${asset.symbol}`,
    });
  } else {
    details.push({
      label: text.minimumReturn(quote.symbol),
      value: formatMultiplyMoney(order.minimumReturn, quote.decimals),
    });
  }
  if (maturity)
    details.push({
      label: isOpen ? text.estimatedMaturity : text.maturity,
      value: timestampText(maturity),
    });
  details.push({
    label: text.networkCosts,
    value:
      gasPrice === undefined
        ? text.gas(simulation.gas)
        : `${formatUnits(simulation.gas * gasPrice, nativeCurrency.decimals)} ${nativeCurrency.symbol}`,
  });
  return {
    ...submission,
    kind: "prepared-wallet",
    owner: state.owner,
    details,
    explanation: isOpen
      ? text.openExplanation
      : text.closeExplanation(quote.symbol),
    onReceipt,
  };
}
