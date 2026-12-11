import { ImageResponse } from "next/og";
import { getNetwork, type NetworkSlug } from "@yld-cx/sdk/ethereum";
import { tokenLogoData } from "@/components/layout/social-image";
import {
  socialImageColors,
  socialImageFrame,
  socialImageNetworkStyle,
  socialImageResponseOptions,
} from "@/lib/social-preview";
import { playTokens, readPlaySelection } from "@/lib/play-market";
import {
  orientPlayPrice,
  playFieldLabels,
  playFieldUnits,
  playFormat,
  playOutcome,
  playOutcomeText,
  playPriceText,
  playQuoteText,
  playSigned,
  readPlayValues,
} from "@/lib/play";

const headerRow = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 24,
};

export async function playPreview(network?: NetworkSlug, encoded?: string) {
  const networkName = network && getNetwork(network).name;
  const selection = readPlaySelection({ network, strategy: encoded });
  const values = selection && readPlayValues(selection.settings);
  const tokens =
    selection && (await playTokens(selection.market, selection.settings));
  const logo =
    tokens &&
    (await tokenLogoData(
      getNetwork(tokens.asset.network).chain.id,
      tokens.asset.address,
    ));
  const strategy = selection?.strategy;
  const asset = tokens?.asset.symbol.slice(0, 24) ?? "";
  const quote = tokens?.quote.symbol.slice(0, 24) ?? "";
  const outcome =
    strategy && values ? playOutcome(strategy.id, values) : undefined;
  const result = playOutcomeText(outcome, asset, quote);
  const quoteText = playQuoteText(outcome, quote);
  const description = strategy?.description(asset, quote);
  const labels = strategy && playFieldLabels(strategy.id);
  const units = selection && playFieldUnits(selection.settings, asset, quote);
  const entry =
    selection && orientPlayPrice(selection.settings, selection.settings.entry);
  const target = selection?.settings.target;
  const fields =
    labels && units && values
      ? [
          {
            label: labels.amount,
            value: `${playFormat(values.amount)} ${units.amount}`,
          },
          {
            label: labels.entry,
            value:
              entry === undefined
                ? "—"
                : `${playPriceText(entry)} ${units.entry}`,
          },
          ...(labels.target && target
            ? [
                {
                  label: labels.target,
                  value: `${playPriceText(target)} ${quote}`,
                },
              ]
            : []),
          ...(labels.rate
            ? [
                {
                  label: labels.rate,
                  value:
                    values.rate === undefined
                      ? "—"
                      : `${playFormat(values.rate)}%`,
                },
              ]
            : []),
        ]
      : [];

  return new ImageResponse(
    <div
      style={{
        ...socialImageFrame,
        justifyContent: strategy ? "flex-start" : "center",
        gap: 75,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
        {logo && (
          // eslint-disable-next-line @next/next/no-img-element -- ImageResponse renders embedded data.
          <img
            src={logo}
            width={64}
            height={64}
            alt=""
            style={{ borderRadius: 32, flexShrink: 0 }}
          />
        )}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            flex: 1,
            minWidth: 0,
            gap: 6,
          }}
        >
          <div style={headerRow}>
            {description && (
              <span
                style={{
                  minWidth: 0,
                  flexShrink: 1,
                  fontSize: description.length > 42 ? 32 : 40,
                  fontWeight: 700,
                }}
              >
                {description}
              </span>
            )}
            <div
              style={{
                display: "flex",
                flexShrink: 0,
                fontSize: strategy ? 28 : 68,
                fontWeight: 700,
                letterSpacing: strategy ? -0.5 : -1.5,
              }}
            >
              <span>Yield Explorer</span>
              <span style={{ color: socialImageColors.brand }}>.</span>
            </div>
          </div>
          <div style={headerRow}>
            {strategy && (
              <span style={{ fontSize: 24, color: "#8e989f" }}>
                {strategy.emoji} {strategy.title} | Strategy
              </span>
            )}
            <div
              style={{
                display: "flex",
                flexShrink: 0,
                gap: 6,
                fontSize: 24,
                color: "#8e989f",
              }}
            >
              <span>Play</span>
              <span style={{ color: socialImageColors.brand }}>yld.cx</span>
              <span>{networkName ? "way on" : "way"}</span>
              {networkName && (
                <span style={socialImageNetworkStyle}>{networkName}</span>
              )}
            </div>
          </div>
        </div>
      </div>
      {fields.length > 0 && (
        <div style={{ display: "flex", gap: 16 }}>
          {fields.map(({ label, value }) => (
            <div
              key={label}
              style={{
                display: "flex",
                flexDirection: "column",
                flex: 1,
                minWidth: 0,
                gap: 4,
              }}
            >
              <span style={{ fontSize: 20, color: "#8e989f" }}>{label}</span>
              <span
                style={{
                  fontSize: value.length > 20 ? 18 : 24,
                  fontWeight: 600,
                  wordBreak: "break-word",
                }}
              >
                {value}
              </span>
            </div>
          ))}
        </div>
      )}
      {strategy && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 4,
          }}
        >
          <span style={{ fontSize: 24, color: "#8e989f" }}>
            {outcome?.label ?? "Simulated outcome"}
          </span>
          <span
            style={{
              fontSize: result.length > 28 ? 38 : 62,
              fontWeight: 700,
              color:
                outcome?.value === undefined
                  ? "#f5f7f6"
                  : outcome.value < 0
                    ? "#f1a2a8"
                    : "#9fe4be",
              wordBreak: "break-all",
            }}
          >
            {result}
          </span>
          {outcome?.percent !== undefined && (
            <span
              style={{ fontSize: 24 }}
            >{`${playSigned(outcome.percent)}%`}</span>
          )}
          {quoteText && (
            <span style={{ fontSize: 24, color: "#8e989f" }}>{quoteText}</span>
          )}
        </div>
      )}
    </div>,
    socialImageResponseOptions,
  );
}
