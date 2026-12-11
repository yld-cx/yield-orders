import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps, ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ImageResponse } from "next/og";
import sharp from "sharp";
import { GET } from "@/app/market/[network]/[pair]/og/route";
import { generateMetadata } from "@/app/market/[network]/[pair]/page";
import { SocialImage, tokenLogoData } from "@/components/layout/social-image";
vi.mock("next/og", () => ({
  ImageResponse: vi.fn(function () {
    return new Response();
  }),
}));
const weth = "0x4200000000000000000000000000000000000006";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const imageUrl = (address = weth) => `https://md.yld.cx/image/8453:${address}`;
const cdnUrl = (address = weth) => `https://cdn.yld.cx/8453:${address}.png`;
const redirect = (location = cdnUrl()) =>
  new Response(null, { status: 301, headers: { location } });
const placeholder = () => tokenLogoData(0, "");
const params = { network: "base", pair: `${weth}:${usdc}` };
describe("market social previews and SEO", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllGlobals());
  it("resolves Worker symbols and embeds CDN PNGs for configured and arbitrary markets", async () => {
    const bytes = await sharp({
      create: { width: 2, height: 2, channels: 4, background: "red" },
    })
      .png()
      .toBuffer();
    const fetcher = vi.fn(async (...[input]: Parameters<typeof fetch>) => {
      const url = new URL(String(input));
      if (url.pathname === "/tokens")
        return Response.json({
          tokens: [
            {
              chainId: 8453,
              address: weth,
              status: "available",
              symbol: "WETH",
              name: "Ether",
            },
            {
              chainId: 8453,
              address: usdc,
              status: "available",
              symbol: "USDC",
              name: "USD Coin",
            },
          ],
        });
      if (url.pathname.startsWith("/image/"))
        return redirect(cdnUrl(url.pathname.split(":")[1]));
      expect(url.origin).toBe("https://cdn.yld.cx");
      return new Response(new Uint8Array(bytes), {
        headers: { "content-type": "image/png" },
      });
    });
    vi.stubGlobal("fetch", fetcher);
    const metadata = await generateMetadata({
      params: Promise.resolve(params),
    });
    expect(metadata.title).toBe(
      "WETH / USDC · Liquidity Rental Market on Base",
    );
    const response = await GET(new Request("https://yld.cx"), {
      params: Promise.resolve(params),
    });
    expect(response.status).toBe(200);
    const image = vi.mocked(ImageResponse).mock.calls[0][0] as ReactElement<
      ComponentProps<typeof SocialImage>
    >;
    const html = renderToStaticMarkup(image);
    expect(html).toContain(
      '<span style="color:#ffffff;font-weight:400">Base</span>',
    );
    const { props } = image;
    expect(props.label).toBe("WETH / USDC");
    expect(props.logos).toEqual(
      Array(2).fill(`data:image/png;base64,${bytes.toString("base64")}`),
    );
    for (const token of [weth, usdc]) {
      expect(fetcher).toHaveBeenCalledWith(
        imageUrl(token),
        expect.objectContaining({ redirect: "manual" }),
      );
      expect(fetcher).toHaveBeenCalledWith(
        cdnUrl(token),
        expect.objectContaining({ redirect: "error" }),
      );
      expect(
        fetcher.mock.calls.find(([url]) => url === imageUrl(token))?.[1]
          ?.signal,
      ).toBe(
        fetcher.mock.calls.find(([url]) => url === cdnUrl(token))?.[1]?.signal,
      );
    }
    const arbitrary = {
      network: "base",
      pair: `0x1111111111111111111111111111111111111111:${weth}`,
    };
    await GET(new Request("https://yld.cx"), {
      params: Promise.resolve(arbitrary),
    });
    expect(
      fetcher.mock.calls.some(
        ([url]) =>
          url === imageUrl("0x1111111111111111111111111111111111111111"),
      ),
    ).toBe(true);
  });
  it("uses address labels and universal logos when metadata fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
    await GET(new Request("https://yld.cx"), {
      params: Promise.resolve(params),
    });
    const props = (
      vi.mocked(ImageResponse).mock.calls[0][0] as ReactElement<
        ComponentProps<typeof SocialImage>
      >
    ).props;
    expect(props.label).toBe("0x4200…0006 / 0x8335…2913");
    expect(props.logos).toEqual([await placeholder(), await placeholder()]);
    expect(
      (await generateMetadata({ params: Promise.resolve(params) })).title,
    ).toContain("0x4200…0006");
  });
  it.each([
    "https://evil.example/a",
    cdnUrl(usdc),
    `${cdnUrl()}?x=1`,
    cdnUrl().replace("https:", "http:"),
    cdnUrl().replace("cdn.yld.cx", "cdn.yld.cx@127.0.0.1"),
    cdnUrl().replace("cdn.yld.cx", "cdn.yld.cx:8443"),
    new URL(cdnUrl()).pathname,
  ])("rejects redirect to %s without fetching it", async (location) => {
    const fetcher = vi.fn().mockResolvedValue(redirect(location));
    vi.stubGlobal("fetch", fetcher);
    expect(await tokenLogoData(8453, weth)).toBe(await placeholder());
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      imageUrl(),
      expect.objectContaining({ redirect: "manual" }),
    );
  });
  it("rejects an invalid address before fetching a token image", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect(await tokenLogoData(8453, "../image")).toBe(await placeholder());
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["failure", "redirect", "large", "stream", "invalid", "wrong type"])(
    "falls back on %s downloads",
    async (kind) => {
      const response =
        kind === "failure"
          ? new Response(null, { status: 503 })
          : kind === "redirect"
            ? new Response(null, {
                status: 302,
                headers: { location: "http://localhost" },
              })
            : kind === "large"
              ? new Response("", {
                  headers: {
                    "content-type": "image/png",
                    "content-length": "99999999",
                  },
                })
              : kind === "stream"
                ? new Response(new Uint8Array(2 * 1024 * 1024 + 1), {
                    headers: { "content-type": "image/png" },
                  })
                : new Response("invalid", {
                    headers: {
                      "content-type":
                        kind === "wrong type" ? "image/jpeg" : "image/png",
                    },
                  });
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(redirect())
        .mockResolvedValueOnce(response);
      vi.stubGlobal("fetch", fetcher);
      expect(await tokenLogoData(8453, weth)).toBe(await placeholder());
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1]).toEqual([
        cdnUrl(),
        expect.objectContaining({ redirect: "error" }),
      ]);
    },
  );
  it("returns 404 for an invalid pair", async () => {
    expect(
      (
        await GET(new Request("https://yld.cx"), {
          params: Promise.resolve({ network: "base", pair: `${weth}:${weth}` }),
        })
      ).status,
    ).toBe(404);
    expect(ImageResponse).not.toHaveBeenCalled();
  });
});
