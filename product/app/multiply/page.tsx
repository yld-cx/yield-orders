import { notFound, redirect } from "next/navigation";
import { DEFAULT_NETWORK } from "@yld-cx/sdk/ethereum";
import { defaultMultiplyPath } from "@/lib/multiply-route";

export default function Page() {
  const path = defaultMultiplyPath(DEFAULT_NETWORK);
  if (!path) notFound();
  redirect(path);
}
