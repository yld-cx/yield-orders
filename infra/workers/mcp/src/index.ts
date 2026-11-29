import {
  acceptedContent,
  createMcpHandler,
  inputRequired,
  McpServer,
  type CallToolResult,
} from "@modelcontextprotocol/server";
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
import { canonicalPair } from "@yld-cx/sdk/registry";
import { address as tokenAddress } from "@yld-cx/sdk/uniswap";
import {
  dataRequest,
  eventsInput,
  tokensInput,
  type DataBindings,
} from "./data.ts";
import { z } from "zod";
import { rpcUrls, type RpcEnv } from "../../rpc.ts";
import {
  createSigner,
  EncryptionKeyError,
  readAuthorization,
  readSigner,
  sealAuthorization,
} from "./credentials.ts";
import {
  broadcastExecution,
  confirmationState,
  simulateExecution,
  walletAuthorization,
  walletStatus,
  type ConnectedWallet,
  type AgentBundler,
  type WalletAuthorization,
} from "./execution.ts";

interface Env extends RpcEnv, DataBindings {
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
const confirmation = z.strictObject({ confirm: z.boolean() });
const instructions =
  `Read the Yield Orders Skill for protocol mechanics and trading workflows at ${protocolInfo.skillUrl}. Use networks and markets for discovery, book for bid and ask liquidity, quote for costs, and balances and portfolio for account state. Prepare and simulate with the actual sender, then use status to verify receipts. Set up authenticated execution at ${protocolInfo.agentWalletsUrl}. Agent Wallets pay UserOperation gas from wallet ETH or their EntryPoint deposit. Visit ${protocolInfo.url} for the app and ${protocolInfo.sourceUrl} for the source code.`;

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

function readClient(env: Env, chain: Chain) {
  const { slug } = getNetwork(`eip155:${chain.id}`);
  const urls = rpcUrls(env, slug, chain.id);
  return createPublicClient({
    chain,
    transport: createRpcFallbackTransport({ http, fallback }, urls, {
      timeout: 10000,
    }),
    batch: rpcMulticallBatch,
  });
}
function executionClient(
  env: Env,
  { slug, chain }: ConnectedWallet["network"],
) {
  const [url] = rpcUrls(env, slug, chain.id);
  return createPublicClient({
    chain,
    transport: createRpcHttpTransport(http, url, {
      batch: false,
      timeout: 15000,
      retryCount: 0,
    }),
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
    chain,
    client,
    transport: createRpcHttpTransport(http, url.toString(), {
      batch: false,
      timeout: 15_000,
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
};

function createServer(
  env: Env,
  modern: boolean,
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
    tokenMetadata: (chainId: number, addresses: readonly string[]) =>
      dataRequest(env, "/tokens", tokensInput.parse({ chainId, addresses })),
    bundler: (chain: Chain) => bundler ?? executionBundler(env, chain),
  };
  const api = createSkills(skillsOptions);
  const server = new McpServer(
    { name: "Yield Orders", version: "0.1.0" },
    {
      instructions,
      requestState: {
        verify: async (state) => {
          try {
            return confirmationState.parse(
              await readAuthorization(env.SIGNER_ENCRYPTION_KEY, state),
            );
          } catch {
            throw new Error("Invalid execution confirmation");
          }
        },
      },
    },
  );
  for (const name of Object.keys(commandInputs) as Command[]) {
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: commandInputs[name],
        annotations: {
          readOnlyHint: true,
          openWorldHint: !["protocol", "networks"].includes(name),
        },
      },
      async (input: CommandInput<Command>) => {
        try {
          const output = await api[name](input as never);
          return result(output as object);
        } catch (error) {
          return failure(error);
        }
      },
    );
  }
  server.registerTool(
    "tokens",
    {
      description:
        "Read indexed token metadata, logos and indicative USD prices.",
      inputSchema: tokensInput,
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      try {
        return result(await dataRequest(env, "/tokens", input));
      } catch (error) {
        return failure(error);
      }
    },
  );
  server.registerTool(
    "events",
    {
      description:
        "Read filtered historical Yield Orders events from the Data Worker. Use its cursor to paginate.",
      inputSchema: eventsInput,
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      try {
        return result(await dataRequest(env, "/events", input));
      } catch (error) {
        return failure(error);
      }
    },
  );
  if (!wallet) return server;
  const { network } = wallet;
  const { chain } = network;
  server.registerTool(
    "wallet",
    {
      description:
        "Inspect the connected Agent Wallet, its ETH and EntryPoint deposit, and the signer's onchain authorization.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        return result({
          ...(await walletStatus(
            client?.(chain) ?? readClient(env, chain),
            wallet,
            wallet.authorization,
          )),
          broadcastingEnabled: env.EXECUTION_ENABLED === "true" && modern,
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
        "Request an authorized atomic transaction on the connected Agent Wallet's network. Preview and approval are required. If broadcasting is unavailable, use prepare and simulate.",
      inputSchema: commandInputs.prepare,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, ctx) => {
      try {
        if (getNetwork(input.chain).id !== network.id)
          throw new Error(`This Agent Wallet is connected to ${network.name}`);
        const capabilities = server.server.getClientCapabilities();
        if (
          env.EXECUTION_ENABLED !== "true" ||
          !modern ||
          !capabilities?.elicitation?.form
        ) {
          return result({
            status: "preparation_only",
            message:
              env.EXECUTION_ENABLED !== "true"
                ? "MCP broadcasting is disabled. Use a compatible external wallet."
                : "This MCP client lacks the required transaction confirmation flow. Use a compatible external wallet.",
            prepared: await api.prepare(input),
          });
        }
        const state =
          ctx.mcpReq.requestState<z.infer<typeof confirmationState>>();
        if (
          state &&
          acceptedContent(ctx.mcpReq.inputResponses, "authorize", confirmation)
            ?.confirm !== true
        )
          return result({
            status: "declined",
            message: "Transaction authorization was declined or missing.",
          });
        const rpc = useExecutionClient ?? executionClient(env, network);
        const agentBundler = bundler ?? executionBundler(env, chain, rpc);
        const executionApi = createSkills({
          ...skillsOptions,
          client: () => rpc,
        });
        const current = await simulateExecution(
          rpc,
          agentBundler,
          wallet,
          executionApi,
          input as CommandInput<"prepare">,
          state,
        );
        if (state) {
          if (ctx.mcpReq.signal.aborted) return result({ status: "cancelled" });
          return result(
            await broadcastExecution(rpc, agentBundler, wallet, current, state),
          );
        }
        const cost = String(current.cost);
        return inputRequired({
          requestState: await sealAuthorization(env.SIGNER_ENCRYPTION_KEY, {
            account: wallet.account,
            signer: wallet.signer.address,
            chainId: chain.id,
            nonce: String(current.nonce),
            gas: current.gas,
            planHash: current.planHash,
            requestHash: current.requestHash,
            deadline: current.deadline,
            prepared:
              current.prepared.expiresAt !== undefined
                ? current.prepared
                : undefined,
            maxEstimatedCost: cost,
            expiresAt: Math.min(
              current.prepared.expiresAt ?? Infinity,
              Date.now() + 90_000,
            ),
          }),
          inputRequests: {
            authorize: inputRequired.elicit({
              message: [
                `Authorize this ${current.prepared.operation} on ${network.name} through Agent Wallet ${wallet.account}?`,
                `Asset ${current.prepared.market.asset.symbol} (${current.prepared.market.asset.address}), Quote ${current.prepared.market.quote.symbol} (${current.prepared.market.quote.address}).`,
                `Operation amounts and caps in raw token units: ${JSON.stringify(current.prepared.details)}.`,
                current.prepared.inputs
                  ? `Required input: ${current.prepared.inputs.required.amount} ${current.prepared.inputs.required.token.symbol}. Approval cap: ${current.prepared.inputs.approvalCap.amount}.`
                  : "",
                `Estimated gas budget: ${cost} wei on ${network.name}, paid by the Agent Wallet.`,
              ]
                .filter(Boolean)
                .join("\n"),
              requestedSchema: {
                type: "object",
                properties: {
                  confirm: {
                    type: "boolean",
                    title: "Authorize this transaction",
                  },
                },
                required: ["confirm"],
              },
            }),
          },
        });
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
              ((chain) => readClient(env, chain) as PublicClient),
            uniswapApiKey: env.UNISWAP_API_KEY ?? "",
            tokenMetadata: (chainId, addresses) =>
              dataRequest(
                env,
                "/tokens",
                tokensInput.parse({ chainId, addresses }),
              ),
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
          options.client ?? ((chain) => readClient(env, chain) as PublicClient);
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
          const match = /^\/(0x[0-9a-fA-F]{40})\/(v1\.[0-9A-Za-z_-]{80})$/.exec(
            path,
          );
          if (!network || !match)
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
          const rpc = read(network.chain) ?? readClient(env, network.chain);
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
          wallet = { ...connected, authorization };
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
          ({ era }) =>
            createServer(
              env,
              era === "modern",
              client,
              wallet,
              options.executionClient,
              options.bundler,
              referencePrice,
            ),
          {
            maxRequestBodySize: 24 * 1024,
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
      } catch {
        return respond({ error: "MCP request unavailable" }, 503);
      }
    },
  };
}

export default createWorker();
