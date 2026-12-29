/**
 * Who may use a Streamable HTTP MCP session (T36 F-02).
 *
 * A session belongs to the company plus the user or API key that opened it. A
 * colleague who learns the `mcp-session-id` must not be able to send into it
 * (POST), read its stream (GET), or close it (DELETE).
 */
import { isHostedGatewayMode } from "clawql-api";

export type McpSessionClaims = {
  readonly orgId?: string;
  readonly tenantId?: string;
  readonly sub?: string;
  /** Issued API key, inference virtual key, or OAuth grant id. */
  readonly virtualKeyId?: string;
};

export const MCP_SESSION_FORBIDDEN_MESSAGE =
  "Forbidden: this MCP session was not opened by this user or API key.";

/**
 * Stable owner key, or `undefined` when the caller cannot be identified.
 *
 * Both the key id and the subject are part of the owner: several keys can share
 * one subject, and legacy OAuth tokens can share one client id across users.
 * Hosted mode also needs a company, except when the deployment is bound to one.
 */
export function mcpSessionOwnerKey(
  claims: McpSessionClaims | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const sub = claims?.sub?.trim() ?? "";
  const keyId = claims?.virtualKeyId?.trim() ?? "";
  if (!sub && !keyId) return undefined;
  const org =
    claims?.orgId?.trim() || claims?.tenantId?.trim() || env.CLAWQL_MANAGED_ORG_ID?.trim() || "";
  if (!org && isHostedGatewayMode(env)) return undefined;
  return JSON.stringify([org, keyId, sub]);
}

export type McpSessionOwners = {
  /** False when hosted mode cannot name an owner; the session must not be opened. */
  readonly canOpen: (claims: McpSessionClaims | undefined) => boolean;
  readonly record: (sessionId: string, claims: McpSessionClaims | undefined) => void;
  readonly allows: (sessionId: string, claims: McpSessionClaims | undefined) => boolean;
  readonly forget: (sessionId: string) => void;
};

export function createMcpSessionOwners(env: NodeJS.ProcessEnv = process.env): McpSessionOwners {
  const owners = new Map<string, string>();
  return {
    canOpen: (claims) => !isHostedGatewayMode(env) || mcpSessionOwnerKey(claims, env) !== undefined,
    record: (sessionId, claims) => {
      const owner = mcpSessionOwnerKey(claims, env);
      if (owner) owners.set(sessionId, owner);
    },
    allows: (sessionId, claims) => {
      const owner = owners.get(sessionId);
      if (owner === undefined) return !isHostedGatewayMode(env);
      return mcpSessionOwnerKey(claims, env) === owner;
    },
    forget: (sessionId) => {
      owners.delete(sessionId);
    },
  };
}
