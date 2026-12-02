import { ImageResponse } from "next/og";
import {
  socialImageColors,
  socialImageFrame,
  socialImageResponseOptions,
  socialImageWordmarkStyle,
} from "@/lib/social-preview";

export function GET() {
  return new ImageResponse(
    <div style={socialImageFrame}>
      <div style={socialImageWordmarkStyle}>yld.cx</div>
      <div
        style={{
          display: "flex",
          flex: 1,
          alignItems: "center",
          justifyContent: "space-between",
          gap: 48,
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div
            style={{
              display: "flex",
              fontSize: 76,
              fontWeight: 700,
              letterSpacing: -3,
            }}
          >
            <span>Agent Wallets</span>
            <span style={{ color: socialImageColors.brand }}>.</span>
          </div>
          <span style={{ fontSize: 34, color: socialImageColors.muted }}>
            Safe wallets for your agents.
          </span>
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            width: 232,
            height: 232,
            border: "2px solid #28513a",
            borderRadius: 56,
            backgroundColor: "#0b1c12",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              position: "relative",
              marginTop: 24,
              width: 110,
              height: 78,
              border: `7px solid ${socialImageColors.brand}`,
              borderRadius: 22,
            }}
          >
            <div
              style={{
                position: "absolute",
                top: -31,
                left: 26,
                width: 26,
                height: 24,
                borderTop: `7px solid ${socialImageColors.brand}`,
                borderRight: `7px solid ${socialImageColors.brand}`,
              }}
            />
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                width: 44,
              }}
            >
              {[0, 1].map((eye) => (
                <div
                  key={eye}
                  style={{
                    width: 7,
                    height: 16,
                    borderRadius: 4,
                    backgroundColor: socialImageColors.brand,
                  }}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>,
    socialImageResponseOptions,
  );
}
