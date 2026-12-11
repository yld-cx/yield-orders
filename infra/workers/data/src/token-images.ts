import { parseAbi, type Address } from "viem";
import {
  GECKO_IMAGE_ORIGINS,
  IPFS_GATEWAY_ORIGIN,
  METADATA_ORIGIN,
} from "@yld-cx/sdk/endpoints";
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
const METADATA_HOSTNAME = new URL(METADATA_ORIGIN).hostname;

type ContentSource = { url: URL; ipfs: boolean };
type ContentStage = "metadata" | "image_download";
type ImageStage =
  | ContentStage
  | "ipfs_metadata"
  | "r2_head"
  | "processing_budget"
  | "d1_metadata"
  | "multicall"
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
  "HTTPS source unavailable",
  "IPFS gateway unavailable",
  "Invalid configuration value",
  "Invalid IPFS gateway origin",
  "Invalid metadata response",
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

function logImageError(
  tokenId: string,
  stage: ImageStage,
  error: unknown,
  upstream?: { gateway?: "dedicated" | "public"; status?: number },
) {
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
    ...upstream,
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

function externalHttpsUrl(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^https:\/\/[^/?#@\\\s\u0000-\u001f\u007f]+(?:[/?#]|$)/i.test(value)
  )
    return;
  const url = httpsContentUrl(value);
  if (url && url.hostname.replace(/\.+$/, "") !== METADATA_HOSTNAME) return url;
}

function contentSource(value: unknown): ContentSource | undefined {
  const ipfs = ipfsGatewayUrl(value);
  if (ipfs) return { url: ipfs, ipfs: true };
  const https = externalHttpsUrl(value);
  if (https) {
    https.hash = "";
    return { url: https, ipfs: false };
  }
}

function dedicatedGateway(value: string | undefined) {
  // Check the raw input so URL normalization cannot hide paths or credentials.
  if (!value || !/^https:\/\/[^/?#@\\\s\u0000-\u001f\u007f]+\/?$/i.test(value))
    return;
  const url = externalHttpsUrl(value);
  if (
    url &&
    url.hostname.replace(/\.+$/, "") !== new URL(IPFS_GATEWAY_ORIGIN).hostname
  )
    return url.origin;
}

class ContentFetchError extends Error {}

function contentFetcher(
  env: Env,
  fetcher: typeof fetch,
  tokenId: string,
  deadline: number,
  signal: AbortSignal,
) {
  const dedicated = dedicatedGateway(env.PINATA_GATEWAY_URL);
  if (!dedicated && env.PINATA_GATEWAY_URL !== undefined)
    logImageError(
      tokenId,
      "ipfs_metadata",
      new Error("Invalid IPFS gateway origin"),
      {
        gateway: "dedicated",
      },
    );
  const origins = dedicated
    ? [dedicated, IPFS_GATEWAY_ORIGIN]
    : [IPFS_GATEWAY_ORIGIN];

  return async function fetchContent<T>(
    source: ContentSource,
    stage: ContentStage,
    read: (response: Response) => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const logStage =
      source.ipfs && stage === "metadata" ? "ipfs_metadata" : stage;
    const unavailable = source.ipfs
      ? "IPFS gateway unavailable"
      : "HTTPS source unavailable";
    let failed = false;
    for (const origin of source.ipfs ? origins : [undefined]) {
      const gateway = origin
        ? origin === dedicated
          ? "dedicated"
          : "public"
        : undefined;
      let status: number | undefined;
      try {
        signal.throwIfAborted();
        const headers = new Headers();
        if (stage === "metadata") headers.set("accept", "application/json");
        let attemptSignal = signal;
        if (gateway === "dedicated") {
          // Reserve at least half the remaining shared budget for fallback.
          const budget = Math.floor((deadline - Date.now()) / 2);
          if (budget < 1)
            throw new DOMException("IPFS gateway timed out", "TimeoutError");
          attemptSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(budget),
          ]);
          if (env.PINATA_GATEWAY_TOKEN)
            headers.set("x-pinata-gateway-token", env.PINATA_GATEWAY_TOKEN);
        }
        const response = await fetcher(
          origin ? `${origin}${source.url.pathname}` : source.url.href,
          { headers, redirect: "error", signal: attemptSignal },
        );
        status = response.status;
        if (!response.ok) {
          await response.body?.cancel();
          attemptSignal.throwIfAborted();
          if (status === 404 || status === 410) continue;
          throw new Error(unavailable);
        }
        const content = await read(response);
        attemptSignal.throwIfAborted();
        return content;
      } catch (error) {
        failed = true;
        logImageError(tokenId, logStage, error, { gateway, status });
      }
    }
    // A miss from one gateway cannot confirm absence if another was unavailable.
    if (failed) throw new ContentFetchError(unavailable);
  };
}

async function readMetadataImage(response: Response) {
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (
    type &&
    !/^(?:application\/(?:json|[\w.+-]+\+json|octet-stream)|text\/plain)$/.test(
      type,
    )
  ) {
    await response.body?.cancel();
    throw new Error("Invalid metadata response");
  }
  const bytes = await readBoundedBody(response, MAX_METADATA_BYTES);
  const metadata = JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
  ) as { image?: unknown } | null;
  return contentSource(metadata?.image);
}

async function readSourceImage(response: Response) {
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    return;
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
  return readBoundedBody(response, TOKEN_IMAGE_MAX_BYTES);
}

async function discoverTokenImage(
  env: Env,
  network: SupportedNetwork,
  token: Address,
  fetcher: typeof fetch,
  signal: AbortSignal,
  fetchContent: ReturnType<typeof contentFetcher>,
  onMetadataStart: () => void,
) {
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
      fetchFn: (input, init) => fetcher(input, { ...init, redirect: "error" }),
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
  let failure: ContentFetchError | undefined;
  for (const result of results) {
    if (result.status !== "success") continue;
    const source = contentSource(result.result);
    if (!source) continue;
    const key = `${source.ipfs ? "ipfs" : "https"}:${source.url.href}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const image = await fetchContent(source, "metadata", readMetadataImage);
      if (image) return { image, failure };
    } catch (error) {
      if (!(error instanceof ContentFetchError)) throw error;
      failure = error;
      if (signal.aborted) break;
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
    const deadline = Date.now() + FETCH_TIMEOUT;
    const signal = AbortSignal.timeout(FETCH_TIMEOUT);
    let original: Uint8Array<ArrayBuffer> | undefined;
    if (gecko && GECKO_IMAGE_ORIGINS.includes(gecko.origin)) {
      stage = "image_download";
      signal.throwIfAborted();
      original = await readSourceImage(
        await fetcher(gecko.href, { redirect: "error", signal }),
      );
    } else {
      stage = "multicall";
      const fetchContent = contentFetcher(env, fetcher, id, deadline, signal);
      const source = await discoverTokenImage(
        env,
        network,
        token,
        fetcher,
        signal,
        fetchContent,
        () => {
          stage = "metadata";
        },
      );
      if (source) {
        stage = "image_download";
        original = await fetchContent(source.image, stage, readSourceImage);
        if (!original && source.failure) throw source.failure;
      }
    }
    if (!original) return imageMissing();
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
    // Content fetch failures are logged at each attempt with the response status.
    if (!(error instanceof ContentFetchError)) logImageError(id, stage, error);
    throw error;
  }
}
