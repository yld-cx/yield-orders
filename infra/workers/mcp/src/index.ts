import { viemNetworkConfig } from "@yld-cx/sdk/ethereum";
import {
  createMcpHandler,
  McpServer,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { RPC_TIMEOUT_MS } from "@yld-cx/sdk";
import {
  createRpcFallbackTransport,
  createRpcHttpTransport,
  rpcMulticallBatch,
} from "@yld-cx/sdk/ethereum/rpc";
import {
  agentError,
  commandInputsFor,
  createSkills,
  descriptions,
  jsonSafe,
  protocolInfo,
  publicBundlerUrl,
  type Command,
  type CommandInput,
  type DataOptions,
  type SkillsOptions,
  type PriceReference,
} from "@yld-cx/skills";
import {
  createPublicClient,
  fallback,
  getAddress,
  http,
  isAddressEqual,
  zeroAddress,
  type Chain,
  type PublicClient,
} from "viem";
import { createBundlerClient } from "viem/account-abstraction";
import { DEFAULT_NETWORK, getNetwork, networks } from "@yld-cx/sdk/ethereum";
import { UnsupportedSafeDeploymentError } from "@yld-cx/sdk/safe";
import { canonicalPair } from "@yld-cx/sdk/registry";
import { address as tokenAddress } from "@yld-cx/sdk/uniswap";
import { z } from "zod";
import { rpcUrls, type RpcEnv } from "../../rpc.ts";
import {
  createSigner,
  EncryptionKeyError,
  readSigner,
  signerCredentialPattern,
} from "./credentials.ts";
import {
  broadcastExecution,
  simulateExecution,
  walletAuthorization,
  walletStatus,
  type ConnectedWallet,
  type AgentBundler,
  type WalletAuthorization,
} from "./execution.ts";
import {
  MAX_MEMO_BYTES,
  MemoError,
  memoId,
  readMemo,
  updateMemo,
} from "./memo.ts";

interface Env extends RpcEnv {
  DATA?: Fetcher;
  DB?: D1Database;
  DATA_ORIGIN?: string;
  MCP_RATE_LIMIT: RateLimit;
  SIGNER_RATE_LIMIT: RateLimit;
  ACCOUNT_RATE_LIMIT: RateLimit;
  AUTH_FAILURE_RATE_LIMIT: RateLimit;
  SIGNER_ENCRYPTION_KEY: string;
  EXECUTION_ENABLED?: string;
  UNISWAP_API_KEY?: string;
  BUNDLER_RPC_URL?: string;
  BUNDLER_RPC_ETHEREUM?: string;
  BUNDLER_RPC_BASE?: string;
  BUNDLER_RPC_ROBINHOOD?: string;
}

const appOrigin = protocolInfo.url;
const defaultNetwork = getNetwork(DEFAULT_NETWORK);
const maxRequestBodySize = 24 * 1024;
// JSON escapes can expand a plaintext byte to six bytes.
const maxAgentRequestBodySize = 6 * MAX_MEMO_BYTES + maxRequestBodySize;
const instructions = `Read the Yield Orders Skill for protocol mechanics and trading workflows at ${protocolInfo.skillUrl}. Use networks and markets for discovery, book for bid and ask liquidity, quote for costs, and balances and portfolio for account state. Use simulate to inspect an operation. With an Agent Wallet authorized for autonomous execution, execute independently simulates and submits, and status verifies the resulting receipt. Set up authorization at ${protocolInfo.agentWalletsUrl}. Agent Wallets pay UserOperation gas from wallet ETH or their EntryPoint deposit. Visit ${protocolInfo.url} for the app and ${protocolInfo.sourceUrl} for the source code.`;
const memoInstructions =
  "Use memo and update_memo as your persistent MEMORY.md across sessions and scheduled runs. Read memo at the beginning of each run and use update_memo to record relevant decisions, observations, lessons, and future plans. Organize and consolidate the Markdown as needed.";

function secure(response: Response, origin?: string) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store, private, max-age=0");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  if (origin === appOrigin) {
    headers.set("Access-Control-Allow-Origin", appOrigin);
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.append("Vary", "Origin");
  }
  return new Response(response.body, { status: response.status, headers });
}

function result(value: object): CallToolResult {
  const content = jsonSafe(value) as CallToolResult["structuredContent"];
  return {
    structuredContent: content,
    content: [{ type: "text", text: JSON.stringify(content) }],
  };
}

function failure(error: unknown): CallToolResult {
  const message =
    error instanceof z.ZodError
      ? error.issues
          .map((issue) => `${issue.path.join(".")} ${issue.message}`)
          .join(", ")
      : agentError(error);
  return { ...result({ error: message }), isError: true };
}

function scopedHttp(signal: AbortSignal) {
  return (url: string, options: Parameters<typeof http>[1]) => {
    const transport = http(url, options);
    return (config: Parameters<typeof transport>[0]) => {
      const rpc = transport(config);
      const request: typeof rpc.request = (args, options) =>
        rpc.request(args, { ...options, signal });
      return {
        ...rpc,
        request,
      };
    };
  };
}

function readClient(env: Env, chain: Chain, signal: AbortSignal) {
  const { slug } = getNetwork(`eip155:${chain.id}`);
  const urls = rpcUrls(env, slug, chain.id);
  return createPublicClient({
    ...viemNetworkConfig(chain),
    transport: createRpcFallbackTransport(
      { http: scopedHttp(signal), fallback },
      urls,
      { timeout: 10_000 },
    ),
    batch: rpcMulticallBatch,
  });
}
function executionClient(
  env: Env,
  { slug, chain }: ConnectedWallet["network"],
  signal: AbortSignal,
) {
  const [url] = rpcUrls(env, slug, chain.id);
  return createPublicClient({
    ...viemNetworkConfig(chain),
    transport: createRpcHttpTransport(scopedHttp(signal), url, {
      timeout: RPC_TIMEOUT_MS,
      retryCount: 0,
    }),
    batch: rpcMulticallBatch,
  }) as PublicClient;
}

function executionBundler(env: Env, chain: Chain, client?: PublicClient) {
  const { slug } = getNetwork(`eip155:${chain.id}`);
  const overrides = {
    ethereum: env.BUNDLER_RPC_ETHEREUM,
    base: env.BUNDLER_RPC_BASE,
    robinhood: env.BUNDLER_RPC_ROBINHOOD,
  };
  const override =
    overrides[slug]?.trim() ||
    (chain.id === defaultNetwork.chain.id
      ? env.BUNDLER_RPC_URL?.trim()
      : undefined);
  const url = new URL(override || publicBundlerUrl(chain.id));
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
  )
    throw new Error("The bundler requires HTTPS or a loopback URL");
  return createBundlerClient({
    ...viemNetworkConfig(chain),
    client,
    transport: createRpcHttpTransport(http, url.toString(), {
      batch: false,
      timeout: RPC_TIMEOUT_MS,
      retryCount: 0,
    }),
  });
}

function priceUrl(chainId: number, a: string, b: string) {
  const network = networks.find(({ chain }) => chain.id === chainId);
  if (!network) throw new Error("Unsupported chainId");
  const [tokenA, tokenB] = canonicalPair(
    network.id,
    tokenAddress(a),
    tokenAddress(b),
  );
  if (tokenA === tokenB) throw new Error("Provide two distinct tokens");
  const url = new URL("/price", "https://mcp.yld.cx");
  url.search = new URLSearchParams({
    chainId: String(chainId),
    tokenA,
    tokenB,
  }).toString();
  return { url, network, tokenA, tokenB };
}

async function rateLimited(limiter: RateLimit, key: string) {
  return !(await limiter.limit({ key })).success;
}

function limitResponse(error: string, origin?: string) {
  return secure(
    Response.json({ error }, { status: 429, headers: { "Retry-After": "60" } }),
    origin,
  );
}

type PriceProps = { referencePrice?: true };
type PriceLoopback = (options: { props: PriceProps }) => Fetcher;
type AuthorizedWallet = ConnectedWallet & {
  authorization: WalletAuthorization;
  secret: string;
};

function dataOptions(env: Env): DataOptions {
  return {
    dataOrigin: env.DATA_ORIGIN ?? "",
    dataFetch: async (request) => {
      if (!env.DATA)
        throw new Error("Data Worker service binding is unavailable");
      return env.DATA.fetch(request);
    },
  };
}

function createServer(
  env: Env,
  client: SkillsOptions["client"],
  wallet?: AuthorizedWallet,
  useExecutionClient?: PublicClient,
  bundler?: AgentBundler,
  referencePrice?: SkillsOptions["referencePrice"],
) {
  const commandInputs = commandInputsFor(
    wallet?.network.slug ?? defaultNetwork.slug,
  );
  const skillsOptions = {
    client,
    account: wallet?.account,
    referencePrice,
    uniswapApiKey: env.UNISWAP_API_KEY ?? "",
    ...dataOptions(env),
    bundler: (chain: Chain) => bundler ?? executionBundler(env, chain),
  };
  const api = createSkills(skillsOptions);
  const executionEnabled = env.EXECUTION_ENABLED === "true";
  const executionContext = (wallet: ConnectedWallet, signal: AbortSignal) => {
    const { network } = wallet;
    const rpc = useExecutionClient ?? executionClient(env, network, signal);
    const agentBundler = bundler ?? executionBundler(env, network.chain, rpc);
    return {
      rpc,
      agentBundler,
      executionApi: createSkills({ ...skillsOptions, client: () => rpc }),
    };
  };
  const server = new McpServer(
    { name: "Yield Orders", version: "0.1.0" },
    {
      instructions: wallet
        ? `${instructions} ${memoInstructions}`
        : instructions,
    },
  );
  for (const name of Object.keys(commandInputs) as Command[]) {
    server.registerTool(
      name,
      {
        description:
          name === "simulate" && wallet
            ? "Simulate an operation for the connected Agent Wallet and estimate its UserOperation gas cost. For external wallet simulation, specify the sender or the atomic option."
            : descriptions[name],
        inputSchema:
          name === "simulate" && wallet
            ? commandInputs.simulate.extend({
                atomic: commandInputs.simulate.shape.atomic
                  .removeDefault()
                  .optional(),
              })
            : commandInputs[name],
        annotations: {
          readOnlyHint: true,
          openWorldHint: !["protocol", "networks"].includes(name),
        },
      },
      async (input: CommandInput<Command>, ctx) => {
        try {
          if (name === "simulate" && wallet) {
            const { atomic, ...operation } = input as CommandInput<"simulate">;
            if (
              atomic === undefined &&
              getNetwork(operation.chain ?? wallet.network.slug).id ===
                wallet.network.id &&
              (!operation.account ||
                isAddressEqual(getAddress(operation.account), wallet.account))
            ) {
              const { rpc, agentBundler, executionApi } = executionContext(
                wallet,
                ctx.mcpReq.signal,
              );
              const { prepared, nonce, cost, gas } = await simulateExecution(
                rpc,
                agentBundler,
                wallet,
                executionApi,
                operation,
              );
              return result({
                status: "simulated",
                ...prepared,
                userOperation: {
                  nonce: String(nonce),
                  estimatedGasCostWei: String(cost),
                  ...gas,
                },
              });
            }
          }
          const output = await api[name](input as never);
          return result(output as object);
        } catch (error) {
          return failure(error);
        }
      },
    );
  }
  if (!wallet) return server;
  const { network } = wallet;
  const { chain } = network;
  const memoStorage = () => {
    if (!env.DB) throw new MemoError("Memo storage is unavailable");
    return env.DB;
  };
  const memoFailure = (error: unknown) =>
    failure(
      error instanceof MemoError
        ? error
        : new MemoError("Memo storage is unavailable"),
    );

  server.registerTool(
    "memo",
    {
      description:
        "Read the connected Agent Wallet's persistent MEMORY.md at the start of a session or scheduled run. Returns empty Markdown when the memo is missing or cannot be decrypted with the current credential.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const md = await readMemo(
          memoStorage(),
          memoId(chain.id, wallet.account),
          wallet.secret,
        );
        return result({ md });
      } catch (error) {
        return memoFailure(error);
      }
    },
  );

  server.registerTool(
    "update_memo",
    {
      description:
        "Replace the connected Agent Wallet's persistent MEMORY.md using the current credential, including after signer rotation. Accepts up to 32 KiB of UTF-8 Markdown. Pass an empty string to clear it. This tool does not execute a transaction.",
      inputSchema: z.strictObject({ md: z.string() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ md }) => {
      try {
        await updateMemo(
          memoStorage(),
          memoId(chain.id, wallet.account),
          wallet.secret,
          md,
        );
        return result({ ok: true });
      } catch (error) {
        return memoFailure(error);
      }
    },
  );

  server.registerTool(
    "wallet",
    {
      description:
        "Inspect the connected Agent Wallet, its gas funding, its EntryPoint nonce, and autonomous broadcasting availability.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (_input, ctx) => {
      try {
        const status = await walletStatus(
          client?.(chain) ?? readClient(env, chain, ctx.mcpReq.signal),
          wallet,
          wallet.authorization,
        );
        return result({
          ...status,
          broadcastingEnabled: executionEnabled,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "execute",
    {
      description:
        "Validate, simulate, sign and submit an atomic UserOperation for the connected Agent Wallet. This can spend wallet funds. Use status to verify submission before retrying.",
      inputSchema: commandInputs.prepare.extend({
        expectedNonce: z
          .string()
          .regex(/^(0|[1-9]\d{0,77})$/)
          .optional()
          .describe(
            "EntryPoint nonce from wallet or simulate. Reuse it on a retry to prevent execution at a later nonce.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ expectedNonce, ...input }, ctx) => {
      try {
        if (getNetwork(input.chain).id !== network.id)
          throw new Error(`This Agent Wallet is connected to ${network.name}`);
        if (!executionEnabled) {
          return result({
            status: "preparation_only",
            message:
              "MCP broadcasting is disabled. Use a compatible external wallet.",
            prepared: await api.prepare(input),
          });
        }
        const { rpc, agentBundler, executionApi } = executionContext(
          wallet,
          ctx.mcpReq.signal,
        );
        const current = await simulateExecution(
          rpc,
          agentBundler,
          wallet,
          executionApi,
          input,
          expectedNonce === undefined ? undefined : BigInt(expectedNonce),
        );
        return result(
          await broadcastExecution(
            rpc,
            agentBundler,
            wallet,
            current,
            ctx.mcpReq.signal,
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );
  return server;
}

export function createWorker(
  options: {
    client?: SkillsOptions["client"];
    executionClient?: PublicClient;
    bundler?: AgentBundler;
  } = {},
) {
  // This only selects the verification budget. Each request still checks onchain ownership.
  const recentlyVerified = new Map<string, number>();
  return {
    async fetch(
      request: Request,
      env: Env,
      context?: ExecutionContext<PriceProps>,
    ): Promise<Response> {
      const url = new URL(request.url);
      const origin = request.headers.get("Origin");
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      const respond = (body: object, status: number, cors?: string) =>
        secure(Response.json(body, { status }), cors);
      if (
        url.protocol !== "https:" &&
        url.hostname !== "localhost" &&
        url.hostname !== "127.0.0.1"
      )
        return respond({ error: "HTTPS required" }, 400);
      if (origin && origin !== appOrigin && origin !== url.origin)
        return respond({ error: "Origin is not allowed" }, 403);
      const priceLoopback = (
        context?.exports as { default?: PriceLoopback } | undefined
      )?.default;
      const fetchPrice = (url: URL) => {
        if (!priceLoopback)
          throw new Error("Reference price loopback binding unavailable");
        return priceLoopback({ props: { referencePrice: true } }).fetch(
          new Request(url),
        );
      };
      if (url.pathname === "/price") {
        const internal = context?.props?.referencePrice === true;
        try {
          if (!internal && (await rateLimited(env.MCP_RATE_LIMIT, ip)))
            return limitResponse("Public MCP rate limit reached");
          if (request.method !== "GET")
            return respond({ error: "Use GET /price" }, 405);
          let price: ReturnType<typeof priceUrl>;
          try {
            const params = url.searchParams;
            if (
              [...params.keys()].length !== 3 ||
              ["chainId", "tokenA", "tokenB"].some(
                (key) => params.getAll(key).length !== 1,
              )
            )
              throw new Error("Invalid reference query");
            price = priceUrl(
              Number(params.get("chainId")),
              params.get("tokenA")!,
              params.get("tokenB")!,
            );
          } catch {
            return respond({ error: "Invalid price request" }, 400);
          }
          if (url.search !== price.url.search)
            return secure(
              new Response(null, {
                status: 308,
                headers: { Location: price.url.pathname + price.url.search },
              }),
            );
          // Meter the public ingress before reaching the cacheable loopback response.
          if (!internal && context) return secure(await fetchPrice(price.url));
          const api = createSkills({
            client:
              options.client ??
              ((chain) =>
                readClient(env, chain, request.signal) as PublicClient),
            uniswapApiKey: env.UNISWAP_API_KEY ?? "",
            ...dataOptions(env),
          });
          const reference = await api.price({
            chain: price.network.slug,
            tokenA: tokenAddress(price.tokenA),
            tokenB: tokenAddress(price.tokenB),
          });
          const response = Response.json(reference, {
            headers: {
              "Cache-Control": "public, max-age=30, s-maxage=30",
              "X-Content-Type-Options": "nosniff",
            },
          });
          return internal ? response : secure(response);
        } catch {
          return respond({ error: "Uniswap reference price unavailable" }, 503);
        }
      }
      if (url.search) return respond({ error: "Unexpected query string" }, 400);
      const [, slug] = url.pathname.split("/");
      const network = networks.find((entry) => entry.slug === slug);
      const path = url.pathname.slice(slug.length + 1);
      if (network && path === "/signer") {
        try {
          if (request.method === "OPTIONS" && origin === appOrigin)
            return secure(new Response(null, { status: 204 }), origin);
          if (request.method !== "POST")
            return respond(
              { error: `Use POST /${network.slug}/signer` },
              405,
              origin ?? undefined,
            );
          const contentLength = request.headers.get("Content-Length");
          if (contentLength && contentLength !== "0")
            return respond(
              { error: "Signer generation takes no request body" },
              400,
              origin ?? undefined,
            );
          if (await rateLimited(env.SIGNER_RATE_LIMIT, ip))
            return limitResponse(
              "Signer rate limit reached",
              origin ?? undefined,
            );
          return respond(
            await createSigner(env.SIGNER_ENCRYPTION_KEY, network.chain.id),
            201,
            origin ?? undefined,
          );
        } catch {
          return respond(
            { error: "Signer generation unavailable" },
            503,
            origin ?? undefined,
          );
        }
      }
      try {
        const read =
          options.client ??
          ((chain) => readClient(env, chain, request.signal) as PublicClient);
        let wallet: AuthorizedWallet | undefined;
        let client: SkillsOptions["client"] = read;
        if (url.pathname === "/") {
          if (await rateLimited(env.MCP_RATE_LIMIT, ip))
            return limitResponse("Public MCP rate limit reached");
        } else {
          const authFailure = async (error: string, status: number) =>
            (await rateLimited(env.AUTH_FAILURE_RATE_LIMIT, ip))
              ? limitResponse("Authentication failure rate limit reached")
              : respond({ error }, status);
          const match = /^\/(0x[0-9a-fA-F]{40})\/([^/]+)$/.exec(path);
          if (!network || !match || !signerCredentialPattern.test(match[2]))
            return await authFailure(
              "Unknown MCP endpoint or invalid credential",
              404,
            );
          const account = getAddress(match[1].toLowerCase());
          let signer;
          try {
            signer = await readSigner(
              env.SIGNER_ENCRYPTION_KEY,
              match[2],
              network.chain.id,
            );
          } catch (error) {
            if (error instanceof EncryptionKeyError)
              return respond({ error: "Signer credentials unavailable" }, 503);
            return await authFailure("Invalid signer credential", 401);
          }
          if (
            isAddressEqual(account, signer.address) ||
            account === zeroAddress
          )
            return await authFailure("Use the Agent Wallet address", 400);
          const accountKey = `${network.chain.id}:${account.toLowerCase()}`;
          const verificationKey = `${accountKey}:${signer.address.toLowerCase()}`;
          const known =
            (recentlyVerified.get(verificationKey) ?? 0) > Date.now();
          if (
            known
              ? await rateLimited(
                  env.ACCOUNT_RATE_LIMIT,
                  `verify:${verificationKey}`,
                )
              : await rateLimited(env.AUTH_FAILURE_RATE_LIMIT, `verify:${ip}`)
          )
            return limitResponse(
              known
                ? "Agent Wallet rate limit reached"
                : "Authentication check rate limit reached",
            );
          const rpc =
            read(network.chain) ??
            readClient(env, network.chain, request.signal);
          const connected = { account, signer, network };
          const authorization = await walletAuthorization(rpc, connected);
          recentlyVerified.delete(verificationKey);
          if (!authorization)
            return await authFailure(
              "The signer is not an authorized owner of this Agent Wallet",
              401,
            );
          if (recentlyVerified.size >= 1024)
            recentlyVerified.delete(recentlyVerified.keys().next().value!);
          recentlyVerified.set(verificationKey, Date.now() + 60_000);
          if (await rateLimited(env.ACCOUNT_RATE_LIMIT, accountKey))
            return limitResponse("Agent Wallet rate limit reached");
          wallet = { ...connected, authorization, secret: match[2] };
          client = (chain) =>
            chain.id === network.chain.id ? rpc : read(chain);
        }
        const referencePrice: SkillsOptions["referencePrice"] = context
          ? async (chainId, a, b) => {
              const { url } = priceUrl(chainId, a, b);
              const response = await fetchPrice(url);
              if (!response.ok)
                throw new Error("Uniswap reference price unavailable");
              return (await response.json()) as PriceReference;
            }
          : undefined;
        const handler = createMcpHandler(
          () =>
            createServer(
              env,
              client,
              wallet,
              options.executionClient,
              options.bundler,
              referencePrice,
            ),
          {
            maxRequestBodySize: wallet
              ? maxAgentRequestBodySize
              : maxRequestBodySize,
            maxSubscriptions: 0,
            onerror: () => {},
          },
        );
        // Keep the credential-bearing URL outside the SDK and strip tracing inputs.
        const headers = new Headers(request.headers);
        for (const header of [
          "Referer",
          "Traceparent",
          "Tracestate",
          "Baggage",
          "Authorization",
        ])
          headers.delete(header);
        const body = request.body;
        const sanitized = new Request(new URL("/", url), {
          method: request.method,
          headers,
          signal: request.signal,
          body,
          ...(body && { duplex: "half" }),
        });
        return secure(await handler.fetch(sanitized));
      } catch (error) {
        return respond(
          {
            error:
              error instanceof UnsupportedSafeDeploymentError
                ? error.message
                : "MCP request unavailable",
          },
          503,
        );
      }
    },
  };
}

export default createWorker();
