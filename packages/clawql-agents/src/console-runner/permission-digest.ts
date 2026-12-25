/**
 * One digest for a parked coding-agent permission.
 * The runner and the console both hash the same JSON, so a changed argument
 * cannot be approved by an old decision.
 */
import { createHash } from "node:crypto";

export function permissionArgumentDigest(input: unknown): string {
  const canonical = JSON.stringify(input ?? null);
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

/**
 * How long a parked permission waits for a person before fail-closed reject-once.
 * Default 30 minutes. Override with CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS (ms, >= 50).
 */
export function permissionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS ?? "");
  if (Number.isFinite(raw) && raw >= 50) return raw;
  return 30 * 60_000;
}

const SECRET_KEY = /token|secret|password|authorization|api[_-]?key|credential|private[_-]?key/i;
const ARGUMENT_LIMIT = 16 * 1024;

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(child);
  }
  return out;
}

/** Tool title and arguments for a permission request. Secrets are removed. Max 16 KB. */
export function permissionRequestDetails(params: Record<string, unknown> | undefined): {
  readonly title: string;
  readonly argumentsJson: string;
  readonly argumentDigest: string;
} {
  const toolCall =
    params && typeof params.toolCall === "object" && params.toolCall
      ? (params.toolCall as Record<string, unknown>)
      : null;
  const titleRaw =
    (typeof params?.title === "string" && params.title) ||
    (typeof toolCall?.title === "string" && toolCall.title) ||
    (typeof params?.prompt === "string" && params.prompt) ||
    "Allow this tool?";
  const rawArgs =
    params?.rawInput ??
    params?.arguments ??
    toolCall?.rawInput ??
    toolCall?.arguments ??
    params ??
    null;
  let argumentsJson = JSON.stringify(redact(rawArgs) ?? null);
  if (argumentsJson.length > ARGUMENT_LIMIT) {
    argumentsJson = `${argumentsJson.slice(0, ARGUMENT_LIMIT - 1)}…`;
  }
  return {
    title: titleRaw.trim().slice(0, 200) || "Allow this tool?",
    argumentsJson,
    argumentDigest: permissionArgumentDigest(params ?? null),
  };
}
