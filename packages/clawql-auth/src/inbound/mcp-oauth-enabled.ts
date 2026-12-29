/**
 * Whether env turns on the MCP OAuth server. One rule for the gateway's startup
 * gate, the OAuth runtime and its startup warnings. No dependencies, so the
 * gateway can check it without loading the OAuth code.
 */

import { isManagedMultiTenant } from "../connection-secrets-env-lookup.js";

function envFlag(name: string, env: NodeJS.ProcessEnv): boolean {
  const v = env[name]?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/**
 * `CLAWQL_MCP_OAUTH_ENABLED=1` or `CLAWQL_MCP_OAUTH=1` always turns it on, and so
 * does an RS256 signing key. The shared `CLAWQL_MCP_OAUTH_SIGNING_SECRET` turns it
 * on only outside hosted multi-tenant mode: hosted mode always has that secret to
 * sign Agent Chat turn tokens, which work without the OAuth server.
 */
export function isMcpOAuthEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (envFlag("CLAWQL_MCP_OAUTH_ENABLED", env) || envFlag("CLAWQL_MCP_OAUTH", env)) return true;
  if (
    env.CLAWQL_MCP_OAUTH_SIGNING_PRIVATE_KEY_PEM?.trim() ||
    env.CLAWQL_MCP_OAUTH_SIGNING_PRIVATE_KEY_PEM_PATH?.trim()
  ) {
    return true;
  }
  return Boolean(env.CLAWQL_MCP_OAUTH_SIGNING_SECRET?.trim()) && !isManagedMultiTenant(env);
}
