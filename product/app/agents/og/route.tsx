import { ImageResponse } from "next/og";
import { socialImageFrame } from "@/components/layout/social-image";

const brandColor = "#00ff4c";

export function GET() {
  return new ImageResponse(
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        ...socialImageFrame,
        color: "#f5f7f6",
        fontFamily: "sans-serif",
      }}
    >
      <div
        style={{
          display: "flex",
          fontSize: 58,
          fontWeight: 900,
          letterSpacing: -3,
          color: brandColor,
        }}
      >
        yld.cx
      </div>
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
            <span style={{ color: brandColor }}>.</span>
          </div>
          <span style={{ fontSize: 34, color: "#b3bfb7" }}>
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
              border: `7px solid ${brandColor}`,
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
                borderTop: `7px solid ${brandColor}`,
                borderRight: `7px solid ${brandColor}`,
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
                    backgroundColor: brandColor,
                  }}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>,
    {
      width: 1200,
      height: 630,
      headers: {
        "Cache-Control":
          "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
      },
    },
  );
}
