/* eslint-disable @next/next/no-img-element -- ImageResponse renders embedded image data, not a browser page. */
import type { Token } from "@yld-cx/sdk";
import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import {
  socialImageColors,
  socialImageFrame,
  socialImageNetworkStyle,
  socialImageWordmarkStyle,
} from "@/lib/social-preview";
import { IPFS_GATEWAY_ORIGIN } from "@/packages/sdk/src/token-image";
import { tokenImageUrl } from "@/lib/token-metadata";

export async function tokenLogoData(
  token: Pick<Token, "imageUrl">,
): Promise<string> {
  const fallback = async () =>
    `data:image/svg+xml;base64,${(await readFile(path.join(process.cwd(), "public/token.svg"))).toString("base64")}`;
  const url = tokenImageUrl(token.imageUrl);
  if (!url || new URL(url).origin === IPFS_GATEWAY_ORIGIN) return fallback();
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
      cache: "no-store",
    });
    if (
      !response.ok ||
      !/^image\/(png|jpeg|webp|gif|avif|svg\+xml)(;|$)/i.test(
        response.headers.get("content-type") ?? "",
      )
    ) {
      await response.body?.cancel();
      throw new Error("Invalid image");
    }
    const limit = 2 * 1024 * 1024;
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      throw new Error("Image too large");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing image");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error("Image too large");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const bytes = Buffer.concat(chunks);
    // Rasterize all remote formats and bound decoded pixels before embedding.
    const png = await sharp(bytes, { limitInputPixels: 16_000_000 })
      .resize(140, 140, { fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
    return `data:image/png;base64,${png.toString("base64")}`;
  } catch {
    return fallback();
  }
}
export function SocialImage({
  label,
  network,
  logos,
}: {
  label?: string;
  network?: string;
  logos?: readonly [string, string];
}) {
  return (
    <div
      style={{
        ...socialImageFrame,
        justifyContent: "space-between",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={socialImageWordmarkStyle}>yld˙ᶜˣ</div>
        <div
          style={{
            display: "flex",
            gap: 6,
            fontSize: 24,
            color: socialImageColors.muted,
            fontWeight: "bold",
          }}
        >
          <span>{network ? "Yield Orders on" : "Yield Orders"}</span>
          {network && <span style={socialImageNetworkStyle}>{network}</span>}
          <span>👑</span>
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {logos && (
          <div style={{ display: "flex", gap: 20 }}>
            {logos.map((src, index) => (
              <img
                key={index}
                src={src}
                width={70}
                height={70}
                alt="Token logo"
                style={{ borderRadius: "50%" }}
              />
            ))}
          </div>
        )}
        <div
          style={{
            display: "flex",
            fontSize: label ? 56 : 68,
            fontWeight: 700,
            letterSpacing: -2,
          }}
        >
          {label ?? "Tokens, on your terms."}
        </div>
        <div
          style={{
            display: "flex",
            fontSize: 34,
            fontWeight: 700,
            color: "#e7b94d",
            letterSpacing: -2,
          }}
        >
          {label ? "Yield Market" : "Open Liquidity Markets"}
        </div>
      </div>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          fontSize: 24,
          color: "#95a59a",
        }}
      >
        <span>Asset moves. Quote locks.</span>
        <span>
          yld.cx · {label ? "put your tokens to work." : "time to yield."}
        </span>
      </div>
    </div>
  );
}
