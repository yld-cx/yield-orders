export const socialImageColors = {
  brand: "#00ff4c",
  muted: "#b3bfb7",
};

export const socialImageFrame = {
  display: "flex",
  flexDirection: "column",
  width: "100%",
  height: "100%",
  padding: "100px",
  backgroundColor: "#000000",
  backgroundImage:
    "radial-gradient(circle at 50% -10%, rgba(0,255,76,0.07), rgba(0,255,76,0) 28%), linear-gradient(rgba(0,255,76,0.03) 1px, transparent 1px), linear-gradient(90deg, rgba(0,255,76,0.03) 1px, transparent 1px)",
  backgroundSize: "auto, 28px 28px, 28px 28px",
  border: "1px solid #26342d",
  color: "#f5f7f6",
  fontFamily: "sans-serif",
} as const;

export const socialImageWordmarkStyle = {
  display: "flex",
  fontSize: 58,
  fontWeight: 900,
  letterSpacing: -3,
  color: socialImageColors.brand,
};

export const socialImageNetworkStyle = {
  color: "#ffffff",
  fontWeight: 400,
};

export const socialImageSize = { width: 1200, height: 630 };

export const socialImageResponseOptions = {
  ...socialImageSize,
  headers: {
    "Cache-Control":
      "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
  },
};

export const socialMetadataDefaults = {
  openGraph: { type: "website", siteName: "yld.cx" },
  twitter: { card: "summary_large_image" },
} as const;
