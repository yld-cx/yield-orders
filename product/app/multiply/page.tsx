import { notFound, redirect } from "next/navigation";
import { PositionStrategy } from "@yld-cx/sdk";
import { DEFAULT_NETWORK } from "@yld-cx/sdk/ethereum";
import { defaultMultiplyPath, MULTIPLY_PATH } from "@/lib/multiply-route";
import { strategyMetadata } from "@/lib/strategy-metadata";

export const metadata = strategyMetadata(
  PositionStrategy.Multiply,
  MULTIPLY_PATH,
);

export default function Page() {
  const path = defaultMultiplyPath(DEFAULT_NETWORK);
  if (!path) notFound();
  redirect(path);
}
