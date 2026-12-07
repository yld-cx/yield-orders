import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import {
  MULTIPLY_MODE,
  MULTIPLY_REFRESH_MS,
} from "@/components/multiply/multiply-config";
import { MultiplyPositionView } from "@/components/multiply/multiply-position";
import type { TransactionFlow } from "@/components/transactions/transaction-flow";

vi.mock("@/components/transactions/transaction-flow", () => ({
  TransactionFlow: ({
    disabled,
    label,
    triggerLabel,
  }: ComponentProps<typeof TransactionFlow>) => (
    <button disabled={disabled}>{triggerLabel ?? label}</button>
  ),
}));

const onchainClose = {
  mode: MULTIPLY_MODE.onchain,
  prepare: vi.fn(),
  returnAmount: 997_000n,
};

it.each([
  {
    close: onchainClose,
    label: "Onchain PnL",
    pnl: -3_000n,
    remainingToken: 999_999_999_999n,
    showsRemainingToken: false,
  },
  {
    close: { mode: MULTIPLY_MODE.simulation, close: vi.fn(), disabled: false },
    label: "Simulated PnL",
    pnl: -3_000n,
    remainingToken: 1_000_000_000_000n,
    showsRemainingToken: true,
  },
  {
    close: { ...onchainClose, returnAmount: undefined },
    label: "Onchain PnL unknown",
    pnl: undefined,
    remainingToken: undefined,
    showsRemainingToken: false,
  },
])(
  "shows the refresh countdown with $label",
  ({ close, label, pnl, remainingToken, showsRemainingToken }) => {
    const html = renderToStaticMarkup(
      <MultiplyPositionView
        network="base"
        position={{ amount: 1_000_000n, size: 2_000_000n, nonce: 1n }}
        tokens={{
          quote: { symbol: "USDC", decimals: 6 },
          token: { symbol: "WETH", decimals: 18 },
        }}
        maturity={604_800n}
        now={100}
        locked={false}
        valuation={{
          pnl,
          remainingToken,
          refreshing: false,
          unavailable: pnl === undefined,
          lastRefreshAt: 101_000 - MULTIPLY_REFRESH_MS,
        }}
        close={close}
      />,
    );
    expect(html).toContain(`>${label}</span> · Next refresh in 1s</p>`);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain(">~ $2</dd>");
    if (pnl !== undefined) expect(html).toContain("−$0.003");
    else expect(html).toContain("<button>Close</button>");
    expect(html).not.toContain("border-y");
    expect(html.includes("Remaining WETH")).toBe(showsRemainingToken);
  },
);
