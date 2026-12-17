import type { RangeMarket } from "@yld-cx/sdk/ethereum";
import {
  TransactionFlow,
  type PreparedWalletAction,
} from "@/components/transactions/transaction-flow";

export function RangeAction({
  label,
  market,
  disabled,
  prepare,
}: {
  label: string;
  market: RangeMarket;
  disabled?: boolean;
  prepare: () => Promise<PreparedWalletAction>;
}) {
  return (
    <TransactionFlow
      label={label}
      network={market.network}
      disabled={disabled}
      prepare={prepare}
      showNetworkGuard={false}
      triggerClassName="w-full"
    />
  );
}
