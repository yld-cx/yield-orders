/* eslint-disable @next/next/no-img-element -- ImageResponse renders embedded image data, not a browser page. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isAddress } from "viem";
import {
  socialImageColors,
  socialImageFrame,
  socialImageNetworkStyle,
  socialImageWordmarkStyle,
} from "@/lib/social-preview";
import {
  readTokenPng,
  TOKEN_IMAGE_MAX_BYTES,
  tokenImageCdnUrl,
  tokenImageEndpoint,
  tokenImageId,
} from "@yld-cx/sdk/token-image";

const FETCH_TIMEOUT = 8_000;

export async function tokenLogoData(
  chainId: number,
  address: string,
): Promise<string> {
  const fallback = async () =>
    `data:image/svg+xml;base64,${(await readFile(path.join(process.cwd(), "public/token.svg"))).toString("base64")}`;
  if (
    !Number.isSafeInteger(chainId) ||
    chainId < 1 ||
    !isAddress(address, { strict: false })
  )
    return fallback();
  try {
    const id = tokenImageId(chainId, address);
    const cdn = tokenImageCdnUrl(id);
    const signal = AbortSignal.timeout(FETCH_TIMEOUT);
    const redirect = await fetch(tokenImageEndpoint(id), {
      redirect: "manual",
      signal,
      cache: "no-store",
    });
    await redirect.body?.cancel();
    if (redirect.status !== 301 || redirect.headers.get("location") !== cdn)
      return fallback();

    signal.throwIfAborted();
    const response = await fetch(cdn, {
      redirect: "error",
      signal,
      cache: "no-store",
    });
    const png = await readTokenPng(response, TOKEN_IMAGE_MAX_BYTES);
    return `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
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
