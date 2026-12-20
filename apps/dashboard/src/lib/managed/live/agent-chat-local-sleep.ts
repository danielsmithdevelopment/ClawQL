/**
 * Classify a local-model completion failure as likely OS sleep or a stopped
 * endpoint, distinct from a ClawQL defect.
 */
import { Effect } from "effect";

export const LOCAL_VERIFY_WINDOW_MS = 15_000;

export type LocalEndpointFailureKind = "sleep_or_stopped" | "other";

export type LocalEndpointFailureClass = {
  readonly kind: LocalEndpointFailureKind;
  readonly message: string;
  readonly code: string | null;
};

const lastVerifyAtByBase = new Map<string, number>();

export function rememberLocalModelVerifySuccess(baseUrl: string, atMs: number = Date.now()): void {
  lastVerifyAtByBase.set(normalizeBase(baseUrl), atMs);
}

export function lastLocalModelVerifyAt(baseUrl: string): number | null {
  return lastVerifyAtByBase.get(normalizeBase(baseUrl)) ?? null;
}

export function resetLocalModelVerifyClockForTests(): void {
  lastVerifyAtByBase.clear();
}

export function localSleepSettingsHint(platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return "On macOS, check Energy Saver and consider `caffeinate` while a local turn is running.";
  }
  if (platform === "linux") {
    return "On Linux, check systemd sleep (`systemctl status sleep.target`) so the machine does not suspend the local model server.";
  }
  return "Check this computer's sleep settings so the local model server stays reachable.";
}

export function localFetchErrorCode(cause: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const row = current as {
      readonly code?: unknown;
      readonly name?: unknown;
      readonly cause?: unknown;
      readonly message?: unknown;
    };
    if (typeof row.code === "string" && row.code.trim()) return row.code.trim();
    if (row.name === "AbortError" || row.name === "TimeoutError") return "ETIMEDOUT";
    if (typeof row.message === "string") {
      if (/\bETIMEDOUT\b/.test(row.message)) return "ETIMEDOUT";
      if (/\bECONNREFUSED\b/.test(row.message)) return "ECONNREFUSED";
      if (/\bECONNRESET\b/.test(row.message)) return "ECONNRESET";
    }
    current = row.cause;
  }
  if (typeof cause === "string") {
    if (/\bETIMEDOUT\b/.test(cause)) return "ETIMEDOUT";
    if (/\bECONNREFUSED\b/.test(cause)) return "ECONNREFUSED";
  }
  return null;
}

export function isLocalTimeoutOrConnectionError(cause: unknown): boolean {
  const code = localFetchErrorCode(cause);
  if (
    code === "ETIMEDOUT" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT"
  ) {
    return true;
  }
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  return /fetch failed|timed out|timeout|network/i.test(message);
}

export function classifyLocalCompletionFailure(input: {
  readonly error: unknown;
  readonly lastSuccessAt: number | null;
  readonly now?: number;
  readonly platform?: NodeJS.Platform;
  readonly windowMs?: number;
}): LocalEndpointFailureClass {
  const original =
    input.error instanceof Error
      ? input.error.message
      : String(input.error ?? "Local model failed");
  const code = localFetchErrorCode(input.error);
  if (!isLocalTimeoutOrConnectionError(input.error)) {
    return { kind: "other", message: original, code };
  }
  if (input.lastSuccessAt == null) {
    return { kind: "other", message: original, code };
  }
  const now = input.now ?? Date.now();
  const windowMs = input.windowMs ?? LOCAL_VERIFY_WINDOW_MS;
  const stale = now - input.lastSuccessAt > windowMs;
  const refusedOrTimedOut = code === "ETIMEDOUT" || code === "ECONNREFUSED";
  if (!stale && !refusedOrTimedOut) {
    return { kind: "other", message: original, code };
  }
  const platform = input.platform ?? process.platform;
  const hint = localSleepSettingsHint(platform);
  return {
    kind: "sleep_or_stopped",
    code,
    message: `Likely sleep or a stopped local model endpoint, not a ClawQL defect. ${hint}`,
  };
}

export const classifyLocalCompletionFailureEffect = (input: {
  readonly error: unknown;
  readonly lastSuccessAt: number | null;
  readonly now?: number;
  readonly platform?: NodeJS.Platform;
  readonly windowMs?: number;
}): Effect.Effect<LocalEndpointFailureClass> =>
  Effect.succeed(classifyLocalCompletionFailure(input));

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/$/, "");
}
