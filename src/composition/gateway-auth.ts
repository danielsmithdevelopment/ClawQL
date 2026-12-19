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
import { Effect } from "effect";
import { validateVirtualKey } from "clawql-inference/keys";
import { resolveHostAuthEventSink } from "./auth-process-worm-sink.js";

let gatewayAuth: ClawQLAuth | undefined;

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

function listOrgIssuedApiKeyStorePaths(home: string): string[] {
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

function resolveIssuedApiKeyStorePath(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim();
  if (explicit) return explicit;
  if (env.CLAWQL_AUTH_ISSUED_API_KEYS?.trim() === "1") {
    const home = env.CLAWQL_HOME?.trim();
    if (home) return join(home, "Auth", "api-keys.json");
  }
  const home = env.CLAWQL_HOME?.trim();
  if (home) {
    const homeDefault = join(home, "Auth", "api-keys.json");
    if (existsSync(homeDefault)) return homeDefault;
    // Shared multi-tenant console writes keys under orgs/<orgId>/Auth/api-keys.json.
    const orgPaths = listOrgIssuedApiKeyStorePaths(home);
    if (orgPaths[0]) return orgPaths[0];
  }
  return undefined;
}

function resolveIssuedApiKeyStorePaths(env: NodeJS.ProcessEnv): string[] {
  const explicit = env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim();
  if (explicit) return [explicit];
  const home = env.CLAWQL_HOME?.trim();
  const paths: string[] = [];
  const primary = resolveIssuedApiKeyStorePath(env);
  if (primary) paths.push(primary);
  if (home && (truthyEnv(env.CLAWQL_MANAGED_MULTI_TENANT) || env.CLAWQL_MANAGED_ORG_ID?.trim())) {
    for (const p of listOrgIssuedApiKeyStorePaths(home)) {
      if (!paths.includes(p)) paths.push(p);
    }
  }
  return paths;
}

/** Process-wide gateway auth (issued keys + WORM sink when configured). */
export function getClawqlGatewayAuth(env: NodeJS.ProcessEnv = process.env): ClawQLAuth {
  if (!gatewayAuth) {
    const base = Effect.runSync(loadGatewayAuthConfig(env));
    const storePaths = resolveIssuedApiKeyStorePaths(env);
    const issuedStores = storePaths.map((path) =>
      createClawQLAuth({
        mode: "apiKey",
        apiKeyStorePath: path,
        authEventSink: resolveHostAuthEventSink(env),
      })
    );
    const inference = createInferenceVirtualKeyClaimsResolver(env);
    gatewayAuth = createClawQLAuth({
      mode: base.mode,
      apiKey: base.apiKey,
      oidc: base.oidc,
      // Custom resolver walks every org store. Do not bind a single store here —
      // a not_found on the first file would otherwise fail closed before later orgs.
      apiKeyClaimsResolver: (presented, headers) => {
        let sawIssuedMiss = false;
        for (const auth of issuedStores) {
          const hit = auth.apiKeys?.asClaimsResolver()(presented, headers);
          if (hit?.ok) return hit;
          if (hit && hit.ok === false) sawIssuedMiss = true;
        }
        if (sawIssuedMiss) {
          return { ok: false, error: "Issued API key rejected" };
        }
        return inference(presented, headers);
      },
    });
    // Keep the first store on the process auth object for tests / WORM wiring.
    if (issuedStores[0]?.apiKeys) {
      Object.defineProperty(gatewayAuth, "apiKeys", { value: issuedStores[0].apiKeys });
    }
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
}
