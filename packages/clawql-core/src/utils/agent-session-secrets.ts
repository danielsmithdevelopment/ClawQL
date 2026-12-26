/**
 * Encrypt Agent Chat thread secret fields with the existing connection-secret
 * AES-GCM scheme. Message text, parked arguments, command output, diffs, and
 * browser captures are not stored as plain JSON.
 */

import {
  CONNECTION_SECRETS_ENC_PREFIX,
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "./connection-secrets-crypto.js";

export const AGENT_SESSION_INDEX_KIND = "agent-session-index";
export const AGENT_SESSION_THREAD_KIND = "agent-session-thread";

const SESSION_SECRET_FIELDS = [
  "messages",
  "queued",
  "pendingPermission",
  "lastCommandResult",
  "lastBrowserCapture",
  "browserCaptures",
  "changes",
  "activity",
  "pullRequest",
] as const;

export function agentSessionOrgAad(orgId: string | null | undefined): string {
  const trimmed = orgId?.trim();
  return trimmed || "host";
}

export function isSafeAgentSessionId(id: string): boolean {
  return /^[A-Za-z0-9._-]{1,128}$/.test(id);
}

function isEncryptedStateSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(CONNECTION_SECRETS_ENC_PREFIX);
}

function threadAad(orgId: string, sessionId: string): { orgId: string; accountId: string } {
  return { orgId: agentSessionOrgAad(orgId), accountId: `agent-session:${sessionId}` };
}

export function encryptAgentSessionThread(
  session: Record<string, unknown>,
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  const id = typeof session.id === "string" ? session.id.trim() : "";
  if (!id || !isSafeAgentSessionId(id)) {
    throw new Error(`invalid agent session id: ${id || "(empty)"}`);
  }
  if (
    typeof session.encryptedSecrets === "string" &&
    isEncryptedStateSecret(session.encryptedSecrets)
  ) {
    return {
      ...session,
      kind: AGENT_SESSION_THREAD_KIND,
      id,
    };
  }
  const secrets: Record<string, unknown> = {};
  const next: Record<string, unknown> = { ...session, kind: AGENT_SESSION_THREAD_KIND, id };
  for (const field of SESSION_SECRET_FIELDS) {
    if (field in next) {
      secrets[field] = next[field];
      delete next[field];
    }
  }
  next.queuedCount = Array.isArray(secrets.queued) ? secrets.queued.length : 0;
  next.encryptedSecrets = encryptConnectionSecret(
    JSON.stringify(secrets),
    env,
    threadAad(agentSessionOrgAad(orgId), id)
  );
  return next;
}

export function decryptAgentSessionThread(
  row: Record<string, unknown>,
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id) {
    throw new Error("corrupt agent session thread (missing id)");
  }
  if (!isEncryptedStateSecret(row.encryptedSecrets)) {
    const { kind: _kind, encryptedSecrets: _enc, ...rest } = row;
    return rest;
  }
  const parsed: unknown = JSON.parse(
    decryptConnectionSecret(row.encryptedSecrets, env, threadAad(agentSessionOrgAad(orgId), id))
  );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`corrupt agent session secrets: ${id}`);
  }
  const { kind: _kind, encryptedSecrets: _enc, ...meta } = row;
  return { ...meta, ...(parsed as Record<string, unknown>), id };
}

export function agentSessionIndexBody(sessionIds: readonly string[]): Record<string, unknown> {
  return {
    version: 2,
    kind: AGENT_SESSION_INDEX_KIND,
    sessionIds: [...sessionIds],
  };
}

export function parseAgentSessionIndex(body: Record<string, unknown> | null): string[] {
  if (!body) return [];
  if (Array.isArray(body.sessions)) {
    throw new Error("agent session journal row is a combined file; run state migrate --from-files");
  }
  if (!Array.isArray(body.sessionIds)) return [];
  return body.sessionIds.filter(
    (id): id is string => typeof id === "string" && isSafeAgentSessionId(id)
  );
}
