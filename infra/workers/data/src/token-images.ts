import { parseAbi, type Address } from "viem";
import { GECKO_IMAGE_ORIGINS } from "@yld-cx/sdk/endpoints";
import { rpcErrorDetails, rpcUrls } from "../../rpc.ts";
import {
  httpsContentUrl,
  ipfsGatewayUrl,
  readBoundedBody,
  readTokenPng,
  TOKEN_IMAGE_MAX_BYTES,
  TOKEN_IMAGE_MAX_DIMENSION,
  tokenImageCdnUrl,
  tokenImageId,
  tokenImageKey,
} from "@yld-cx/sdk/token-image";
import { networkFor, rpcClientFor, type SupportedNetwork } from "./networks.ts";
import {
  address,
  errorKind,
  HttpError,
  log,
  setting,
  takeMinutePermit,
  type Env,
} from "./shared.ts";

const URI_ABI = parseAbi([
  "function tokenURI() view returns (string)",
  "function contractURI() view returns (string)",
]);
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_PNG_BYTES = 256 * 1024;
const FETCH_TIMEOUT = 5_000;
const BINDING_TIMEOUT = 3_000;
const IMAGE_CACHE = "public, max-age=86400";

type ImageStage =
  | "r2_head"
  | "processing_budget"
  | "d1_metadata"
  | "multicall"
  | "ipfs_metadata"
  | "image_download"
  | "image_transform"
  | "r2_put"
  | "r2_verify";

const imageErrorMessages = new Map([
  ["Error", "Image processing operation failed"],
  ["TypeError", "Fetch failed or received invalid data"],
  ["RangeError", "Image processing value is outside the permitted range"],
  ["TimeoutError", "Image processing operation timed out"],
  ["AbortError", "Image processing operation aborted"],
  ["SyntaxError", "Invalid metadata JSON"],
  ["ContractFunctionExecutionError", "Multicall3 execution failed"],
  ["ImagesError", "Images binding failed"],
  ["R2Error", "R2 operation failed"],
]);

const safeImageMessages = new Set([
  "Image binding timed out",
  "IPFS metadata unavailable",
  "Invalid configuration value",
  "Invalid Multicall response",
  "Invalid RPC URLs",
  "Invalid source image response",
  'Received a redirect response with redirect mode set to "error".',
  "Response exceeds the size limit",
  "Missing response body",
  "Expected a PNG response",
  "Invalid PNG header",
  "Invalid PNG data",
  "Image was not stored",
]);

function logImageError(tokenId: string, stage: ImageStage, error: unknown) {
  const name = errorKind(error);
  const summary = imageErrorMessages.get(name);
  const detail = error instanceof Error ? error.message : "";
  // Forward only known messages. External errors can contain bare credentials.
  let message = summary ?? "Image processing operation failed";
  if (safeImageMessages.has(detail)) message = detail;
  else if (name === "TypeError" && detail.startsWith("Invalid redirect value"))
    message = "Runtime rejected the fetch redirect mode";
  else if (stage === "multicall") message = rpcErrorDetails(error).message;
  log({
    type: "token_image_error",
    tokenId,
    stage,
    error: summary ? name : "UnknownError",
    message,
  });
}

async function withinBindingTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new DOMException("Image binding timed out", "TimeoutError")),
          BINDING_TIMEOUT,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404 || response.status === 410) return;
    throw new Error("IPFS metadata unavailable");
  }
  if (
    type &&
    !/^(?:application\/(?:json|[\w.+-]+\+json|octet-stream)|text\/plain)$/.test(
      type,
    )
  ) {
    await response.body?.cancel();
    return;
  }
  const bytes = await readBoundedBody(response, MAX_METADATA_BYTES);
  try {
    const metadata = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    ) as { image?: unknown } | null;
    return ipfsGatewayUrl(metadata?.image);
  } catch {
    // Invalid metadata leaves the next contract method eligible.
    return undefined;
  }
}

async function discoverTokenImage(
  env: Env,
  network: SupportedNetwork,
  token: Address,
  fetcher: typeof fetch,
  signal: AbortSignal,
  onMetadataStart: () => void,
): Promise<URL | undefined> {
  const client = rpcClientFor(
    {
      chain: network.chain,
      rpcUrls: rpcUrls(env, network.name, network.chainId),
    },
    {
      batch: false,
      retryCount: 0,
      timeout: 0,
      signal,
      fetchFn: fetcher,
      beforeRequest: () => signal.throwIfAborted(),
    },
  );
  const results = await client.multicall({
    allowFailure: true,
    batchSize: 0,
    contracts: (["tokenURI", "contractURI"] as const).map((functionName) => ({
      address: token,
      abi: URI_ABI,
      functionName,
    })),
  });
  const first = results[0];
  if (results.length !== 2) throw new Error("Invalid Multicall response");
  // Viem repeats the same error when aggregate3 fails, unlike optional method reverts.
  if (
    first?.status === "failure" &&
    results[1]?.status === "failure" &&
    results[1].error === first.error
  )
    throw first.error;

  onMetadataStart();
  const seen = new Set<string>();
  let failure: unknown;
  for (const result of results) {
    if (result.status !== "success") continue;
    const url = ipfsGatewayUrl(result.result)?.href;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    try {
      signal.throwIfAborted();
      const image = await fetchMetadataImage(url, fetcher, signal);
      if (image) return image;
    } catch (error) {
      failure = error;
    }
  }
  if (failure !== undefined) throw failure;
}

function redirectToImage(id: string) {
  return new Response(null, {
    status: 301,
    headers: { location: tokenImageCdnUrl(id), "cache-control": IMAGE_CACHE },
  });
}

function imageMissing() {
  return new Response(null, {
    status: 404,
    headers: { "cache-control": "public, max-age=300" },
  });
}

async function transformImage(env: Env, bytes: Uint8Array<ArrayBuffer>) {
  const result = await env.IMAGES.input(new Blob([bytes]).stream())
    .transform({
      width: TOKEN_IMAGE_MAX_DIMENSION,
      height: TOKEN_IMAGE_MAX_DIMENSION,
      fit: "scale-down",
    })
    .output({ format: "image/png", anim: false });
  return readTokenPng(result.response(), MAX_PNG_BYTES);
}

export async function getTokenImage(
  requestedId: string,
  env: Env,
  fetcher: typeof fetch = fetch,
  now = Math.floor(Date.now() / 1000),
): Promise<Response> {
  const parts = requestedId.split(":");
  if (parts.length !== 2) throw new HttpError(400, "Invalid token ID");
  const network = networkFor(parts[0]!);
  const token = address(parts[1]!);
  const id = tokenImageId(network.chainId, token);
  const key = tokenImageKey(id);

  let stage: ImageStage = "r2_head";
  try {
    if (await withinBindingTimeout(env.CDN.head(key)))
      return redirectToImage(id);

    stage = "processing_budget";
    const cap = setting(env.IMAGE_PROCESSING_PER_MINUTE, 20, 1, 25);
    if (
      !(await takeMinutePermit(env.DB, "images:processing-budget", cap, now))
    ) {
      return new Response(null, {
        status: 429,
        headers: { "cache-control": "no-store", "retry-after": "60" },
      });
    }

    stage = "d1_metadata";
    const row = await env.DB.prepare("SELECT meta FROM tokens WHERE id = ?")
      .bind(id)
      .first<{ meta: string }>();
    const gecko = httpsContentUrl(row && JSON.parse(row.meta)?.imageUrl);
    const signal = AbortSignal.timeout(FETCH_TIMEOUT);
    stage = "multicall";
    const source =
      gecko && GECKO_IMAGE_ORIGINS.includes(gecko.origin)
        ? gecko
        : await discoverTokenImage(env, network, token, fetcher, signal, () => {
            stage = "ipfs_metadata";
          });
    if (!source) return imageMissing();

    stage = "image_download";
    signal.throwIfAborted();
    const response = await fetcher(source.href, { redirect: "error", signal });
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel();
      return imageMissing();
    }
    if (
      !response.ok ||
      !/^(?:image\/[\w.+-]+|application\/octet-stream)(?:;|$)/i.test(
        response.headers.get("content-type") ?? "",
      )
    ) {
      await response.body?.cancel();
      throw new Error("Invalid source image response");
    }
    const original = await readBoundedBody(response, TOKEN_IMAGE_MAX_BYTES);
    stage = "image_transform";
    const png = await withinBindingTimeout(transformImage(env, original));
    stage = "r2_put";
    const stored = await withinBindingTimeout(
      env.CDN.put(key, png, {
        onlyIf: new Headers({ "if-none-match": "*" }),
        httpMetadata: { contentType: "image/png", cacheControl: IMAGE_CACHE },
        storageClass: "Standard",
      }),
    );
    if (!stored) {
      stage = "r2_verify";
      if (!(await withinBindingTimeout(env.CDN.head(key))))
        throw new Error("Image was not stored");
    }
    return redirectToImage(id);
  } catch (error) {
    logImageError(id, stage, error);
    throw error;
  }
}
