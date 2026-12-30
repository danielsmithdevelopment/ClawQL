/**
 * Gateway auth composition for HTTP MCP — uses createClawQLAuth with WORM authEventSink.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  AuthFailureReportRef,
  createClawQLAuth,
  loadGatewayAuthConfig,
  type ApiKeyClaimsResolver,
  type AtrClaims,
  type ClawQLAuth,
  type GatewayAuthConfig,
} from "clawql-auth/gateway";
import {
  createAgentChatTurnBearerValidator,
  commitIssuedApiKeyOrgIndexRebuildEffect,
  findIssuedApiKeyStoreEffect,
  issuedApiKeyOrgIndexIsComplete,
  issuedApiKeyOrgIndexPath,
  parseApiKeySecretEffect,
  type IssuedApiKeyOrgIndexEntry,
} from "clawql-auth";
import {
  listPostgresJsonStatePaths,
  orgIdFromStatePath,
  readJsonObjectFile,
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
} from "clawql-core";
import { relative, resolve } from "node:path";
import { Effect } from "effect";
import { validateVirtualKey } from "clawql-inference/keys";
import { resolveHostAuthEventSink } from "./auth-process-worm-sink.js";

let gatewayAuth: ClawQLAuth | undefined;

/** Live map of issued-key store path → auth wrapper. Rebuilt on test reset. */
const issuedStores = new Map<string, ClawQLAuth>();
let issuedStoreEnv: NodeJS.ProcessEnv = process.env;

/**
 * Map clawql-inference virtual keys to ATR claims (tenantId = key.team).
 * Returns null when the secret is not a known virtual key so static CLAWQL_API_KEY can apply.
 */
export function createInferenceVirtualKeyClaimsResolver(
  env: NodeJS.ProcessEnv = process.env
): ApiKeyClaimsResolver {
  return async (presented, _headers, report) => {
    const result = await validateVirtualKey(presented, env);
    if (!result.ok) {
      if (report && (result.revoked || result.status !== 401)) report.genuine = true;
      if (result.status === 402 || result.status === 429) {
        return { ok: false, error: result.message };
      }
      return null;
    }
    return {
      ok: true,
      claims: {
        sub: result.context.id,
        role: "operator",
        scope: ["execute", "search", "memory"],
        tenantId: result.context.team,
        virtualKeyId: result.context.id,
      },
    };
  };
}

function truthyEnv(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

async function issuedStorePresent(path: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (shouldUsePostgresJsonState(path, env)) {
    return (await readJsonObjectFile(path, env)) !== null;
  }
  return existsSync(path);
}

function listOrgIssuedApiKeyStorePathsFromDisk(home: string): string[] {
  const orgsRoot = join(home, "orgs");
  if (!existsSync(orgsRoot)) return [];
  try {
    return readdirSync(orgsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(orgsRoot, d.name, "Auth", "api-keys.json"))
      .filter((p) => existsSync(p));
  } catch {
    return [];
  }
}

async function listOrgIssuedApiKeyStorePaths(
  home: string,
  env: NodeJS.ProcessEnv
): Promise<string[]> {
  if (stateDatabaseUrl(env)) {
    const rels = await listPostgresJsonStatePaths(env);
    return rels
      .filter((rel) => /^orgs\/[^/]+\/Auth\/api-keys\.json$/.test(rel))
      .map((rel) => join(home, rel));
  }
  return listOrgIssuedApiKeyStorePathsFromDisk(home);
}

async function resolveIssuedApiKeyStorePath(
  env: NodeJS.ProcessEnv,
  orgPaths?: string[]
): Promise<string | undefined> {
  const explicit = env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim();
  if (explicit) return explicit;
  if (env.CLAWQL_AUTH_ISSUED_API_KEYS?.trim() === "1") {
    const home = env.CLAWQL_HOME?.trim();
    if (home) return join(home, "Auth", "api-keys.json");
  }
  const home = env.CLAWQL_HOME?.trim();
  if (home) {
    const homeDefault = join(home, "Auth", "api-keys.json");
    if (await issuedStorePresent(homeDefault, env)) return homeDefault;
    // Shared multi-tenant console writes keys under orgs/<orgId>/Auth/api-keys.json.
    const listed = orgPaths ?? (await listOrgIssuedApiKeyStorePaths(home, env));
    if (listed[0]) return listed[0];
  }
  return undefined;
}

async function resolveIssuedApiKeyStorePaths(env: NodeJS.ProcessEnv): Promise<string[]> {
  const explicit = env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim();
  if (explicit) return [explicit];
  const home = env.CLAWQL_HOME?.trim();
  const orgPaths = home ? await listOrgIssuedApiKeyStorePaths(home, env) : [];
  const paths: string[] = [];
  const primary = await resolveIssuedApiKeyStorePath(env, orgPaths);
  if (primary) paths.push(primary);
  if (home && (truthyEnv(env.CLAWQL_MANAGED_MULTI_TENANT) || env.CLAWQL_MANAGED_ORG_ID?.trim())) {
    for (const p of orgPaths) {
      if (!paths.includes(p)) paths.push(p);
    }
  }
  return paths;
}

function createIssuedStoreAuth(path: string, env: NodeJS.ProcessEnv): ClawQLAuth {
  return createClawQLAuth({
    mode: "apiKey",
    apiKeyStorePath: path,
    apiKeyStoreEnv: env,
    authEventSink: resolveHostAuthEventSink(env),
  });
}

function addIssuedStoresForNewPaths(paths: string[], env: NodeJS.ProcessEnv): ClawQLAuth[] {
  const added: ClawQLAuth[] = [];
  for (const path of paths) {
    if (issuedStores.has(path)) continue;
    const auth = createIssuedStoreAuth(path, env);
    issuedStores.set(path, auth);
    added.push(auth);
  }
  return added;
}

function attachFirstIssuedStoreApiKeys(auth: ClawQLAuth): void {
  if (auth.apiKeys) return;
  const first = issuedStores.values().next().value;
  if (first?.apiKeys) {
    Object.defineProperty(auth, "apiKeys", { value: first.apiKeys, configurable: true });
  }
}

let indexRebuild: Promise<void> | null = null;
let indexRebuildHoldForTests: Promise<void> | null = null;
let indexRebuildCrashForTests = false;

/** Test helper: pause the rebuild until the returned release runs. */
export function holdIssuedKeyIndexRebuildForTests(): () => void {
  let release = (): void => undefined;
  indexRebuildHoldForTests = new Promise((resolveHold) => {
    release = resolveHold;
  });
  return () => {
    release();
    indexRebuildHoldForTests = null;
  };
}

/** Test helper: fail the next rebuild after the scan and before the save. */
export function crashIssuedKeyIndexRebuildForTests(): void {
  indexRebuildCrashForTests = true;
}

function indexEntryForStore(
  keyId: string,
  storePath: string,
  env: NodeJS.ProcessEnv
): IssuedApiKeyOrgIndexEntry | null {
  const home = resolveStateHome(env);
  const rel = relative(resolve(home), resolve(storePath)).split("\\").join("/");
  if (!rel || rel.startsWith("..")) return null;
  return { orgId: orgIdFromStatePath(storePath, home), path: rel };
}

async function rebuildIssuedKeyIndex(env: NodeJS.ProcessEnv): Promise<void> {
  const indexPath = issuedApiKeyOrgIndexPath(env);
  const started = await readJsonObjectFile(indexPath, env);
  const startedIds =
    started?.keys && typeof started.keys === "object" && !Array.isArray(started.keys)
      ? Object.keys(started.keys as Record<string, unknown>)
      : [];
  const scanned: Record<string, IssuedApiKeyOrgIndexEntry> = {};
  const paths = await resolveIssuedApiKeyStorePaths(env);
  for (const path of paths) {
    const body = await readJsonObjectFile(path, env);
    const keys = Array.isArray(body?.keys) ? body.keys : [];
    for (const raw of keys) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const rec = raw as { id?: unknown; revokedAt?: unknown };
      if (typeof rec.id !== "string" || rec.revokedAt) continue;
      const entry = indexEntryForStore(rec.id, path, env);
      if (entry) scanned[rec.id] = entry;
    }
  }
  if (indexRebuildHoldForTests) await indexRebuildHoldForTests;
  if (indexRebuildCrashForTests) {
    indexRebuildCrashForTests = false;
    throw new Error("Issued API key store unavailable");
  }
  await Effect.runPromise(commitIssuedApiKeyOrgIndexRebuildEffect({ scanned, startedIds, env }));
}

async function ensureIssuedKeyIndex(env: NodeJS.ProcessEnv): Promise<void> {
  const existing = await readJsonObjectFile(issuedApiKeyOrgIndexPath(env), env);
  if (issuedApiKeyOrgIndexIsComplete(existing)) return;
  if (!indexRebuild) {
    indexRebuild = rebuildIssuedKeyIndex(env).finally(() => {
      indexRebuild = null;
    });
  }
  const waitMs = Number(env.CLAWQL_API_KEY_INDEX_REBUILD_WAIT_MS ?? 30_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      indexRebuild,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Issued API key store unavailable")),
          Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 30_000
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function claimsFromIssuedStore(
  path: string,
  presented: string,
  headers: Parameters<ApiKeyClaimsResolver>[1],
  report: Parameters<ApiKeyClaimsResolver>[2],
  env: NodeJS.ProcessEnv
): Promise<Awaited<ReturnType<ApiKeyClaimsResolver>>> {
  let auth = issuedStores.get(path);
  if (!auth) {
    auth = createIssuedStoreAuth(path, env);
    issuedStores.set(path, auth);
  }
  return (await auth.apiKeys?.asClaimsResolver()(presented, headers, report)) ?? null;
}

/** Process-wide gateway auth (issued keys + WORM sink when configured). */
export function getClawqlGatewayAuth(env: NodeJS.ProcessEnv = process.env): ClawQLAuth {
  if (!gatewayAuth) {
    const base = Effect.runSync(loadGatewayAuthConfig(env));
    issuedStoreEnv = env;
    issuedStores.clear();
    const explicit = env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim();
    const home = env.CLAWQL_HOME?.trim();
    const orgPaths =
      home && !stateDatabaseUrl(env) ? listOrgIssuedApiKeyStorePathsFromDisk(home) : [];
    const paths: string[] = [];
    if (explicit) {
      paths.push(explicit);
    } else if (!stateDatabaseUrl(env)) {
      if (env.CLAWQL_AUTH_ISSUED_API_KEYS?.trim() === "1" && home) {
        paths.push(join(home, "Auth", "api-keys.json"));
      } else if (home) {
        const homeDefault = join(home, "Auth", "api-keys.json");
        if (existsSync(homeDefault)) paths.push(homeDefault);
        else if (orgPaths[0]) paths.push(orgPaths[0]);
      }
    }
    if (
      home &&
      !stateDatabaseUrl(env) &&
      (truthyEnv(env.CLAWQL_MANAGED_MULTI_TENANT) || env.CLAWQL_MANAGED_ORG_ID?.trim())
    ) {
      for (const p of orgPaths) {
        if (!paths.includes(p)) paths.push(p);
      }
    }
    addIssuedStoresForNewPaths(
      paths.filter((path) => !shouldUsePostgresJsonState(path, env)),
      env
    );
    const inference = createInferenceVirtualKeyClaimsResolver(env);
    gatewayAuth = createClawQLAuth({
      mode: base.mode,
      apiKey: base.apiKey,
      oidc: base.oidc,
      // Custom resolver walks every org store. Do not bind a single store here —
      // a not_found on the first file would otherwise fail closed before later orgs.
      apiKeyClaimsResolver: async (presented, headers, report) => {
        const parsed = await Effect.runPromise(parseApiKeySecretEffect(presented));
        if (!parsed) return inference(presented, headers, report);

        const explicit =
          issuedStoreEnv.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ??
          issuedStoreEnv.CLAWQL_API_KEYS_PATH?.trim();
        if (explicit) {
          const hit = await claimsFromIssuedStore(
            explicit,
            presented,
            headers,
            report,
            issuedStoreEnv
          );
          if (hit?.ok) return hit;
          if (hit && hit.ok === false) return { ok: false, error: "Issued API key rejected" };
          return inference(presented, headers, report);
        }

        const find = () =>
          Effect.runPromise(findIssuedApiKeyStoreEffect(parsed.id, issuedStoreEnv));
        let found = await find();
        if (!found.complete) {
          await ensureIssuedKeyIndex(issuedStoreEnv);
          found = await find();
        }
        const storePath = found.path;
        if (!storePath) {
          return { ok: false, error: "Issued API key rejected" };
        }
        const hit = await claimsFromIssuedStore(
          storePath,
          presented,
          headers,
          report,
          issuedStoreEnv
        );
        if (gatewayAuth) attachFirstIssuedStoreApiKeys(gatewayAuth);
        if (hit?.ok) return hit;
        if (hit && hit.ok === false) return { ok: false, error: "Issued API key rejected" };
        return { ok: false, error: "Issued API key rejected" };
      },
    });
    // Keep the first store on the process auth object for tests / WORM wiring.
    attachFirstIssuedStoreApiKeys(gatewayAuth);
  }
  return gatewayAuth;
}

/**
 * Compose Agent Chat turn-token validation ahead of MCP OAuth so a per-turn
 * org+session JWT is accepted without falling through to a static API key.
 */
export function composeGatewayBearerValidators(
  env: NodeJS.ProcessEnv = process.env,
  mcpOAuthValidator?: (bearer: string) => Effect.Effect<AtrClaims, unknown>
): ((bearer: string) => Effect.Effect<AtrClaims, unknown>) | undefined {
  const agentChat = createAgentChatTurnBearerValidator(env);
  if (!agentChat && !mcpOAuthValidator) return undefined;
  const tryNext = (bearer: string, err: unknown): Effect.Effect<AtrClaims, unknown> => {
    const reason =
      err && typeof err === "object" && "reason" in err
        ? String((err as { reason?: unknown }).reason ?? "")
        : String(err ?? "");
    // Strict agent-chat failures stay closed. Only fall through when the
    // bearer is not an agent-chat turn JWT (or cannot be checked as one).
    const fallthrough =
      reason === "not_agent_chat_turn_token" ||
      reason === "signing_not_configured" ||
      /unexpected .+ claim|issuer|audience|signature verification|JWSInvalid|Invalid Compact JWS|JWTExpired|exp.+claim|claim timestamp/i.test(
        reason
      );
    if (fallthrough && mcpOAuthValidator) return mcpOAuthValidator(bearer);
    if (fallthrough && !mcpOAuthValidator) return Effect.fail(err);
    return Effect.fail(err);
  };
  return (bearer) => {
    if (agentChat) {
      return agentChat(bearer).pipe(
        Effect.catch((err) =>
          // Signed by us and expired. The other checks could only say the same again.
          Effect.flatMap(AuthFailureReportRef, (report) =>
            report?.genuine ? Effect.fail(err) : tryNext(bearer, err)
          )
        )
      );
    }
    return mcpOAuthValidator!(bearer);
  };
}

export function buildGatewayAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  mcpOAuthValidator?: (bearer: string) => Effect.Effect<AtrClaims, unknown>
): GatewayAuthConfig {
  const config = getClawqlGatewayAuth(env).config;
  const composed = composeGatewayBearerValidators(env, mcpOAuthValidator);
  if (composed == null) return config;
  return { ...config, mcpOAuthValidator: composed };
}

/**
 * Auth for gateway routes other than Streamable HTTP MCP. In hosted multi-tenant
 * mode an Agent Chat turn token is refused here: the console hands it only to the
 * MCP endpoint, and these routes do not apply its per-chat session or taint labels.
 */
export function buildNonMcpGatewayAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  mcpOAuthValidator?: (bearer: string) => Effect.Effect<AtrClaims, unknown>
): GatewayAuthConfig {
  if (!truthyEnv(env.CLAWQL_MANAGED_MULTI_TENANT)) {
    return buildGatewayAuthConfig(env, mcpOAuthValidator);
  }
  const config = getClawqlGatewayAuth(env).config;
  return mcpOAuthValidator ? { ...config, mcpOAuthValidator } : config;
}

/** Test helper — rebuild auth on next get. */
export function resetClawqlGatewayAuthForTests(): void {
  gatewayAuth = undefined;
  issuedStores.clear();
  issuedStoreEnv = process.env;
  indexRebuild = null;
  indexRebuildHoldForTests = null;
  indexRebuildCrashForTests = false;
}
