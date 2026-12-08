import { QUERY_TIMING } from "@yld-cx/sdk";
import { MULTIPLY_DAYS, multiplySide } from "@yld-cx/sdk/ethereum";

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
export const MULTIPLY_DEFAULT_SIDE = multiplySide.pump;

export const MULTIPLY_DIRECTIONS = [
  multiplySide.dump,
  multiplySide.pump,
] as const;
export const MULTIPLY_DIRECTION = {
  [multiplySide.dump]: {
    label: "Dump",
    intent: "ask",
    buttonLabel: "📉 Dump",
    buttonClass:
      "border border-rose-400/35 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25",
    textClass: "text-rose-300",
  },
  [multiplySide.pump]: {
    label: "Pump",
    intent: "bid",
    buttonLabel: "Pump 📈",
    buttonClass:
      "border border-emerald-400/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25",
    textClass: "text-emerald-300",
  },
} as const;

export const MULTIPLY_LIQUIDITY_STATUS = {
  loading: "loading",
  missing: "missing",
  unknown: "unknown",
  available: "available",
} as const;

export const MULTIPLY_MODE = {
  simulation: "simulation",
  onchain: "onchain",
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
    downloadScreenshot: "Download screenshot",
    screenshotUnavailable: "Screenshot unavailable",
    priceUnavailable: "Market price unavailable",
  },
  opening: {
    direction: "Multiply direction",
    fundingGroup: "Additional funding",
    customFunding: (symbol: string) => `Custom ${symbol} funding`,
    multiplier: "Multiplier",
    multiples: (value: number) => `${value}×`,
    maximum: (value: number) => `~ ${value}× MAX`,
    capacityDescription: "Estimated from discovered rental liquidity.",
    pumpCapacityDescription:
      "Estimated from available rentals and the collateral the swap can buy at the reference price.",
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
      "Settle the outstanding Position Account rentals to recover any remaining assets.",
    recovery: "Recover the assets in your Position Account.",
    recoverAssets: "Recover assets",
    initialAmount: "Initial amount",
    size: "Position size",
    remaining: (symbol: string) => `Remaining ${symbol}`,
    received: (symbol: string) => `${symbol} returned to wallet`,
    timeRemaining: "Time remaining",
    matured: "Matured",
    settled: "Settled",
    pnl: {
      [MULTIPLY_MODE.simulation]: {
        label: "Simulated PnL",
        unavailable: "Simulated PnL unknown",
        updating: "Updating simulated PnL…",
      },
      [MULTIPLY_MODE.onchain]: {
        label: "Onchain PnL",
        unavailable: "Onchain PnL unknown",
        updating: "Updating onchain PnL…",
      },
    },
    refreshProgress: "Time until next PnL refresh",
    refreshCountdown: (seconds: number) => `Next refresh in ${seconds}s`,
    closeSimulation: "Close simulated position",
    close: "Close",
    closeValue: (value: string) => `Close · ${value}`,
    walletUnavailable: "Wallet unavailable",
    simulatedResult: "Simulated result",
    confirmedResult: "Confirmed result",
    finalAmount: "Final amount",
    returnedToWallet: "Returned to wallet",
    playAgain: "Play again",
  },
  review: {
    term: "Term",
    termDays: `${MULTIPLY_DAYS} days`,
    termEnd: "Term end",
    fullTermYield: "Full-term Yield",
    minimumReturn: (symbol: string) => `Minimum ${symbol} return`,
    openExplanation:
      "Your position will be fully swapped to repay the rent at term end.",
    closeExplanation: (symbol: string) =>
      `Closing repays the rent and returns the available ${symbol}.`,
    recoveryExplanation: "Returns the available assets to your wallet.",
  },
} as const;
