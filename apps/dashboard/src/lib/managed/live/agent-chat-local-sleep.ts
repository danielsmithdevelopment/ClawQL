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

export function localFetchCauseText(cause: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const row = current as {
      readonly code?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
    };
    if (typeof row.code === "string" && row.code.trim()) parts.push(row.code.trim());
    if (typeof row.message === "string" && row.message.trim()) parts.push(row.message.trim());
    current = row.cause;
  }
  if (typeof cause === "string" && cause.trim()) parts.push(cause.trim());
  return parts.join(" ");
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
    message: `Likely sleep or a stopped local model endpoint, not an Ontologiql defect. ${hint}`,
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

export type LocalChatProbe = {
  readonly healthOk: boolean;
  readonly healthStatus: number | null;
  readonly timedOut: boolean;
  readonly error: string | null;
};

/**
 * Turn a local completion failure into a sentence a person can act on.
 * Raw transport text such as "fetch failed" stays off the thread.
 */
export function diagnoseLocalChatFailure(input: {
  readonly error: unknown;
  readonly base: string;
  readonly lastSuccessAt: number | null;
  readonly now?: number;
  readonly platform?: NodeJS.Platform;
  readonly probe?: LocalChatProbe | null;
}): string {
  const classified = classifyLocalCompletionFailure({
    error: input.error,
    lastSuccessAt: input.lastSuccessAt,
    now: input.now,
    platform: input.platform,
  });
  if (classified.kind === "sleep_or_stopped") return classified.message;

  const cause = localFetchCauseText(input.error).toLowerCase();
  const probeError = (input.probe?.error ?? "").toLowerCase();
  const combined = `${cause} ${probeError}`;

  if (/self-signed|unable_to_verify|cert_|depth_zero|certificate|err_cert/i.test(combined)) {
    return `Local turn: the console could not verify the certificate on ${input.base}. The endpoint answered TLS, but the certificate was not accepted. Issue a certificate this console trusts, then send again.`;
  }

  if (input.probe?.healthOk && (input.probe.timedOut || !input.probe.healthOk)) {
    return `Local turn: ${input.base} answered health, but the model did not return text. The checkpoint may still be loading. Wait for the load to finish, then send again.`;
  }

  if (input.probe?.healthOk) {
    return `Local turn: ${input.base} answered health, but the completion did not return text. The checkpoint may still be loading, or the selected model may not be the one that is loaded. Wait for the load to finish, then send again.`;
  }

  if (/enotfound|eai_again|name not resolved|nxdomain|dns/i.test(combined)) {
    return `Local turn: ${input.base} did not resolve. The endpoint name may have moved, or this machine is not on the mesh. Confirm the registered HTTPS name, then send again.`;
  }

  if (/econnrefused|connection refused/i.test(combined)) {
    return `Local turn: ${input.base} refused the connection. The local model server is not running, or it is bound where this console cannot reach it. Start the server, then send again.`;
  }

  if (input.probe?.timedOut || /etimedout|timed out|timeout|abort/i.test(combined)) {
    return `Local turn: ${input.base} did not answer in time. The model may still be loading, or the machine may have slept. Wait for the load to finish and confirm the machine stayed awake, then send again.`;
  }

  if (input.probe?.healthStatus != null && input.probe.healthStatus >= 400) {
    return `Local turn: health on ${input.base} returned HTTP ${input.probe.healthStatus}. The endpoint is reachable, but it is not ready to answer.`;
  }

  const statusMatch = combined.match(/local model request failed \((\d+)\)/);
  if (statusMatch) {
    return `Local turn: the endpoint returned HTTP ${statusMatch[1]}. Confirm the selected model is loaded, then send again.`;
  }

  if (/fetch failed|failed to fetch|networkerror|network/i.test(combined)) {
    return `Local turn: the console could not reach ${input.base}. The model may still be loading, the machine may have slept, or the endpoint name may have moved. Confirm the registered HTTPS name answers, then send again.`;
  }

  const readable = classified.message.trim();
  if (readable && !/^fetch failed$/i.test(readable) && !/^failed to fetch$/i.test(readable)) {
    return readable;
  }
  return `Local turn: the console could not complete the request to ${input.base}. Confirm the endpoint answers, then send again.`;
}
