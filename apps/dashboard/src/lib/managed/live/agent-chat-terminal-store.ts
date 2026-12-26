/**
 * Encrypted, Postgres-allowlisted per-session state store for hosted T42 terminals.
 *
 * Lives at `Dashboard/agent-chat-terminals/<sessionId>.json` so Server A and
 * Server B share approval decisions, live PTY metadata, and streamed output
 * cleanly via Postgres (`clawql_state`).
 *
 * Workspace paths (`cwd`) and terminal scrollback are encrypted with
 * `encryptConnectionSecret` using org + sessionId AAD, and every output chunk
 * is scrubbed via `redactRunnerControlSecrets` and capped to 256 KiB before storage.
 */
import {
  RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS,
  redactRunnerControlSecrets,
  type TerminalSnapshotResult,
} from "clawql-agents";
import {
  CONNECTION_SECRETS_ENC_PREFIX,
  agentSessionOrgAad,
  decryptConnectionSecret,
  encryptConnectionSecret,
  isSafeAgentSessionId,
  readJsonObjectFile,
  updateJsonObject,
} from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const AGENT_CHAT_TERMINAL_STATE_KIND = "agent-chat-terminal";

export type HostedTerminalApprovalRecord = {
  readonly state: "allow-once" | "reject-once";
  readonly actorUserId: string;
  readonly expiresAt: string;
};

export type HostedTerminalRecord = {
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly approval: HostedTerminalApprovalRecord | null;
  readonly open: boolean;
  readonly ptyId: string | null;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly alive: boolean;
  readonly scrollback: string;
  readonly seq: number;
  readonly closedReason: string | null;
  readonly exitCode: number | null;
  readonly lastActivityAt: string;
  readonly updatedAt: string;
};

type EncryptedTerminalSecretPayload = {
  readonly cwd: string;
  readonly scrollback: string;
};

type StoredTerminalRow = {
  readonly version: 1;
  readonly kind: typeof AGENT_CHAT_TERMINAL_STATE_KIND;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly approval: HostedTerminalApprovalRecord | null;
  readonly open: boolean;
  readonly ptyId: string | null;
  readonly cols: number;
  readonly rows: number;
  readonly alive: boolean;
  readonly seq: number;
  readonly closedReason: string | null;
  readonly exitCode: number | null;
  readonly lastActivityAt: string;
  readonly updatedAt: string;
  readonly encryptedState: string;
};

function terminalAad(
  orgId: string | null | undefined,
  sessionId: string
): { readonly orgId: string; readonly accountId: string } {
  return {
    orgId: agentSessionOrgAad(orgId),
    accountId: `agent-chat-terminal:${sessionId}`,
  };
}

function assertSafeSessionId(sessionId: string): string {
  const id = sessionId.trim();
  if (!id || !isSafeAgentSessionId(id)) {
    throw new Error(`Invalid terminal session id: ${id || "(empty)"}`);
  }
  return id;
}

function capAndScrubScrollback(raw: string): string {
  const scrubbed = redactRunnerControlSecrets(raw);
  if (scrubbed.length <= RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS) return scrubbed;
  return scrubbed.slice(scrubbed.length - RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS);
}

const terminalPathEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    const sessionId = yield* Effect.try({
      try: () => assertSafeSessionId(input.sessionId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-terminals", `${sessionId}.json`],
      env: input.env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
  });

function parseApproval(raw: unknown): HostedTerminalApprovalRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (row.state !== "allow-once" && row.state !== "reject-once") return null;
  if (typeof row.actorUserId !== "string" || !row.actorUserId.trim()) return null;
  if (typeof row.expiresAt !== "string" || !row.expiresAt.trim()) return null;
  return {
    state: row.state,
    actorUserId: row.actorUserId,
    expiresAt: row.expiresAt,
  };
}

function decryptPayload(
  raw: Record<string, unknown>,
  orgId: string,
  sessionId: string,
  env: NodeJS.ProcessEnv
): EncryptedTerminalSecretPayload {
  const encrypted = raw.encryptedState;
  if (typeof encrypted !== "string" || !encrypted.startsWith(CONNECTION_SECRETS_ENC_PREFIX)) {
    return { cwd: "", scrollback: "" };
  }
  const plain = decryptConnectionSecret(encrypted, env, terminalAad(orgId, sessionId));
  const parsed = JSON.parse(plain) as Partial<EncryptedTerminalSecretPayload>;
  return {
    cwd: typeof parsed?.cwd === "string" ? parsed.cwd : "",
    scrollback: typeof parsed?.scrollback === "string" ? parsed.scrollback : "",
  };
}

function decodeStoredRow(
  raw: Record<string, unknown> | null,
  orgId: string,
  sessionId: string,
  env: NodeJS.ProcessEnv
): HostedTerminalRecord | null {
  if (!raw || raw.kind !== AGENT_CHAT_TERMINAL_STATE_KIND) return null;
  const payload = decryptPayload(raw, orgId, sessionId, env);
  const nowIso = new Date().toISOString();
  return {
    sessionId,
    runnerId: typeof raw.runnerId === "string" ? raw.runnerId : "",
    ownerUserId: typeof raw.ownerUserId === "string" ? raw.ownerUserId : "",
    approval: parseApproval(raw.approval),
    open: raw.open === true,
    ptyId: typeof raw.ptyId === "string" ? raw.ptyId : null,
    cwd: payload.cwd,
    cols: typeof raw.cols === "number" && Number.isFinite(raw.cols) ? raw.cols : 80,
    rows: typeof raw.rows === "number" && Number.isFinite(raw.rows) ? raw.rows : 24,
    alive: raw.alive === true,
    scrollback: payload.scrollback,
    seq: typeof raw.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : 0,
    closedReason: typeof raw.closedReason === "string" ? raw.closedReason : null,
    exitCode:
      typeof raw.exitCode === "number" && Number.isFinite(raw.exitCode) ? raw.exitCode : null,
    lastActivityAt: typeof raw.lastActivityAt === "string" ? raw.lastActivityAt : nowIso,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
  };
}

function encodeStoredRow(
  record: HostedTerminalRecord,
  orgId: string,
  env: NodeJS.ProcessEnv
): StoredTerminalRow {
  const secret: EncryptedTerminalSecretPayload = {
    cwd: record.cwd,
    scrollback: capAndScrubScrollback(record.scrollback),
  };
  const encryptedState = encryptConnectionSecret(
    JSON.stringify(secret),
    env,
    terminalAad(orgId, record.sessionId)
  );
  return {
    version: 1,
    kind: AGENT_CHAT_TERMINAL_STATE_KIND,
    sessionId: record.sessionId,
    runnerId: record.runnerId,
    ownerUserId: record.ownerUserId,
    approval: record.approval,
    open: record.open,
    ptyId: record.ptyId,
    cols: record.cols,
    rows: record.rows,
    alive: record.alive,
    seq: record.seq,
    closedReason: record.closedReason,
    exitCode: record.exitCode,
    lastActivityAt: record.lastActivityAt,
    updatedAt: record.updatedAt,
    encryptedState,
  };
}

function emptyRecord(input: {
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly nowIso: string;
}): HostedTerminalRecord {
  return {
    sessionId: input.sessionId,
    runnerId: input.runnerId,
    ownerUserId: input.ownerUserId,
    approval: null,
    open: false,
    ptyId: null,
    cwd: "",
    cols: 80,
    rows: 24,
    alive: false,
    scrollback: "",
    seq: 0,
    closedReason: null,
    exitCode: null,
    lastActivityAt: input.nowIso,
    updatedAt: input.nowIso,
  };
}

export const readHostedTerminalStateEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<HostedTerminalRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* terminalPathEffect(input);
    const raw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* Effect.try({
      try: () => decodeStoredRow(raw, input.orgId, input.sessionId.trim(), env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const saveHostedTerminalApprovalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly actorUserId: string;
  readonly decision: "allow-once" | "reject-once";
  readonly expiresAt: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    let result: HostedTerminalRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current =
              decodeStoredRow(raw, input.orgId, sessionId, env) ??
              emptyRecord({
                sessionId,
                runnerId: input.runnerId,
                ownerUserId: input.ownerUserId,
                nowIso,
              });
            const rejected = input.decision === "reject-once";
            const next: HostedTerminalRecord = {
              ...current,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              approval: {
                state: input.decision,
                actorUserId: input.actorUserId,
                expiresAt: input.expiresAt,
              },
              ...(rejected
                ? {
                    open: false,
                    alive: false,
                    closedReason: "Terminal rejected.",
                  }
                : {}),
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return result!;
  });

export const recordHostedTerminalOpenEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly snapshot: TerminalSnapshotResult;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    let result: HostedTerminalRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current =
              decodeStoredRow(raw, input.orgId, sessionId, env) ??
              emptyRecord({
                sessionId,
                runnerId: input.runnerId,
                ownerUserId: input.ownerUserId,
                nowIso,
              });
            const samePty = current.ptyId === input.snapshot.ptyId;
            // Preserve streamed output if `terminal.output` arrived before `control.result`.
            const keepStreamed = samePty && current.seq >= input.snapshot.seq;
            const alreadyClosedThisPty = samePty && !current.alive && current.closedReason !== null;
            const next: HostedTerminalRecord = {
              ...current,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              open: alreadyClosedThisPty ? false : input.snapshot.alive,
              ptyId: input.snapshot.ptyId,
              cwd: input.snapshot.cwd,
              cols: input.snapshot.cols,
              rows: input.snapshot.rows,
              alive: alreadyClosedThisPty ? false : input.snapshot.alive,
              scrollback: keepStreamed
                ? current.scrollback
                : capAndScrubScrollback(input.snapshot.scrollback),
              seq: keepStreamed ? current.seq : input.snapshot.seq,
              closedReason: alreadyClosedThisPty ? current.closedReason : null,
              exitCode: alreadyClosedThisPty ? current.exitCode : null,
              lastActivityAt: nowIso,
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return result!;
  });

export const recordHostedTerminalResizeEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ptyId: string;
  readonly cols: number;
  readonly rows: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    let result: HostedTerminalRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current = decodeStoredRow(raw, input.orgId, sessionId, env);
            if (!current) return raw ?? {};
            const next: HostedTerminalRecord = {
              ...current,
              ptyId: current.ptyId ?? input.ptyId,
              cols: input.cols,
              rows: input.rows,
              lastActivityAt: nowIso,
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return result;
  });

export const touchHostedTerminalActivityEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current = decodeStoredRow(raw, input.orgId, sessionId, env);
            if (!current) return raw ?? {};
            const next: HostedTerminalRecord = {
              ...current,
              lastActivityAt: nowIso,
              updatedAt: nowIso,
            };
            return encodeStoredRow(next, input.orgId, env);
          },
          env
        ).then(() => undefined),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const appendHostedTerminalOutputEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly ptyId: string;
  readonly data: string;
  readonly seq: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    let result: HostedTerminalRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current =
              decodeStoredRow(raw, input.orgId, sessionId, env) ??
              emptyRecord({
                sessionId,
                runnerId: input.runnerId,
                ownerUserId: input.ownerUserId,
                nowIso,
              });
            const samePty = current.ptyId === input.ptyId;
            if (samePty && input.seq <= current.seq) {
              result = current;
              return raw ?? encodeStoredRow(current, input.orgId, env);
            }
            const baseScrollback = samePty ? current.scrollback : "";
            const nextScrollback = capAndScrubScrollback(baseScrollback + input.data);
            const next: HostedTerminalRecord = {
              ...current,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              open: samePty ? current.open || current.alive : true,
              alive: samePty ? (current.closedReason ? current.alive : true) : true,
              ptyId: input.ptyId,
              scrollback: nextScrollback,
              seq: input.seq,
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return result!;
  });

export const recordHostedTerminalClosedEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ptyId?: string | null;
  readonly reason: string | null;
  readonly exitCode?: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const existing = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!existing) return null;
    const nowIso = (input.now ?? new Date()).toISOString();
    const scrubbedReason = input.reason ? redactRunnerControlSecrets(input.reason) : null;
    let result: HostedTerminalRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current = decodeStoredRow(raw, input.orgId, sessionId, env);
            if (!current) return raw ?? {};
            // Ignore late close events for an older PTY after a new PTY opened.
            if (input.ptyId && current.ptyId && current.ptyId !== input.ptyId) {
              result = current;
              return raw ?? encodeStoredRow(current, input.orgId, env);
            }
            const next: HostedTerminalRecord = {
              ...current,
              open: false,
              alive: false,
              closedReason: scrubbedReason ?? current.closedReason ?? "Terminal closed.",
              exitCode: input.exitCode ?? current.exitCode,
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return result;
  });

/**
 * Mark all hosted terminal records bound to `runnerId` as closed (e.g. when a
 * computer is revoked/disconnected). Uses the session journal index so it works
 * identically in Postgres and local file mode.
 */
export const closeHostedTerminalsForRunnerEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly reason: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const { listAgentChatSessionsEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/agent-session-journal")
    );
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env: input.env,
      includeArchived: true,
    });
    let closed = 0;
    for (const session of sessions) {
      if (session.runnerId !== input.runnerId) continue;
      const updated = yield* recordHostedTerminalClosedEffect({
        orgId: input.orgId,
        sessionId: session.id,
        reason: input.reason,
        env: input.env,
        now: input.now,
      }).pipe(Effect.orElseSucceed(() => null));
      if (updated) closed += 1;
    }
    return closed;
  });
