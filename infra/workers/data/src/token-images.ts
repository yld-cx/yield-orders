import { parseAbi, type Address } from "viem";
import { rpcUrls } from "../../rpc.ts";
import { ipfsGatewayUrl } from "../../../../product/packages/sdk/src/token-image.ts";
import { rpcClientFor, type SupportedNetwork } from "./networks.ts";
import { errorKind, log, type Env } from "./shared.ts";

const uriAbi = parseAbi([
  "function tokenURI() view returns (string)",
  "function contractURI() view returns (string)",
]);
const MAX_METADATA_BYTES = 64 * 1024;
const METADATA_CONCURRENCY = 4;
const FETCH_TIMEOUT = 2000;

function exceedsRpcLimit(error: unknown): boolean {
  while (error instanceof Error) {
    const { status, details } = error as Error & {
      status?: number;
      details?: string;
    };
    if (
      status === 413 ||
      error.name === "ResponseBodyTooLargeError" ||
      /(?:payload|(?:request|response)(?: body)?|calldata) (?:is )?(?:too large|exceeds? (?:the )?(?:size |maximum )?limit)/i.test(
        details ?? "",
      )
    )
      return true;
    error = error.cause;
  }
  return false;
}

async function fetchMetadataImage(
  url: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
) {
  const response = await fetcher(url, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal,
  });
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (
    !response.ok ||
    (type &&
      !/^(?:application\/(?:json|[\w.+-]+\+json|octet-stream)|text\/plain)$/.test(
        type,
      )) ||
    Number(response.headers.get("content-length")) > MAX_METADATA_BYTES
  ) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let bytes = 0;
  let json = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        const metadata = JSON.parse(json + decoder.decode()) as {
          image?: unknown;
        } | null;
        const image = metadata?.image;
        return typeof image === "string" && ipfsGatewayUrl(image)
          ? image
          : undefined;
      }
      bytes += value.byteLength;
      if (bytes > MAX_METADATA_BYTES) return;
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

export async function discoverTokenImages(
  env: Env,
  network: SupportedNetwork,
  addresses: readonly Address[],
  fetcher: typeof fetch,
): Promise<Map<Address, string>> {
  const images = new Map<Address, string>();
  const rpcSignal = AbortSignal.timeout(FETCH_TIMEOUT);
  // Free Workers allow 50 external subrequests. Reserve space for both upstream providers.
  let remainingRequests = 48;
  let loggedRpcError = false;
  const rpcError = (error: unknown) => {
    if (loggedRpcError) return;
    loggedRpcError = true;
    log({
      type: "token_image_rpc_error",
      chainId: network.chainId,
      error: errorKind(error),
    });
  };
  try {
    const client = rpcClientFor(
      {
        chain: network.chain,
        rpcUrls: rpcUrls(env, network.name, network.chainId),
      },
      {
        batch: false,
        retryCount: 0,
        signal: rpcSignal,
        fetchFn: fetcher,
        beforeRequest: () => {
          if (remainingRequests <= 0)
            throw new Error("Token image request limit");
          remainingRequests--;
        },
      },
    );
    const contracts = addresses.flatMap((address) =>
      (["tokenURI", "contractURI"] as const).map((functionName) => ({
        address,
        abi: uriAbi,
        functionName,
      })),
    );
    const read = async (
      calls: typeof contracts,
    ): Promise<(string | undefined)[]> => {
      try {
        const results = await client.multicall({
          contracts: calls,
          allowFailure: true,
          batchSize: 0,
        });
        const first = results[0];
        // Viem repeats the same error object for every call when aggregate3 itself fails.
        if (
          first?.status === "failure" &&
          results.every(
            (r) => r.status === "failure" && r.error === first.error,
          )
        )
          throw first.error;
        return results.map((r) =>
          r.status === "success" ? r.result : undefined,
        );
      } catch (error) {
        if (
          calls.length > 1 &&
          remainingRequests > 0 &&
          !rpcSignal.aborted &&
          exceedsRpcLimit(error)
        ) {
          const middle = Math.floor(calls.length / 2);
          return [
            ...(await read(calls.slice(0, middle))),
            ...(await read(calls.slice(middle))),
          ];
        }
        rpcError(error);
        return calls.map(() => undefined);
      }
    };
    const uris = await read(contracts);
    const deadline = AbortSignal.timeout(2 * FETCH_TIMEOUT);
    const pending = new Map<string, Promise<string | undefined>>();
    const resolve = (uri: string) => {
      const key = ipfsGatewayUrl(uri)?.href;
      if (!key) return;
      let image = pending.get(key);
      if (!image) {
        if (deadline.aborted || remainingRequests <= 0) return;
        remainingRequests--;
        image = fetchMetadataImage(
          key,
          fetcher,
          AbortSignal.any([deadline, AbortSignal.timeout(FETCH_TIMEOUT)]),
        ).catch(() => undefined);
        pending.set(key, image);
      }
      return image;
    };
    // Give every tokenURI first access to the request budget and reuse its result for contractURI.
    for (const offset of [0, 1]) {
      let index = 0;
      await Promise.all(
        Array.from(
          { length: Math.min(METADATA_CONCURRENCY, addresses.length) },
          async () => {
            while (index < addresses.length) {
              const i = index++;
              const address = addresses[i]!;
              const uri = uris[2 * i + offset];
              if (!uri || images.has(address)) continue;
              const image = await resolve(uri);
              if (image) images.set(address, image);
            }
          },
        ),
      );
    }
  } catch (error) {
    rpcError(error);
  }
  return images;
}
