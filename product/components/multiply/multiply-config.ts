import { QUERY_TIMING } from "@yld-cx/sdk";
import { MULTIPLY_DAYS } from "@yld-cx/sdk/ethereum";

export const MULTIPLY_REFRESH_MS = QUERY_TIMING.liveRefresh;
export const MULTIPLY_LIQUIDITY_REFRESH_MS = 60_000;
export const MULTIPLY_SELECTION_DELAY_MS = 750;
export const MULTIPLY_MIN_MULTIPLIER = 2;
export const MULTIPLY_DEFAULT_FUNDING = 1;
export const MULTIPLY_CUSTOM_FUNDING = 10;
export const MULTIPLY_FUNDING_PRESETS = [
  MULTIPLY_DEFAULT_FUNDING,
  5,
  MULTIPLY_CUSTOM_FUNDING,
] as const;
export const MULTIPLY_QUOTE_DECIMALS = 6;
export const MULTIPLY_OPENING_BUFFER_SECONDS = 10;
export const MULTIPLY_DEFAULT_SIDE = "pump";

export const MULTIPLY_DIRECTIONS = ["dump", "pump"] as const;
export const MULTIPLY_DIRECTION = {
  dump: {
    label: "Dump",
    intent: "ask",
    buttonLabel: "📉 Dump",
    buttonClass:
      "border border-rose-400/35 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25",
    textClass: "text-rose-300",
  },
  pump: {
    label: "Pump",
    intent: "bid",
    buttonLabel: "Pump 📈",
    buttonClass:
      "border border-emerald-400/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25",
    textClass: "text-emerald-300",
  },
} as const;

export const MULTIPLY_TEXT = {
  title: "Multiply",
  emptyValue: "—",
  market: {
    selectToken: (symbol: string) => `Select token, ${symbol}`,
    chooseToken: "Choose a token",
    description: "Choose the token for your Multiply play.",
    token: "Token",
    openYieldMarket: "Open Yield Market",
    loadingSymbol: "Loading token symbol",
    share: "Share",
    copied: "Copied",
    shareUnavailable: "Sharing unavailable",
    priceUnavailable: "Market price unavailable",
  },
  opening: {
    direction: "Multiply direction",
    fundingGroup: "Additional funding",
    customFunding: (symbol: string) => `Custom ${symbol} funding`,
    multiplier: "Multiplier",
    multiples: (value: number) => `${value}×`,
    maximum: (value: number) => `${value}× MAX`,
    capacityDescription: "Estimated from discovered rental liquidity.",
    loadingLiquidity: "Loading liquidity…",
    missingLiquidity: "Provide or Request liquidity",
    unknownLiquidity: "Unknown",
    targetSize: "Target size",
    simulation: "Simulation",
    onchain: "Onchain",
    simulationUnavailable: "Execution preview unavailable on this network",
    onchainUnavailable: "Multiply unavailable on this network",
    duration: `${MULTIPLY_DAYS} days to play 🕹️`,
  },
  position: {
    invalid:
      "The Position Account has rentals that need to be settled or matched to position metadata.",
    correctMetadata: "Confirm position metadata",
    recovery: "Recover the assets in your Position Account.",
    initialAmount: "Initial amount",
    size: "Position size",
    remaining: (symbol: string) => `Remaining ${symbol}`,
    received: (symbol: string) => `${symbol} returned to wallet`,
    timeRemaining: "Time remaining",
    matured: "Matured",
    settled: "Settled",
    pnl: "Simulated PnL",
    pnlUnavailable: "Simulated PnL temporarily unavailable",
    updatingPnl: "Updating simulated PnL…",
    refreshProgress: "Time until next PnL refresh",
    refreshCountdown: (seconds: number) => `Next refresh in ${seconds}s`,
    closeSimulation: "Close simulated position",
    close: "Close",
    closeValue: (value: string) => `Close · ${value}`,
    closeUnavailable: "Close unavailable",
    walletUnavailable: "Wallet unavailable",
    simulatedResult: "Simulated result",
    confirmedResult: "Confirmed result",
    finalAmount: "Final amount",
    returnedToWallet: "Returned to wallet",
    playAgain: "Play again",
  },
  review: {
    walletFunding: "Wallet funding",
    estimatedYield: "Estimated seven-day Yield",
    minimumReturn: (symbol: string) => `Minimum ${symbol} return`,
    estimatedMaturity: "Estimated maturity",
    maturity: "Maturity",
    networkCosts: "Estimated network costs",
    gas: (amount: bigint) => `${amount.toLocaleString()} gas`,
    openExplanation:
      "Close by repaying Asset and accrued Yield before maturity. At expiry, the rental settles and the Locked Quote goes to liquidity providers.",
    closeExplanation: (symbol: string) =>
      `Closing settles the rentals and returns the available ${symbol} to your wallet.`,
  },
} as const;
