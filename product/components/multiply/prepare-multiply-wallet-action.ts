import type { TransactionReceipt } from "viem";
import {
  MULTIPLY_TERM,
  multiplySide,
  type MultiplyClient,
  type MultiplyPlan,
} from "@yld-cx/sdk/ethereum";
import type { PreparedWalletAction } from "@/components/transactions/transaction-flow";
import { amountText, timestampText } from "@/lib/utils";
import { withYieldSign, YIELD_SIGN } from "@/lib/yield";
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
  const { state } = plan;
  const isOpen = plan.kind === "open";
  const submission = await client.prepareSubmission(plan);
  const details: { label: string; value: string }[] = [];
  if (plan.kind !== "recover") {
    const position = isOpen ? plan.simulation.position : state.position;
    details.push(
      {
        label: MULTIPLY_TEXT.position.initialAmount,
        value: formatMultiplyMoney(position.amount, quote.decimals),
      },
      {
        label: MULTIPLY_TEXT.position.size,
        value: `~ ${formatMultiplyMoney(position.size, quote.decimals)}`,
      },
    );
  }
  if (isOpen) {
    const asset = plan.opening.input.side === multiplySide.pump ? quote : token;
    const fullYield = plan.opening.fullYield;
    details.push(
      { label: text.term, value: text.termDays },
      {
        label: text.termEnd,
        value: timestampText(plan.simulation.timestamp + MULTIPLY_TERM),
      },
      {
        label: text.fullTermYield,
        value: withYieldSign(
          fullYield,
          `${amountText(fullYield, asset.decimals)} ${asset.symbol}`,
          YIELD_SIGN.paid,
        ),
      },
    );
  } else {
    details.push({
      label: text.minimumReturn(quote.symbol),
      value: formatMultiplyMoney(
        plan.kind === "recover" ? plan.minimumReturn : plan.order.minimumReturn,
        quote.decimals,
      ),
    });
    if (plan.kind === "recover" && plan.directToken > 0n)
      details.push({
        label: MULTIPLY_TEXT.position.received(token.symbol),
        value: amountText(plan.directToken, token.decimals),
      });
    if (state.maturity)
      details.push({
        label: text.termEnd,
        value: timestampText(state.maturity),
      });
  }
  return {
    ...submission,
    kind: "prepared-wallet",
    owner: state.owner,
    details,
    explanation: isOpen
      ? text.openExplanation
      : plan.kind === "recover"
        ? text.recoveryExplanation
        : text.closeExplanation(quote.symbol),
    onReceipt,
  };
}
