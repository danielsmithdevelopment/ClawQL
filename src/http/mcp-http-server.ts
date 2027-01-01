/**
 * Streamable HTTP MCP server implementation. Published entry is `src/server-http.ts`.
 *
 * Exposes MCP on /mcp, bare /healthz liveness, auth-gated /health detail, and /metrics (unless disabled).
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { installGatewayStop } from "./gateway-stop.js";
import { sendGenericClientError } from "./generic-client-error.js";
import express, { type Express } from "express";
import {
  hostHeaderValidation,
  localhostHostValidation,
} from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { pruneOrphanJsonStreamMappings } from "./prune-json-stream-mappings.js";
import { mcpContextSessionId } from "./mcp-http-auth-bind.js";
import { benchStatsEnabled, collectStreamMappingStats } from "./mcp-stream-mapping-stats.js";
import {
  resolveSessionIdleMs,
  resolveSessionMax,
  startSessionIdleWatcher,
} from "./mcp-session-idle.js";
import {
  createMcpSessionOwners,
  MCP_SESSION_FORBIDDEN_MESSAGE,
  type McpSessionClaims,
} from "./mcp-session-owner.js";
import { createMcpSharedSessions, restoreSessionLabels } from "./mcp-shared-sessions.js";
import { createRegisteredMcpServer } from "../mcp/mcp-server-factory.js";
import { runWithMcpRequestContext, tenantScopedSessionId } from "../mcp/mcp-request-context.js";
import { runWithAgentChatTurnContext } from "../mcp/agent-chat-turn-context.js";
import { prefetchOrgConnectionSecrets } from "../provider-vault/org-connection-secrets.js";
import {
  accumulateNativeToolReadAfterSuccess,
  clearSessionLabelsSync,
  isWormEnabled,
  toolCallAuditHealth,
  fireSessionEnd,
  fireSessionStart,
  loadSpec,
  registerSpecCacheShutdownHooks,
} from "clawql-api";
import { preloadSchemaFieldCacheFromDisk } from "../mcp/tools.js";
import {
  buildHttpDiscoverResponse,
  isDiscoverJsonRpc,
  MCP_PROTOCOL_VERSION_2026_07_28,
  resolveHttpMcpProtocolVersion,
  shouldUseStatelessHttpTransport,
} from "../mcp/mcp-http-protocol.js";
import {
  getVaultStartupStatus,
  validateOrDegradeObsidianVaultAtStartup,
} from "../host/vault-config.js";
import { type ClawqlOptionalToolFlags } from "clawql-api";
import { resolvePluginCompositionFlags } from "../composition/resolve-plugin-flags.js";
import { getNativeProtocolMetricsSnapshot, nativeProtocolMetricsEnabled } from "clawql-api";
import {
  httpMetricsEnabledForHttp,
  recordCrossOrgRefusalMetric,
  recordHttpRequestMetric,
  refreshOperationalMetricsFromEnvEffect,
  renderPrometheusMetrics,
  verifyMetricsScrapeAuth,
} from "clawql-api";
import { maybeVerifyReleaseManifestAtStartup } from "../host/release-manifest-startup.js";
import { createWebhookRateLimiter } from "./webhooks/webhook-rate-limit.js";
import { createMcpOAuthRateLimiter } from "./mcp-oauth-rate-limit.js";
import rateLimit from "express-rate-limit";
import {
  AuthFailureReportRef,
  emitAuthEventEffect,
  isMcpOAuthEnabledFromEnv,
  resolveAtrClaimsFromHeadersEffect,
  warnIfMcpOAuthAuditDisabled,
  warnIfMcpOAuthHs256Only,
  warnIfMcpOAuthAdminKeyMissing,
  GATEWAY_AUTH_UNAVAILABLE_MESSAGE,
  type AtrClaims,
  type AuthFailureReport,
  type AuthEventSink,
  type GatewayAuthError,
} from "clawql-auth/gateway";
import { Effect, Option } from "effect";
import {
  buildGatewayAuthConfig,
  buildNonMcpGatewayAuthConfig,
  createInferenceVirtualKeyClaimsResolver,
} from "../composition/gateway-auth.js";
import { applySecurityHeadersMiddleware, securityHeadersWithCsp } from "./security-headers.js";
import { ExpiredTokens } from "./expired-tokens.js";
import { createFailedTokenLimit } from "./failed-token-limit.js";
import { writeGatewayAuthHttpFailure } from "./gateway-auth-failure.js";
import { resolveHostAuthEventSink } from "../composition/auth-process-worm-sink.js";
import {
  grpcBillingClaimsFromAuthContext,
  hostedGrpcMetadataBillingAllows,
  hostedGrpcSessionJsonRpcAllows,
  hostedGrpcToolCallBillingAllows,
  refuseHostedOrgWriteBilling,
  refuseMcpBilling,
} from "./mcp-http-billing-gate.js";

/** Inbound MCP OAuth / ID-JAG runtime — loaded only when env enables AS routes. */
type McpOAuthRuntime = import("clawql-auth").McpOAuthRuntime;
type IdJagIssuerRuntime = import("clawql-auth").IdJagIssuerRuntime;
type GatewayAuthConfig = import("clawql-auth/gateway").GatewayAuthConfig;

/** Last HTTP gateway auth config — reused by companion gRPC (VK + MCP OAuth). */
let lastHttpGatewayAuthConfig: GatewayAuthConfig | undefined;

/**
 * Cheap Ready gate for MCP Events (mirrors clawql-mcp-events isMcpEventsEnabledSync).
 * Package stays off the listen graph until enabled + first events/* RPC / emitter boot.
 * Default on — set CLAWQL_ENABLE_MCP_EVENTS=0 to skip.
 */
function mcpEventsEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.CLAWQL_ENABLE_MCP_EVENTS;
  if (v === undefined) return true;
  const t = v.trim().toLowerCase();
  return !(t === "0" || t === "false" || t === "no");
}

/** Method sniff only — avoid importing clawql-mcp-events for every tools/call. */
function isMcpEventsJsonRpc(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const method = (body as { method?: unknown }).method;
  return (
    method === "events/list" || method === "events/subscribe" || method === "events/unsubscribe"
  );
}

async function maybeConfigureMcpEventsProcessEmitter(): Promise<void> {
  if (!mcpEventsEnvEnabled()) return;
  try {
    const { configureMcpEventsProcessEmitter } = await import("../mcp/mcp-events-host.js");
    await configureMcpEventsProcessEmitter();
  } catch (err) {
    const { eventsJetStreamRequiredEffect } = await import("clawql-mcp-events");
    if (Effect.runSync(eventsJetStreamRequiredEffect())) {
      throw err;
    }
    /* mcp-events optional in slim test hosts */
  }
}

/**
 * Cheap Ready gate for MCP OAuth AS. Shares one rule with clawql-auth isMcpOAuthEnabled:
 * in hosted multi-tenant mode the signing secret alone does not start the server.
 * Full config loads only after dynamic import.
 */
function mcpOAuthEnvLikelyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isMcpOAuthEnabledFromEnv(env);
}

function idJagIssuerEnvLikelyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (name: string) => {
    const raw = env[name]?.trim().toLowerCase();
    return raw === "1" || raw === "true" || raw === "yes";
  };
  return (
    v("CLAWQL_ID_JAG_ISSUER_ENABLED") ||
    Boolean(env.CLAWQL_ID_JAG_ISSUER_PRIVATE_KEY_PEM?.trim()) ||
    Boolean(env.CLAWQL_ID_JAG_ISSUER_PRIVATE_KEY_PEM_PATH?.trim()) ||
    Boolean(env.CLAWQL_ID_JAG_ISSUER_SIGNING_SECRET?.trim())
  );
}

/** Env truthy — keep local so we do not pull clawql-payments just to read a flag. */
function envFlagOn(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[name]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Bench / slim MCP surface: skip payments + gateway-registry route trees so Bun/Node
 * do not load clawql-payments (~tens of MB JS) or clawql-network at startup.
 * Product default remains attach-on. Set `CLAWQL_HTTP_SKIP_PAYMENTS=1` in equal-arm benches.
 */
function skipPaymentsAndNetworkRoutes(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagOn("CLAWQL_HTTP_SKIP_PAYMENTS", env);
}

async function resolveChatgptDiscoverExtensions(): Promise<Record<string, unknown> | undefined> {
  if (!resolvePluginCompositionFlags().enableChatgptExtensions) return undefined;
  const { chatgptExtensionsDiscoverFragment } = await import("clawql-chatgpt-extensions");
  return chatgptExtensionsDiscoverFragment();
}

/** Avoid loading clawql-payments on the slim path when x402 is off. */
async function runWithOptionalX402Context<T>(
  req: import("express").Request,
  fn: () => T | Promise<T>
): Promise<T> {
  if (!envFlagOn("CLAWQL_X402_ENFORCE")) {
    return await fn();
  }
  const { runWithMcpX402Context, headersFromExpressRequest } =
    await import("./mcp-x402-transport.js");
  return runWithMcpX402Context(headersFromExpressRequest(req), fn);
}

/** @deprecated Import from `../composition/gateway-auth.js` instead. */
export { createInferenceVirtualKeyClaimsResolver };

const PORT = Number.parseInt(process.env.PORT ?? process.env.MCP_PORT ?? "8080", 10);
const DEFAULT_MCP_PATH = "/mcp";
/**
 * Connections that wait to be accepted. With Node's 511, a burst fills the queue, and
 * clients try again only after 1, 3 and 7 seconds. The kernel caps it (somaxconn).
 */
const LISTEN_BACKLOG = 4_096;

/**
 * When `CLAWQL_CORS_ALLOW_ORIGIN` is set (e.g. `*` for Gallery / mobile webviews),
 * enable CORS + OPTIONS preflight so browser `fetch` to `/mcp` works.
 */
function applyCorsIfConfigured(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction
): void {
  const allow = process.env.CLAWQL_CORS_ALLOW_ORIGIN?.trim();
  if (!allow) {
    next();
    return;
  }
  res.setHeader("Access-Control-Allow-Origin", allow);
  if (allow !== "*") {
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, mcp-session-id, mcp-protocol-version"
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "mcp-session-id, Mcp-Session-Id, mcp-protocol-version"
  );
  res.setHeader("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
}

/** A request without any token is the normal first step of an OAuth client, not a failed token. */
function hasToken({ headers }: import("express").Request): boolean {
  return Boolean(headers.authorization || headers["x-api-key"] || headers["x-clawql-api-key"]);
}

function jsonRpcError(res: import("express").Response, message: string, code = -32000): void {
  res.status(400).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

/**
 * `express.json()` with a higher limit than the MCP SDK, so `execute` can carry
 * base64-encoded PDFs (SDK default is ~100kb).
 */
function parseJsonBody(): express.RequestHandler {
  return express.json({ limit: process.env.CLAWQL_MCP_JSON_BODY_LIMIT?.trim() || "32mb" });
}

/**
 * MCP Streamable HTTP: a request for a session the server no longer has gets 404,
 * which is what tells a client to initialize again (after a restart, for example).
 */
function sessionNotFoundError(res: import("express").Response, id: unknown = null): void {
  res.status(404).json({
    jsonrpc: "2.0",
    error: { code: -32001, message: "Session not found. Start a new session with initialize." },
    id: id ?? null,
  });
}

/**
 * Same defaults as {@link createMcpExpressApp} from the MCP SDK, without the body parser:
 * the token is checked before the body of an MCP request is read.
 */
function createClawqlMcpExpressApp(
  options: {
    host?: string;
    allowedHosts?: string[];
  } = {}
): Express {
  const { host = "127.0.0.1", allowedHosts } = options;
  const app = express();
  if (allowedHosts) {
    app.use(hostHeaderValidation(allowedHosts));
  } else {
    const localhostHosts = ["127.0.0.1", "localhost", "::1"];
    if (localhostHosts.includes(host)) {
      app.use(localhostHostValidation());
    } else if (host === "0.0.0.0" || host === "::") {
      console.warn(
        `[clawql-mcp-http] Server is binding to ${host} without DNS rebinding protection. ` +
          "Consider using allowedHosts to restrict hosts, or use authentication."
      );
    }
  }
  return app;
}

export type CreateMcpHttpAppOptions = {
  /** Override MCP route (default `process.env.MCP_PATH` or `/mcp`). */
  mcpPath?: string;
  /** Express / DNS rebinding host (default `process.env.MCP_HOST` or `127.0.0.1`). */
  host?: string;
  /** Skip spec preload (tests that mock `loadSpec` upstream). */
  skipSpecPreload?: boolean;
  /** Skip mounting in-process `/graphql` (healthz-only HTTP tests). */
  skipGraphqlAttach?: boolean;
  /**
   * Snapshot optional tool flags at app build time (tests). Avoids route registration races when a
   * timed-out test restores `process.env` while the next test is calling `createMcpHttpApp`.
   */
  optionalFlagsSnapshot?: Pick<
    ClawqlOptionalToolFlags,
    | "enableHitlLabelStudio"
    | "enableConeshare"
    | "enableLangfuseEval"
    | "enableObservability"
    | "enableDocuments"
    | "enableIdpPipeline"
  >;
  /** Skip MCP OAuth token route (tests). */
  skipMcpOAuth?: boolean;
  /** Inject MCP OAuth runtime (tests). */
  mcpOAuthRuntime?: McpOAuthRuntime;
};

/**
 * Build Express app with `/healthz`, **`/metrics`** (Prometheus when **`CLAWQL_ENABLE_HTTP_METRICS`** is on), and Streamable HTTP MCP on `mcpPath`.
 * Each call uses a fresh session transport map (safe for parallel tests).
 */
export async function createMcpHttpApp(options: CreateMcpHttpAppOptions = {}): Promise<Express> {
  // HITL / x402 hooks pull clawql-automation + clawql-payments — only wire when enabled.
  if (resolvePluginCompositionFlags().enableHitlLabelStudio) {
    const { configureHitlTransportDeps } = await import("./hitl-transport.js");
    configureHitlTransportDeps();
  }
  if (envFlagOn("CLAWQL_X402_ENFORCE")) {
    const { registerMcpX402TransportHooks } = await import("./mcp-x402-transport.js");
    registerMcpX402TransportHooks();
  }
  // Prefer the async dynamic composer before any sync getClawqlApi() (registerTools).
  // createRequire() in the sync static composer bypasses Vitest transforms and can
  // load clawql-api CJS (empty import.meta) when optional tiers are on.
  const { ensureClawqlApi } = await import("../composition/clawql-api-adapters.js");
  await ensureClawqlApi();
  const { wireOptionalToolDeps } = await import("../mcp/tools.js");
  await wireOptionalToolDeps();
  await maybeConfigureMcpEventsProcessEmitter();
  if (!options.skipSpecPreload) {
    await loadSpec();
    await preloadSchemaFieldCacheFromDisk();
    const { resolvePluginCompositionFlags } =
      await import("../composition/resolve-plugin-flags.js");
    if (resolvePluginCompositionFlags().enableMemory) {
      await validateOrDegradeObsidianVaultAtStartup();
    }
  }

  const mcpPath = options.mcpPath?.trim() || process.env.MCP_PATH?.trim() || DEFAULT_MCP_PATH;
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const sessionOwners = createMcpSessionOwners();
  const refuseForeignMcpSession = (res: import("express").Response): void => {
    res.status(403).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: MCP_SESSION_FORBIDDEN_MESSAGE },
      id: null,
    });
  };
  const sessionIdleMs = Effect.runSync(resolveSessionIdleMs());
  const sessionMax = Effect.runSync(resolveSessionMax());
  const sessionIdle = Effect.runSync(startSessionIdleWatcher(transports, sessionIdleMs));
  const sharedSessions = createMcpSharedSessions(sessionIdleMs);
  /**
   * The labels of a session that this caller opened on any gateway. Undefined when the
   * caller may not use it; the refusal has then been sent.
   */
  const requireSharedSession = async (
    res: import("express").Response,
    sessionId: string,
    claims: McpSessionClaims | undefined
  ): Promise<readonly string[] | undefined> => {
    const found = await sharedSessions!.lookup(sessionId, claims).catch((cause: unknown) => {
      console.error("[clawql-mcp-http] could not read MCP sessions:", cause);
      return null;
    });
    if (!found) {
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "MCP sessions are temporarily unavailable. Try again." },
        id: null,
      });
      return undefined;
    }
    if (found.status === "owner") return found.labels;
    const local = transports.get(sessionId);
    if (found.status === "foreign" || (local && !sessionOwners.allows(sessionId, claims))) {
      refuseForeignMcpSession(res);
      return undefined;
    }
    // Expired, or closed through another gateway.
    await local?.close().catch(() => undefined);
    jsonRpcError(res, "Bad Request: invalid mcp-session-id.");
    return undefined;
  };

  const app = createClawqlMcpExpressApp({
    host: options.host || process.env.MCP_HOST?.trim() || "127.0.0.1",
  });

  app.use(applySecurityHeadersMiddleware);
  app.use(applyCorsIfConfigured);
  app.use((req, res, next) => {
    const startMs = performance.now();
    res.once("finish", () => {
      recordHttpRequestMetric({
        service: "gateway",
        route: req.path || "/other",
        method: req.method,
        statusCode: res.statusCode,
        durationMs: performance.now() - startMs,
      });
    });
    next();
  });

  // Filled below, when the auth configuration is known. Nothing listens before that.
  let checkMcpToken: express.RequestHandler = (_req, _res, next) => next();
  app.use((req, res, next) => checkMcpToken(req, res, next));
  app.use(parseJsonBody());

  app.use("/oauth/token", express.urlencoded({ extended: false }));
  app.use("/oauth/revoke", express.urlencoded({ extended: false }));
  app.use("/oauth/ema", express.json());
  app.use("/oauth/id-jag", express.json());
  app.use("/oauth/passkey", express.json());

  const mcpOAuthRateLimiter = createMcpOAuthRateLimiter();
  app.use("/oauth/token", mcpOAuthRateLimiter);
  app.use("/oauth/revoke", mcpOAuthRateLimiter);
  app.use("/oauth/authorize", mcpOAuthRateLimiter);
  app.use("/oauth/id-jag", mcpOAuthRateLimiter);
  app.use("/oauth/ema", mcpOAuthRateLimiter);
  app.use("/oauth/passkey", mcpOAuthRateLimiter);

  // Opened by the first event: a gateway without authentication has no sign-in audit log.
  const authEventSink: AuthEventSink = (event) => resolveHostAuthEventSink(process.env)(event);
  const injectedMcpOAuth = options.mcpOAuthRuntime != null;
  let mcpOAuthRuntime: McpOAuthRuntime | null = options.mcpOAuthRuntime ?? null;
  // Dynamic-import full clawql-auth (inbound OAuth / SIWE) only when AS env is on.
  let clawqlAuthInbound: typeof import("clawql-auth") | null = null;
  if (!options.skipMcpOAuth && !mcpOAuthRuntime && mcpOAuthEnvLikelyEnabled(process.env)) {
    clawqlAuthInbound = await import("clawql-auth");
    if (Effect.runSync(clawqlAuthInbound.isMcpOAuthEnabled(process.env))) {
      mcpOAuthRuntime = await Effect.runPromise(
        clawqlAuthInbound.createMcpOAuthFromEnv({
          eventSink: resolveHostAuthEventSink(process.env),
        })
      );
    }
  }

  let idJagIssuer: IdJagIssuerRuntime | null = mcpOAuthRuntime?.idJagIssuer ?? null;
  if (!idJagIssuer && idJagIssuerEnvLikelyEnabled(process.env)) {
    clawqlAuthInbound ??= await import("clawql-auth");
    if (Effect.runSync(clawqlAuthInbound.isIdJagIssuerEnabled(process.env))) {
      idJagIssuer = await Effect.runPromise(
        clawqlAuthInbound.createIdJagIssuerFromEnv({
          secretStore: clawqlAuthInbound.resolveSecretStore(),
          eventSink: resolveHostAuthEventSink(process.env),
        })
      );
    }
  }

  /**
   * Gateway auth: `noAuth` | `apiKey` (static + inference VKs) | `oidc` (JWT consumer)
   * | `mcpOAuth` (ClawQL-issued MCP JWT). When MCP OAuth is enabled, Bearer tokens
   * from `/oauth/token` are also accepted in hybrid mode alongside apiKey/oidc.
   */
  const gatewayAuthConfig = buildGatewayAuthConfig(process.env, mcpOAuthRuntime?.validateBearer);
  const nonMcpAuthConfig = buildNonMcpGatewayAuthConfig(
    process.env,
    mcpOAuthRuntime?.validateBearer
  );
  lastHttpGatewayAuthConfig = nonMcpAuthConfig;

  const resolveEmaAdminClaims = (req: import("express").Request) =>
    resolveAtrClaimsFromHeadersEffect(req.headers, nonMcpAuthConfig).pipe(
      Effect.map((claims) => claims),
      Effect.catch(() => Effect.succeed(null as AtrClaims | null))
    );

  const emaAdminAuth = {
    adminApiKey: process.env.CLAWQL_API_KEY?.trim(),
    resolveAdminClaims: resolveEmaAdminClaims,
    requiredRole: process.env.CLAWQL_EMA_ADMIN_REQUIRED_ROLE?.trim() || "admin",
  };
  const emaAdminConfigured = Boolean(emaAdminAuth.adminApiKey || mcpOAuthRuntime || idJagIssuer);

  if (mcpOAuthRuntime || idJagIssuer) {
    clawqlAuthInbound ??= await import("clawql-auth");
    // createMcpOAuthFromEnv already warns; only re-warn for injected test/runtime hosts.
    if (mcpOAuthRuntime && injectedMcpOAuth) {
      Effect.runSync(warnIfMcpOAuthAuditDisabled(process.env));
      Effect.runSync(warnIfMcpOAuthHs256Only(process.env));
    }
    Effect.runSync(
      warnIfMcpOAuthAdminKeyMissing(process.env, {
        mcpOAuthEnabled: !!mcpOAuthRuntime,
        idJagIssuerEnabled: !!idJagIssuer,
      })
    );
    clawqlAuthInbound.attachMcpOAuthRoutes(app, mcpOAuthRuntime?.server ?? null, {
      wellKnown: mcpOAuthRuntime
        ? {
            issuer: mcpOAuthRuntime.config.issuer,
            resourceAudience: mcpOAuthRuntime.config.resourceAudience,
          }
        : undefined,
      jwks: mcpOAuthRuntime?.jwks,
      resolveAuthorizeClaims: mcpOAuthRuntime
        ? async (req) =>
            Effect.runPromise(resolveAtrClaimsFromHeadersEffect(req.headers, nonMcpAuthConfig))
        : undefined,
      emaAdmin:
        mcpOAuthRuntime && emaAdminConfigured
          ? {
              store: mcpOAuthRuntime.emaStore,
              ...emaAdminAuth,
            }
          : undefined,
      mcpClientsAdmin:
        mcpOAuthRuntime && emaAdminConfigured
          ? {
              registry: mcpOAuthRuntime.clientRegistry,
              ...emaAdminAuth,
            }
          : undefined,
      grantAdmin:
        mcpOAuthRuntime && emaAdminConfigured && mcpOAuthRuntime.config.grantKeyStore != null
          ? { ...emaAdminAuth }
          : undefined,
      idJagIssuer: idJagIssuer
        ? {
            service: idJagIssuer.service,
            connectors: idJagIssuer.connectors,
            defaultOrgId: idJagIssuer.material.orgId,
            ...emaAdminAuth,
          }
        : undefined,
    });
  }

  const { attachHostPasskeyRoutes, isPasskeyHttpEnabled } = await import("./passkey-http-host.js");
  if (isPasskeyHttpEnabled(process.env)) {
    await attachHostPasskeyRoutes(app, {
      adminAuth:
        emaAdminAuth.adminApiKey || mcpOAuthRuntime || idJagIssuer ? emaAdminAuth : undefined,
    });
  }

  if (!skipPaymentsAndNetworkRoutes()) {
    const { attachPaymentsWellKnownRoutes } = await import("clawql-payments/discovery");
    const { attachCreditsHateoasRoutes, attachProvisioningRoutes, CREDITS_PAGE_CSP } =
      await import("clawql-payments");
    const { attachMppOpenApiRoutes, isMppOpenApiEnabled } = await import("clawql-payments/mpp");
    const { attachGatewayRegistryRoutes } = await import("clawql-network");
    attachPaymentsWellKnownRoutes(app, { serverName: "ClawQL MCP" });
    // The strict policy blocks forms and styles. `/credits/org` keeps it: a new API key is
    // still put in its page address.
    app.use("/credits", securityHeadersWithCsp(CREDITS_PAGE_CSP, { except: /^\/org(?:\/|$)/i }));
    app.use("/credits", express.urlencoded({ extended: false }));
    attachCreditsHateoasRoutes(app, { authConfig: nonMcpAuthConfig });
    // Gap A gateway registry HTTP (Bearer CLAWQL_NETWORK_REGISTRY_TOKEN or PUBLIC=1)
    attachGatewayRegistryRoutes(app, {
      env: process.env,
      home: process.env.CLAWQL_HOME?.trim(),
    });
    // CPC internal provision / usage (Bearer CLAWQL_CPC_PROVISION_TOKEN; 503 if unset)
    attachProvisioningRoutes(app);
    if (isMppOpenApiEnabled(process.env)) {
      attachMppOpenApiRoutes(app, { serverName: "ClawQL MCP" });
    }
  }

  // Express sets req.route.path to the registered pattern, so a client cannot forge it.
  // Any other route, or none, gets the config that refuses hosted turn tokens.
  const turnTokenRoutes = new Set<unknown>([mcpPath, `${mcpPath}/discover`]);

  const failedTokenLimit = createFailedTokenLimit(authEventSink);
  const expiredTokens = new ExpiredTokens();
  type CheckedToken = {
    readonly config: GatewayAuthConfig;
    readonly claims: AtrClaims;
  };
  const checkedTokens = new WeakMap<express.Request, CheckedToken>();

  // The token of an MCP request is checked first, before its body is read.
  checkMcpToken = (req, res, next) => {
    if (!turnTokenRoutes.has(req.path) || req.method === "OPTIONS") {
      next();
      return;
    }
    checkRequestToken(req, res, gatewayAuthConfig, (claims) => {
      checkedTokens.set(req, { config: gatewayAuthConfig, claims });
      next();
    });
  };

  function applyGatewayAuth(
    req: import("express").Request,
    res: import("express").Response,
    next: import("express").NextFunction
  ): void {
    const authConfig = turnTokenRoutes.has(req.route?.path) ? gatewayAuthConfig : nonMcpAuthConfig;
    const checked = checkedTokens.get(req);
    if (checked?.config === authConfig) {
      acceptClaims(req, res, checked.claims, next);
      return;
    }
    checkRequestToken(req, res, authConfig, (claims) => acceptClaims(req, res, claims, next));
  }

  const resolveToken = (
    req: import("express").Request,
    authConfig: GatewayAuthConfig,
    report: AuthFailureReport
  ) =>
    Effect.runPromise(
      resolveAtrClaimsFromHeadersEffect(req.headers, authConfig).pipe(
        Effect.provideService(AuthFailureReportRef, report),
        Effect.map((claims) => ({ ok: true, claims }) as const),
        Effect.catch((err: GatewayAuthError) =>
          Effect.succeed({
            ok: false,
            error: err.status === 503 ? GATEWAY_AUTH_UNAVAILABLE_MESSAGE : err.reason,
            unavailable: err.status === 503,
          } as const)
        )
      )
    );

  function checkRequestToken(
    req: import("express").Request,
    res: import("express").Response,
    authConfig: GatewayAuthConfig,
    accept: (claims: AtrClaims) => void
  ): void {
    void (async () => {
      const known = expiredTokens.find(req);
      const report: AuthFailureReport = known?.report ?? {
        events: [],
        genuine: false,
        expired: false,
      };
      const result = known
        ? ({ ok: false, error: known.error, unavailable: false } as const)
        : await resolveToken(req, authConfig, report);
      if (!result.ok && report.expired && !known) expiredTokens.remember(req, result.error, report);
      const failed = !result.ok && !result.unavailable && hasToken(req);
      const tooMany = failed && !report.genuine ? failedTokenLimit.fail(req) : undefined;
      if (tooMany) {
        res.setHeader("Retry-After", String(tooMany.retryAfterSeconds));
        res.status(429).json({ error: "Too many requests with an invalid token" });
        return;
      }
      if (!failed || !report.genuine || failedTokenLimit.recordGenuine(req)) {
        for (const event of report.events) {
          Effect.runFork(emitAuthEventEffect(authEventSink, event));
        }
      }
      if (!result.ok) {
        if (result.unavailable) {
          writeGatewayAuthHttpFailure(res, result);
          return;
        }
        // MCP OAuth discovery challenge (RFC 9728): clients follow resource_metadata
        // to the protected-resource doc on this MCP origin.
        if (mcpOAuthRuntime) {
          clawqlAuthInbound ??= await import("clawql-auth");
          const { buildMcpWwwAuthenticateHeaderEffect, resolvePublicOriginEffect } =
            clawqlAuthInbound;
          const origin = await Effect.runPromise(
            resolvePublicOriginEffect({
              proto: req.get("x-forwarded-proto") ?? req.protocol,
              host: req.get("host") ?? "localhost",
            })
          );
          const wwwAuth = await Effect.runPromise(
            buildMcpWwwAuthenticateHeaderEffect({
              resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource`,
              error: "invalid_token",
              errorDescription: result.error,
            })
          );
          res.setHeader("WWW-Authenticate", wwwAuth);
        }
        res.status(401).json({ error: result.error });
        return;
      }
      accept(result.claims);
    })().catch((err: unknown) => {
      sendGenericClientError(res, 500, "clawql-mcp-http token check", err, "token check failed");
    });
  }

  function acceptClaims(
    req: import("express").Request,
    res: import("express").Response,
    claims: AtrClaims,
    next: import("express").NextFunction
  ): void {
    const trustedOrg = claims.orgId?.trim() || claims.tenantId?.trim() || "";
    if (trustedOrg) {
      const claimedOrg =
        (typeof req.headers["x-clawql-org-id"] === "string"
          ? req.headers["x-clawql-org-id"].trim()
          : "") ||
        (typeof req.headers["x-clawql-tenant-id"] === "string"
          ? req.headers["x-clawql-tenant-id"].trim()
          : "") ||
        (typeof req.query?.orgId === "string" ? req.query.orgId.trim() : "");
      if (claimedOrg && claimedOrg !== trustedOrg) {
        recordCrossOrgRefusalMetric("gateway");
        res.status(403).json({ error: "Cross-organization access refused", code: "org_mismatch" });
        return;
      }
    }
    (req as import("express").Request & { clawqlClaims?: AtrClaims }).clawqlClaims = claims;
    next();
  }

  // GraphQL is opt-in (audit 2.02). Legacy CLAWQL_HTTP_SKIP_GRAPHQL=1 still skips.
  const { assertHttpGraphqlAllowedEffect, httpGraphqlEnabledEffect } =
    await import("./mcp-http-graphql-gate.js");
  await Effect.runPromise(assertHttpGraphqlAllowedEffect(process.env));
  const enableGraphql = await Effect.runPromise(httpGraphqlEnabledEffect(process.env));
  if (!options.skipGraphqlAttach && enableGraphql) {
    const { attachGraphqlHttpToMcpApp } = await import("./graphql-http-attach.js");
    await attachGraphqlHttpToMcpApp(app, {
      auth: (req, res, next) => {
        applyGatewayAuth(req, res, () => {
          void (async () => {
            const claims = (
              req as import("express").Request & {
                clawqlClaims?: { tenantId?: string; orgId?: string };
              }
            ).clawqlClaims;
            if (await refuseHostedOrgWriteBilling(res, claims)) return;
            next();
          })();
        });
      },
    });
  }

  // Y1: outbound approve uses dedicated operator key / OIDC — not MCP gateway auth.
  if (!skipPaymentsAndNetworkRoutes()) {
    const { attachOutboundApproveRoutes } = await import("clawql-payments");
    attachOutboundApproveRoutes(app, { env: process.env });
  }

  if (httpMetricsEnabledForHttp()) {
    const metricsRateLimitPerMin = (() => {
      const parsed = Number.parseInt(process.env.CLAWQL_METRICS_RATE_LIMIT_PER_MIN ?? "120", 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 120;
    })();
    const metricsRateLimiter = rateLimit({
      windowMs: 60_000,
      max: metricsRateLimitPerMin,
      standardHeaders: true,
      legacyHeaders: false,
      handler: (_req, res) => {
        res.status(429).json({ error: "rate limit exceeded" });
      },
    });
    app.get("/metrics", metricsRateLimiter, async (req, res) => {
      const scrapeAuth = verifyMetricsScrapeAuth(req.headers.authorization, process.env);
      if (!scrapeAuth.ok) {
        res.status(scrapeAuth.status).json({ error: scrapeAuth.error });
        return;
      }
      try {
        await Effect.runPromise(refreshOperationalMetricsFromEnvEffect(process.env));
        const { body, contentType } = await renderPrometheusMetrics();
        res.setHeader("Content-Type", contentType);
        res.status(200).send(body);
      } catch (err: unknown) {
        sendGenericClientError(
          res,
          500,
          "clawql-mcp-http GET /metrics",
          err,
          "metrics unavailable"
        );
      }
    });
  }

  async function buildDetailedHealthPayload(): Promise<Record<string, unknown>> {
    const toolCalls = toolCallAuditHealth();
    const base: Record<string, unknown> = {
      status: toolCalls.status,
      transport: "streamable-http",
      endpoint: mcpPath,
      vault: getVaultStartupStatus(),
      mcp_sessions: transports.size,
      session_idle_ms: sessionIdleMs,
      session_max: sessionMax,
      worm: {
        enabled: isWormEnabled(),
        toolCalls,
        tier: process.env.CLAWQL_TIER?.trim() || "standard",
      },
    };
    try {
      const audit = await import("clawql-audit");
      const wormStatus = audit.getProcessWormBackendStatus?.() ?? null;
      if (wormStatus) {
        (base.worm as Record<string, unknown>).local = wormStatus.local;
        (base.worm as Record<string, unknown>).remote = wormStatus.remote;
        (base.worm as Record<string, unknown>).localDurable = wormStatus.localDurable;
        if (wormStatus.appendOnlyTriggers !== undefined) {
          (base.worm as Record<string, unknown>).appendOnlyTriggers = wormStatus.appendOnlyTriggers;
        }
      }
      if (typeof audit.getProcessWormAppendFailureCount === "function") {
        (base.worm as Record<string, unknown>).appendFailures =
          audit.getProcessWormAppendFailureCount();
      }
      const uploads = await Effect.runPromise(
        audit.processWormUploadStatusEffect().pipe(
          Effect.timeoutOption("2 seconds"),
          Effect.map(Option.getOrNull),
          Effect.catch(() => Effect.succeed({ error: "could not read the outbox" }))
        )
      );
      if (uploads) (base.worm as Record<string, unknown>).uploads = uploads;
      if (typeof audit.processWormRequiredFromEnv === "function") {
        (base.worm as Record<string, unknown>).required = audit.processWormRequiredFromEnv();
      }
      const bootState = Effect.runSync(audit.processWormBootState());
      (base.worm as Record<string, unknown>).running = bootState === "ready";
      if (bootState === "failed") {
        base.status = "degraded";
        (base.worm as Record<string, unknown>).problem =
          "WORM is not running yet, and its entries are not saved. The start is tried again every 30 seconds.";
      }
    } catch {
      /* clawql-audit optional at health */
    }
    if (nativeProtocolMetricsEnabled()) {
      base.nativeProtocolMetrics = getNativeProtocolMetricsSnapshot();
    }
    if (Effect.runSync(benchStatsEnabled())) {
      const stats = Effect.runSync(collectStreamMappingStats(transports));
      base.stream_mapping_entries = stats.stream_mapping_entries;
      base.request_to_stream_entries = stats.request_to_stream_entries;
    }
    if (process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS?.trim() === "1") {
      try {
        const { getObsidianVaultPath } = await import("clawql-memory/vault/config");
        const vault = getObsidianVaultPath();
        if (vault) {
          const {
            loadCuckooArtifactUpdatedAt,
            loadVaultMerkleSnapshotFromDb,
            memoryDbSyncEnabled,
          } = await import("clawql-memory/db/memory-db");
          if (memoryDbSyncEnabled()) {
            if (process.env.CLAWQL_MERKLE_ENABLED === "1") {
              base.merkleSnapshot = await loadVaultMerkleSnapshotFromDb(vault);
            }
            if (process.env.CLAWQL_CUCKOO_ENABLED === "1") {
              base.cuckooMembershipArtifactsEnabled = true;
              const { getCuckooMetricsSnapshot } = await import("clawql-core");
              base.cuckooMetrics = getCuckooMetricsSnapshot();
              base.cuckooFilterPersistedAt = await loadCuckooArtifactUpdatedAt(vault);
            }
          }
        }
      } catch {
        /* optional enrichment — ignore */
      }
    }
    return base;
  }

  // Audit 2.16: bare liveness only — detailed status behind auth on /health.
  app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.get("/health", applyGatewayAuth, async (_req, res) => {
    try {
      res.json(await buildDetailedHealthPayload());
    } catch (err: unknown) {
      sendGenericClientError(res, 500, "clawql-mcp-http GET /health", err, "health unavailable");
    }
  });

  const optionalFlags = options.optionalFlagsSnapshot ?? resolvePluginCompositionFlags();

  if (optionalFlags.enableHitlLabelStudio) {
    app.post("/hitl/label-studio/webhook", async (req, res) => {
      try {
        const { handleLabelStudioWebhookRequest } =
          await import("clawql-automation/hitl/label-studio");
        await handleLabelStudioWebhookRequest(req, res);
      } catch (err: unknown) {
        console.error("[clawql-mcp-http] POST /hitl/label-studio/webhook error:", err);
        if (!res.headersSent) {
          res.status(500).json({
            ok: false,
            error: "internal server error",
          });
        }
      }
    });
  }

  if (optionalFlags.enableConeshare) {
    app.post("/idp/coneshare/webhook", createWebhookRateLimiter(), async (req, res) => {
      try {
        const { handleConeshareWebhookRequest } = await import("./webhooks/coneshare-webhook.js");
        await handleConeshareWebhookRequest(req, res);
      } catch (err: unknown) {
        console.error("[clawql-mcp-http] POST /idp/coneshare/webhook error:", err);
        if (!res.headersSent) {
          res.status(500).json({
            ok: false,
            error: "internal server error",
          });
        }
      }
    });
  }

  if (optionalFlags.enableDocuments) {
    app.post("/idp/nextcloud/webhook", createWebhookRateLimiter(), async (req, res) => {
      try {
        const { handleNextcloudWebhookRequest } = await import("./webhooks/nextcloud-webhook.js");
        await handleNextcloudWebhookRequest(req, res);
      } catch (err: unknown) {
        console.error("[clawql-mcp-http] POST /idp/nextcloud/webhook error:", err);
        if (!res.headersSent) {
          res.status(500).json({
            ok: false,
            error: "internal server error",
          });
        }
      }
    });
  }

  const attachOptionalGatewayClaims = (req: import("express").Request): Promise<void> =>
    Effect.runPromise(
      resolveAtrClaimsFromHeadersEffect(req.headers, nonMcpAuthConfig).pipe(
        Effect.map((claims) => {
          (req as import("express").Request & { clawqlClaims?: typeof claims }).clawqlClaims =
            claims;
        }),
        Effect.catch(() => Effect.void)
      )
    );

  if (optionalFlags.enableDocuments) {
    app.post("/idp/archive/upload", createWebhookRateLimiter(), async (req, res) => {
      try {
        await attachOptionalGatewayClaims(req);
        const { handleIdpArchiveUploadRequest } = await import("./idp-archive-upload-http.js");
        await handleIdpArchiveUploadRequest(req, res);
      } catch (err: unknown) {
        console.error("[clawql-mcp-http] POST /idp/archive/upload error:", err);
        if (!res.headersSent) {
          res.status(500).json({
            ok: false,
            error: "internal server error",
          });
        }
      }
    });
  }

  if (optionalFlags.enableIdpPipeline) {
    app.post("/idp/pipeline/run", createWebhookRateLimiter(), async (req, res) => {
      try {
        await attachOptionalGatewayClaims(req);
        const { handleIdpPipelineRunRequest } = await import("./idp-pipeline-run-http.js");
        await handleIdpPipelineRunRequest(req, res);
      } catch (err: unknown) {
        console.error("[clawql-mcp-http] POST /idp/pipeline/run error:", err);
        if (!res.headersSent) {
          res.status(500).json({
            ok: false,
            error: "internal server error",
          });
        }
      }
    });
  }

  if (optionalFlags.enableLangfuseEval) {
    app.post("/observability/langfuse/webhook", createWebhookRateLimiter(), async (req, res) => {
      try {
        const { handleLangfuseEvalWebhookRequest } =
          await import("./webhooks/langfuse-eval-webhook.js");
        await handleLangfuseEvalWebhookRequest(req, res);
      } catch (err: unknown) {
        console.error("[clawql-mcp-http] POST /observability/langfuse/webhook error:", err);
        if (!res.headersSent) {
          res.status(500).json({
            ok: false,
            error: "internal server error",
          });
        }
      }
    });
  }

  if (optionalFlags.enableObservability) {
    const { attachObservabilityHttpRoutes } = await import("clawql-observability/http");
    attachObservabilityHttpRoutes(app, process.env);
  }

  // WebMCP draft bound execute — browser publish scripts POST here (§6).
  // Audit 2.03: never accept caller-supplied bindings (SSRF via formAction).
  app.post("/webmcp-draft/bound-execute", applyGatewayAuth, async (req, res) => {
    const claims = (
      req as import("express").Request & {
        clawqlClaims?: { tenantId?: string; orgId?: string };
      }
    ).clawqlClaims;
    if (await refuseHostedOrgWriteBilling(res, claims)) return;
    try {
      const body = (req.body ?? {}) as {
        toolName?: string;
        args?: Record<string, unknown>;
        versionId?: string;
      };
      const toolName = String(body.toolName ?? "");
      if (!toolName) {
        res.status(400).json({ ok: false, error: "toolName required" });
        return;
      }
      const { Effect, Layer } = await import("effect");
      const {
        BoundOperationInvokerHostLive,
        DraftStoreLive,
        DraftStoreService,
        executeBoundOperation,
        findBinding,
      } = await import("clawql-core");
      const { assertSafeSourceFetchUrl } = await import("clawql-api");
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* DraftStoreService;
          const version = body.versionId
            ? yield* store.getVersion(String(body.versionId))
            : yield* store.getActiveVersion();
          if (!version) {
            return yield* Effect.fail(new Error("no active published WebMCP version"));
          }
          const binding = findBinding(version.bindings, toolName);
          if (!binding) {
            return yield* Effect.fail(new Error(`no binding for tool ${toolName}`));
          }
          // Egress guard on forms bindings before any fetch.
          if (binding.formAction) {
            try {
              assertSafeSourceFetchUrl(binding.formAction);
            } catch {
              return yield* Effect.fail(new Error("bound execute target is not allowed"));
            }
          }
          return yield* executeBoundOperation(binding, body.args ?? {});
        }).pipe(Effect.provide(Layer.mergeAll(DraftStoreLive, BoundOperationInvokerHostLive)))
      );
      res.status(200).json(result);
    } catch (err: unknown) {
      sendGenericClientError(
        res,
        400,
        "clawql-mcp-http POST /webmcp-draft/bound-execute",
        err,
        "bound execute failed"
      );
    }
  });

  const mcpToolHits = new Map<string, number[]>();
  app.post(mcpPath, applyGatewayAuth, async (req, res) => {
    const limitRaw = process.env.CLAWQL_MCP_TOOL_RATE_LIMIT_PER_MIN?.trim();
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 0;
    if (Number.isFinite(limit) && limit > 0) {
      const auth = req.header("authorization") ?? "anonymous";
      const now = Date.now();
      const windowStart = now - 60_000;
      const hits = (mcpToolHits.get(auth) ?? []).filter((t) => t > windowStart);
      if (hits.length >= limit) {
        const retryAfter = Math.max(1, Math.ceil((hits[0]! + 60_000 - now) / 1000));
        res.setHeader("Retry-After", String(retryAfter));
        res.status(429).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Rate limit exceeded", retryAfterSeconds: retryAfter },
          id: null,
        });
        return;
      }
      hits.push(now);
      mcpToolHits.set(auth, hits);
    }
    const protocolVersion = resolveHttpMcpProtocolVersion(req.header("mcp-protocol-version"));
    res.setHeader("mcp-protocol-version", protocolVersion);

    const billingClaims = (req as import("express").Request & { clawqlClaims?: McpSessionClaims })
      .clawqlClaims;
    if (await refuseMcpBilling(req, res, billingClaims)) return;

    // MCP 2026-07-28 capability discovery — no session required.
    if (isDiscoverJsonRpc(req.body)) {
      const body = req.body as {
        id?: unknown;
        params?: {
          clientInfo?: { name?: string; version?: string };
          clientCapabilities?: Record<string, unknown>;
        };
      };
      const result = buildHttpDiscoverResponse({
        protocolVersion,
        clientInfo: body.params?.clientInfo,
        clientCapabilities: body.params?.clientCapabilities,
        extensions: await resolveChatgptDiscoverExtensions(),
      });
      res.status(200).json({
        jsonrpc: "2.0",
        id: body.id ?? null,
        result,
      });
      return;
    }

    // MCP Events (ChatGPT / draft Events spec) — same authenticated endpoint as tools.
    if (isMcpEventsJsonRpc(req.body)) {
      if (!mcpEventsEnvEnabled()) {
        const body = req.body as { id?: unknown };
        res.status(200).json({
          jsonrpc: "2.0",
          id: body.id ?? null,
          error: { code: -32601, message: "MCP Events disabled (CLAWQL_ENABLE_MCP_EVENTS=0)" },
        });
        return;
      }
      const body = req.body as {
        id?: unknown;
        method?: string;
        params?: unknown;
      };
      // Principal from verified claims only; caller headers are ignored unless
      // CLAWQL_TRUSTED_PROXY=1 (enterprise ingress that already authenticated).
      const claims = (
        req as import("express").Request & {
          clawqlClaims?: { sub?: string; tenantId?: string };
        }
      ).clawqlClaims;
      const trustedProxy = envFlagOn("CLAWQL_TRUSTED_PROXY");
      const principal =
        claims?.sub?.trim() ||
        (trustedProxy &&
          ((typeof req.header("x-clawql-principal") === "string" &&
            req.header("x-clawql-principal")?.trim()) ||
            (typeof req.header("x-clawql-atr-sub") === "string" &&
              req.header("x-clawql-atr-sub")?.trim()))) ||
        "anonymous";
      // Audit W3: tenant for events must come from verified claims, not filter args.
      const claimsTenant = claims?.tenantId?.trim() || undefined;
      try {
        const { handleMcpEventsJsonRpc } = await import("clawql-mcp-events");
        const { hostMcpEventsServiceLayer } = await import("../mcp/mcp-events-host.js");
        const rpc = await Effect.runPromise(
          handleMcpEventsJsonRpc(
            { jsonrpc: "2.0", id: body.id, method: body.method, params: body.params },
            principal,
            { claimsTenant }
          ).pipe(Effect.provide(hostMcpEventsServiceLayer()))
        );
        res.status(200).json(rpc);
      } catch (err: unknown) {
        console.error("[clawql-mcp-http] MCP Events error:", err);
        res.status(200).json({
          jsonrpc: "2.0",
          id: body.id ?? null,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal error",
          },
        });
      }
      return;
    }

    const sessionId = req.header("mcp-session-id");
    const useStateless = shouldUseStatelessHttpTransport(protocolVersion);
    /** Close after request — required for per-request (stateless) transports so they do not accumulate. */
    let closeTransportAfter = false;
    try {
      let transport: StreamableHTTPServerTransport | undefined;
      let sharedLabels: readonly string[] | undefined;
      if (sharedSessions && sessionId && !useStateless) {
        sharedLabels = await requireSharedSession(res, sessionId, billingClaims);
        if (!sharedLabels) return;
      }

      if (!useStateless && sessionId && transports.has(sessionId)) {
        if (!sessionOwners.allows(sessionId, billingClaims)) {
          refuseForeignMcpSession(res);
          return;
        }
        transport = transports.get(sessionId);
        if (sessionId) sessionIdle?.touch(sessionId);
      } else if (useStateless || sharedLabels) {
        // Per-request transport: MCP 2026-07-28, or a session opened on another gateway.
        const streamableJson = ["1", "true", "yes"].includes(
          (process.env.CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE ?? "").trim().toLowerCase()
        );
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: streamableJson,
        });
        const server = createRegisteredMcpServer();
        await server.connect(transport);
        if (sharedLabels) {
          sharedSessions?.saveLabelsBeforeSending(transport, () => sessionId, billingClaims);
        }
        closeTransportAfter = true;
      } else if (!sessionId && isInitializeRequest(req.body)) {
        if (!sessionOwners.canOpen(billingClaims)) {
          refuseForeignMcpSession(res);
          return;
        }
        sessionIdle?.sweep();
        if (transports.size >= sessionMax) {
          res.status(503).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: `Too many MCP sessions (max ${sessionMax}). Close idle clients or raise CLAWQL_MCP_SESSION_MAX.`,
            },
            id: null,
          });
          return;
        }
        const streamableJson = ["1", "true", "yes"].includes(
          (process.env.CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE ?? "").trim().toLowerCase()
        );
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: async (sid) => {
            await sharedSessions?.open(sid, billingClaims);
            transports.set(sid, transport!);
            sessionOwners.record(sid, billingClaims);
            sessionIdle?.touch(sid);
            // 8.0 session-scope hooks (spec §5) — fire-and-forget; never block init.
            void import("../composition/clawql-api-adapters.js")
              .then(({ getClawqlApi }) => {
                const api = getClawqlApi();
                return fireSessionStart({
                  hookRegistry: api.hookRegistry,
                  worm: api.worm,
                  sessionId: sid,
                });
              })
              .catch(() => undefined);
          },
          // JSON bodies instead of SSE for each POST — helps some MCP clients / proxies (e.g. Cursor + tight buffering).
          enableJsonResponse: streamableJson,
        });
        transport.onclose = () => {
          const sid = transport!.sessionId;
          if (sid) {
            transports.delete(sid);
            sessionOwners.forget(sid);
            clearSessionLabelsSync(sid);
            void import("../composition/clawql-api-adapters.js")
              .then(({ getClawqlApi }) => {
                const api = getClawqlApi();
                return fireSessionEnd({
                  hookRegistry: api.hookRegistry,
                  worm: api.worm,
                  sessionId: sid,
                });
              })
              .catch(() => undefined);
          }
        };

        const server = createRegisteredMcpServer();
        await server.connect(transport);
        sharedSessions?.saveLabelsBeforeSending(
          transport,
          () => transport?.sessionId,
          billingClaims
        );
      } else if (sessionId) {
        sessionNotFoundError(res, (req.body as { id?: unknown } | undefined)?.id);
        return;
      } else {
        jsonRpcError(
          res,
          "Bad Request: missing mcp-session-id, or initialize request required. For MCP 2026-07-28 send mcp-protocol-version: 2026-07-28."
        );
        return;
      }

      if (!transport) {
        jsonRpcError(res, "Bad Request: transport could not be resolved.");
        return;
      }
      // Scope from verified claims; header may only narrow when CLAWQL_TRUSTED_PROXY=1.
      const claimsForScope = (
        req as import("express").Request & {
          clawqlClaims?: {
            scope?: readonly string[];
            tenantId?: string;
            orgId?: string;
            sub?: string;
            virtualKeyId?: string;
            sessionId?: string;
            tokenUse?: string;
            aiProvider?: string;
            ownerUserId?: string;
            sessionIfcLabels?: readonly string[];
          };
        }
      ).clawqlClaims;
      const claimScope = claimsForScope?.scope;
      const tenantId = claimsForScope?.tenantId?.trim() || undefined;
      const claimSub = claimsForScope?.sub?.trim() || undefined;
      const atrToolsHeader = req.header("x-clawql-capability-tools")?.trim();
      const headerTokens = atrToolsHeader
        ? atrToolsHeader
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : undefined;
      const trustedProxyForScope = envFlagOn("CLAWQL_TRUSTED_PROXY");
      let atrScopeTokens: string[] | undefined;
      if (claimScope && claimScope.length > 0 && !claimScope.includes("*")) {
        atrScopeTokens =
          trustedProxyForScope && headerTokens?.length
            ? headerTokens.filter((t) => claimScope.includes(t))
            : [...claimScope];
      } else if (claimScope?.includes("*")) {
        atrScopeTokens = trustedProxyForScope && headerTokens?.length ? headerTokens : ["*"];
      } else if (claimsForScope) {
        // Authenticated with no scope claim → deny tools (empty list), not fail-open.
        atrScopeTokens = trustedProxyForScope && headerTokens?.length ? headerTokens : [];
      } else if (trustedProxyForScope && headerTokens?.length) {
        atrScopeTokens = headerTokens;
      } else {
        atrScopeTokens = undefined;
      }
      const mcpSession = mcpContextSessionId({
        transportSessionId:
          sessionId ?? (typeof transport.sessionId === "string" ? transport.sessionId : undefined),
        tokenUse: claimsForScope?.tokenUse,
        claimSessionId: claimsForScope?.sessionId,
      });
      if (sharedLabels) restoreSessionLabels({ tenantId, sessionId: mcpSession }, sharedLabels);
      if (
        claimsForScope?.tokenUse === "agent-chat-turn" &&
        Array.isArray(claimsForScope.sessionIfcLabels) &&
        claimsForScope.sessionIfcLabels.length > 0
      ) {
        const scoped = tenantScopedSessionId({ tenantId, sessionId: mcpSession });
        accumulateNativeToolReadAfterSuccess({
          toolName: "memory_recall",
          success: true,
          sessionId: scoped,
          extraLabels: claimsForScope.sessionIfcLabels,
        });
      }
      try {
        await prefetchOrgConnectionSecrets(tenantId);
        await runWithOptionalX402Context(req, () =>
          runWithAgentChatTurnContext(
            {
              tokenUse: claimsForScope?.tokenUse,
              orgId: claimsForScope?.orgId?.trim() || tenantId,
              sessionId: claimsForScope?.sessionId,
              sub: claimSub,
            },
            () =>
              runWithMcpRequestContext(
                {
                  sessionId: mcpSession,
                  atrScopeTokens,
                  tenantId,
                  orgId: claimsForScope?.orgId?.trim() || tenantId,
                  sub: claimSub,
                  keyId: claimsForScope?.virtualKeyId?.trim() || undefined,
                  agentId: claimSub,
                  aiProvider: claimsForScope?.aiProvider?.trim() || undefined,
                  ownerUserId: claimsForScope?.ownerUserId?.trim() || undefined,
                  tokenUse: claimsForScope?.tokenUse?.trim() || undefined,
                },
                () => transport!.handleRequest(req, res, req.body)
              )
          )
        );
      } finally {
        // SDK JSON-response mode leaves `_streamMapping` entries after resolveJson;
        // prune orphans so sessionful multiturn does not retain one entry per POST.
        if (!closeTransportAfter) {
          pruneOrphanJsonStreamMappings(transport);
        }
        if (closeTransportAfter) {
          await transport.close().catch(() => undefined);
        }
      }
    } catch (err: unknown) {
      console.error("[clawql-mcp-http] POST /mcp error:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // Explicit discover endpoint (blog / edge clients).
  app.post(`${mcpPath}/discover`, applyGatewayAuth, async (req, res) => {
    const protocolVersion = resolveHttpMcpProtocolVersion(
      req.header("mcp-protocol-version") ?? MCP_PROTOCOL_VERSION_2026_07_28
    );
    res.setHeader("mcp-protocol-version", protocolVersion);
    const body = (req.body ?? {}) as {
      clientInfo?: { name?: string; version?: string };
      clientCapabilities?: Record<string, unknown>;
    };
    res.status(200).json(
      buildHttpDiscoverResponse({
        protocolVersion,
        clientInfo: body.clientInfo,
        clientCapabilities: body.clientCapabilities,
        extensions: await resolveChatgptDiscoverExtensions(),
      })
    );
  });

  app.get(mcpPath, applyGatewayAuth, async (req, res) => {
    const sessionId = req.header("mcp-session-id");
    if (!sessionId) {
      jsonRpcError(res, "Bad Request: missing mcp-session-id.");
      return;
    }
    const getClaims = (
      req as import("express").Request & {
        clawqlClaims?: McpSessionClaims & { sessionId?: string; tokenUse?: string };
      }
    ).clawqlClaims;
    if (sharedSessions && !(await requireSharedSession(res, sessionId, getClaims))) return;
    const transport = transports.get(sessionId);
    if (!transport && sharedSessions) {
      // The session was opened on another gateway, which has the stream. MCP clients
      // carry on without the optional stream when they get a 405.
      res.status(405).setHeader("Allow", "POST, DELETE").end();
      return;
    }
    if (!transport) {
      sessionNotFoundError(res);
      return;
    }
    if (
      ["1", "true", "yes"].includes(
        (process.env.CLAWQL_MCP_DISABLE_STANDALONE_SSE ?? "").trim().toLowerCase()
      )
    ) {
      res.status(405).setHeader("Allow", "POST, DELETE").end();
      return;
    }
    if (!sessionOwners.allows(sessionId, getClaims)) {
      refuseForeignMcpSession(res);
      return;
    }
    sessionIdle?.touch(sessionId);
    await prefetchOrgConnectionSecrets(getClaims?.tenantId);
    await runWithOptionalX402Context(req, () =>
      runWithMcpRequestContext(
        {
          sessionId: mcpContextSessionId({
            transportSessionId: sessionId,
            tokenUse: getClaims?.tokenUse,
            claimSessionId: getClaims?.sessionId,
          }),
          tenantId: getClaims?.tenantId?.trim() || undefined,
          orgId: getClaims?.orgId?.trim() || getClaims?.tenantId?.trim() || undefined,
        },
        () => transport.handleRequest(req, res)
      )
    );
  });

  app.delete(mcpPath, applyGatewayAuth, async (req, res) => {
    const sessionId = req.header("mcp-session-id");
    if (!sessionId) {
      jsonRpcError(res, "Bad Request: missing mcp-session-id.");
      return;
    }
    const deleteClaims = (
      req as import("express").Request & {
        clawqlClaims?: McpSessionClaims & { sessionId?: string; tokenUse?: string };
      }
    ).clawqlClaims;
    if (sharedSessions) {
      if (!(await requireSharedSession(res, sessionId, deleteClaims))) return;
      await sharedSessions.close(sessionId, deleteClaims);
      if (!transports.has(sessionId)) {
        res.status(200).end();
        return;
      }
    }
    const transport = transports.get(sessionId);
    if (!transport) {
      sessionNotFoundError(res);
      return;
    }
    if (!sessionOwners.allows(sessionId, deleteClaims)) {
      refuseForeignMcpSession(res);
      return;
    }
    await prefetchOrgConnectionSecrets(deleteClaims?.tenantId);
    await runWithOptionalX402Context(req, () =>
      runWithMcpRequestContext(
        {
          sessionId: mcpContextSessionId({
            transportSessionId: sessionId,
            tokenUse: deleteClaims?.tokenUse,
            claimSessionId: deleteClaims?.sessionId,
          }),
          tenantId: deleteClaims?.tenantId?.trim() || undefined,
          orgId: deleteClaims?.orgId?.trim() || deleteClaims?.tenantId?.trim() || undefined,
        },
        () => transport.handleRequest(req, res)
      )
    );
  });

  return app;
}

export async function startMcpHttpServer(): Promise<void> {
  const gatewayStop = installGatewayStop();
  const { maybeInitOtelTracing } = await import("../observability/otel-tracing.js");
  await maybeInitOtelTracing();
  await maybeVerifyReleaseManifestAtStartup();
  registerSpecCacheShutdownHooks();
  const { resolvePluginCompositionFlags } = await import("../composition/resolve-plugin-flags.js");
  if (resolvePluginCompositionFlags().enableMemory) {
    const { registerPostgresPoolShutdownHooks } = await import("clawql-memory/vector/pgvector");
    registerPostgresPoolShutdownHooks();
  }
  const { ensureClawqlApi, registerClawqlApiShutdownHooks } =
    await import("../composition/clawql-api-adapters.js");
  registerClawqlApiShutdownHooks();
  await ensureClawqlApi();
  const { wireOptionalToolDeps } = await import("../mcp/tools.js");
  await wireOptionalToolDeps();
  await maybeConfigureMcpEventsProcessEmitter();
  const { ensureProcessWormHostBooted } = await import("../composition/process-worm-host.js");
  await ensureProcessWormHostBooted();

  const listenHost = process.env.MCP_HOST?.trim() || "127.0.0.1";
  const { Effect } = await import("effect");
  const { resolveAuthMode } = await import("clawql-auth/gateway");
  const authMode = await Effect.runPromise(resolveAuthMode());
  const { assertMcpHttpAuthBindPolicyEffect } = await import("./mcp-http-auth-bind.js");
  await Effect.runPromise(
    assertMcpHttpAuthBindPolicyEffect({ listenHost, authMode, env: process.env })
  );
  const { assertGatewayHostedStartupEffect } = await import("./gateway-hosted-startup.js");
  await Effect.runPromise(assertGatewayHostedStartupEffect(process.env));

  const app = await createMcpHttpApp({ host: listenHost });
  const { logStartupSummary } = await import("../host/startup-summary.js");
  await logStartupSummary();
  const { maybeStartGrpcMcpServer } = await import("mcp-grpc-transport");
  // Same composition as HTTP (virtual keys + MCP OAuth), not bare loadGatewayAuthConfig.
  const grpcAuthConfig = lastHttpGatewayAuthConfig ?? buildNonMcpGatewayAuthConfig(process.env);
  const grpcPromise = maybeStartGrpcMcpServer({
    createMcpServer: () => createRegisteredMcpServer(),
    authorizeMetadata: async (metadata) => {
      const headers: Record<string, string | undefined> = {};
      const map = metadata.getMap();
      for (const [key, value] of Object.entries(map)) {
        headers[key] =
          typeof value === "string"
            ? value
            : Buffer.isBuffer(value)
              ? value.toString("utf8")
              : String(value);
      }
      return Effect.runPromise(
        resolveAtrClaimsFromHeadersEffect(headers, grpcAuthConfig).pipe(
          Effect.map((claims) => ({
            ok: true as const,
            scope: claims.scope,
            tenantId: claims.tenantId,
            orgId: claims.orgId?.trim() || claims.tenantId,
            sub: claims.sub,
            aiProvider: claims.aiProvider?.trim() || undefined,
            ownerUserId: claims.ownerUserId?.trim() || undefined,
            tokenUse: claims.tokenUse?.trim() || undefined,
            keyId: claims.virtualKeyId?.trim() || undefined,
          })),
          Effect.catch(() => Effect.succeed(false as const))
        )
      ).then(async (result) => {
        if (result === false) return false;
        const billingOk = await hostedGrpcMetadataBillingAllows(
          { orgId: result.orgId, tenantId: result.tenantId },
          process.env
        );
        if (!billingOk) return false;
        return result;
      });
    },
    authorizeToolCall: async (ctx, { toolName, arguments: toolArguments }) =>
      hostedGrpcToolCallBillingAllows(
        grpcBillingClaimsFromAuthContext(ctx),
        toolName,
        toolArguments,
        process.env
      ),
    authorizeSessionJsonRpc: async (ctx, body) =>
      hostedGrpcSessionJsonRpcAllows(grpcBillingClaimsFromAuthContext(ctx), body, process.env),
    runWithAuthContext: (ctx, fn) => runWithMcpRequestContext(ctx, () => fn()),
  });

  const server = createServer(gatewayStop.listener(app));
  gatewayStop.attach({ http: server });
  server.listen(PORT, listenHost, LISTEN_BACKLOG, () => {
    const path = process.env.MCP_PATH?.trim() || DEFAULT_MCP_PATH;
    console.error(
      `[clawql-mcp-http] Streamable HTTP MCP listening on http://${listenHost}:${PORT}${path}`
    );
  });

  const grpc = await grpcPromise;
  if (grpc) {
    gatewayStop.attach({ http: server, grpc });
    const refl = grpc.reflectionEnabled ? " reflection=on" : "";
    console.error(
      `[clawql-mcp-http] gRPC listening on ${grpc.address} (mcp-grpc-transport ${grpc.version}; grpc.health.v1.Health, model_context_protocol.Mcp, mcp.transport.v1.Mcp.Session${refl})`
    );
  }
}
