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

export function buildGatewayAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  mcpOAuthValidator?: (bearer: string) => Effect.Effect<AtrClaims, unknown>
): GatewayAuthConfig {
  const config = getClawqlGatewayAuth(env).config;
  if (mcpOAuthValidator == null) return config;
  return { ...config, mcpOAuthValidator };
}

/** Test helper — rebuild auth on next get. */
export function resetClawqlGatewayAuthForTests(): void {
  gatewayAuth = undefined;
}
