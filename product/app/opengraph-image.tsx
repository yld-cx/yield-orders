import { ImageResponse } from "next/og";
import { SocialImage } from "@/components/layout/social-image";
import { socialImageSize } from "@/lib/social-preview";
export const alt =
  "yld.cx - liquidity rental markets. Trade or rent tokens at your price.";
export const size = socialImageSize;
export const contentType = "image/png";
export default function Image() {
  return new ImageResponse(<SocialImage />, size);
}
