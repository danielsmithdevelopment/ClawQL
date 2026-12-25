/**
 * Gateway auth composition for HTTP MCP — uses createClawQLAuth with WORM authEventSink.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  createClawQLAuth,
  loadGatewayAuthConfig,
  type ApiKeyClaimsResolver,
  type AtrClaims,
  type ClawQLAuth,
  type GatewayAuthConfig,
} from "clawql-auth/gateway";
import { createAgentChatTurnBearerValidator } from "clawql-auth";
import {
  listPostgresJsonStatePaths,
  readJsonObjectFile,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
} from "clawql-core";
import { Effect } from "effect";
import { validateVirtualKey } from "clawql-inference/keys";
import { resolveHostAuthEventSink } from "./auth-process-worm-sink.js";

let gatewayAuth: ClawQLAuth | undefined;

const ISSUED_STORE_RESCAN_MIN_INTERVAL_MS = 1000;

/** Live map of issued-key store path → auth wrapper. Rebuilt on test reset. */
const issuedStores = new Map<string, ClawQLAuth>();
let issuedStoreEnv: NodeJS.ProcessEnv = process.env;
let lastIssuedStoreRescanAtMs = 0;

/**
 * Map clawql-inference virtual keys to ATR claims (tenantId = key.team).
 * Returns null when the secret is not a known virtual key so static CLAWQL_API_KEY can apply.
 */
export function createInferenceVirtualKeyClaimsResolver(
  env: NodeJS.ProcessEnv = process.env
): ApiKeyClaimsResolver {
  return (presented) => {
    const result = validateVirtualKey(presented, env);
    if (!result.ok) {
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

async function issuedStorePresent(path: string): Promise<boolean> {
  if (shouldUsePostgresJsonState(path)) {
    return (await readJsonObjectFile(path)) !== null;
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

async function listOrgIssuedApiKeyStorePaths(home: string): Promise<string[]> {
  if (stateDatabaseUrl()) {
    const rels = await listPostgresJsonStatePaths();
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
    if (await issuedStorePresent(homeDefault)) return homeDefault;
    // Shared multi-tenant console writes keys under orgs/<orgId>/Auth/api-keys.json.
    const listed = orgPaths ?? (await listOrgIssuedApiKeyStorePaths(home));
    if (listed[0]) return listed[0];
  }
  return undefined;
}

async function resolveIssuedApiKeyStorePaths(env: NodeJS.ProcessEnv): Promise<string[]> {
  const explicit = env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim();
  if (explicit) return [explicit];
  const home = env.CLAWQL_HOME?.trim();
  const orgPaths = home ? await listOrgIssuedApiKeyStorePaths(home) : [];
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
    authEventSink: resolveHostAuthEventSink(env),
  });
}

async function dropIssuedStoresMissingFiles(): Promise<void> {
  for (const path of [...issuedStores.keys()]) {
    if (!(await issuedStorePresent(path))) issuedStores.delete(path);
  }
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

async function tryIssuedStoreClaims(
  stores: Iterable<ClawQLAuth>,
  presented: string,
  headers: Parameters<ApiKeyClaimsResolver>[1]
): Promise<{
  hit: Awaited<ReturnType<ApiKeyClaimsResolver>>;
  sawIssuedMiss: boolean;
}> {
  let sawIssuedMiss = false;
  for (const auth of stores) {
    const hit = (await auth.apiKeys?.asClaimsResolver()(presented, headers)) ?? null;
    if (hit?.ok) return { hit, sawIssuedMiss };
    if (hit && hit.ok === false) sawIssuedMiss = true;
  }
  return { hit: null, sawIssuedMiss };
}

async function rescanIssuedStoresForMiss(): Promise<ClawQLAuth[]> {
  const now = Date.now();
  if (
    lastIssuedStoreRescanAtMs !== 0 &&
    now - lastIssuedStoreRescanAtMs < ISSUED_STORE_RESCAN_MIN_INTERVAL_MS
  ) {
    return [];
  }
  lastIssuedStoreRescanAtMs = now;
  await dropIssuedStoresMissingFiles();
  return addIssuedStoresForNewPaths(
    await resolveIssuedApiKeyStorePaths(issuedStoreEnv),
    issuedStoreEnv
  );
}

/** Process-wide gateway auth (issued keys + WORM sink when configured). */
export function getClawqlGatewayAuth(env: NodeJS.ProcessEnv = process.env): ClawQLAuth {
  if (!gatewayAuth) {
    const base = Effect.runSync(loadGatewayAuthConfig(env));
    issuedStoreEnv = env;
    issuedStores.clear();
    lastIssuedStoreRescanAtMs = 0;
    const explicit = env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim();
    const home = env.CLAWQL_HOME?.trim();
    const orgPaths = home && !stateDatabaseUrl() ? listOrgIssuedApiKeyStorePathsFromDisk(home) : [];
    const paths: string[] = [];
    if (explicit) {
      paths.push(explicit);
    } else if (!stateDatabaseUrl()) {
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
      !stateDatabaseUrl() &&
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
      apiKeyClaimsResolver: async (presented, headers) => {
        await dropIssuedStoresMissingFiles();
        if (issuedStores.size === 0) {
          addIssuedStoresForNewPaths(
            await resolveIssuedApiKeyStorePaths(issuedStoreEnv),
            issuedStoreEnv
          );
        }
        const known = await tryIssuedStoreClaims(issuedStores.values(), presented, headers);
        if (known.hit?.ok) return known.hit;
        let sawIssuedMiss = known.sawIssuedMiss;
        const added = await rescanIssuedStoresForMiss();
        if (gatewayAuth) attachFirstIssuedStoreApiKeys(gatewayAuth);
        const fresh = await tryIssuedStoreClaims(added, presented, headers);
        if (fresh.hit?.ok) return fresh.hit;
        if (fresh.sawIssuedMiss) sawIssuedMiss = true;
        if (sawIssuedMiss) {
          return { ok: false, error: "Issued API key rejected" };
        }
        return inference(presented, headers);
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
  return (bearer) => {
    if (agentChat) {
      return agentChat(bearer).pipe(
        Effect.catch((err) => {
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
        })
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

/** Test helper — rebuild auth on next get. */
export function resetClawqlGatewayAuthForTests(): void {
  gatewayAuth = undefined;
  issuedStores.clear();
  issuedStoreEnv = process.env;
  lastIssuedStoreRescanAtMs = 0;
}
