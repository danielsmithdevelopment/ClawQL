/**
 * T42 runner-side terminal session manager.
 *
 * Wraps `ConsoleRunnerPtyRegistry` with:
 * - 50 ms output coalescing (`RUNNER_TERMINAL_FLUSH_MS`)
 * - Secret scrubbing (`redactRunnerControlSecrets`) and output size caps (T09)
 * - 30-minute idle auto-close (`RUNNER_TERMINAL_IDLE_TIMEOUT_MS`)
 * - Clean teardown on thread close, runner disconnect, or process exit
 * - Optional command wrapper hook for OS sandboxing (T11 / #1901)
 */
import { basename } from "node:path";

import {
  ConsoleRunnerPtyRegistry,
  type ConsoleRunnerPtyCommandWrapper,
  type ConsoleRunnerPtySnapshot,
} from "./pty.js";
import { redactRunnerControlSecrets } from "./runner-session-control.js";
import {
  RUNNER_TERMINAL_COLS_MAX,
  RUNNER_TERMINAL_COLS_MIN,
  RUNNER_TERMINAL_FLUSH_MS,
  RUNNER_TERMINAL_IDLE_TIMEOUT_MS,
  RUNNER_TERMINAL_INPUT_MAX_BYTES,
  RUNNER_TERMINAL_OUTPUT_MAX_BYTES,
  RUNNER_TERMINAL_ROWS_MAX,
  RUNNER_TERMINAL_ROWS_MIN,
  RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS,
  type RunnerToConsoleEvent,
  type TerminalCloseResult,
  type TerminalInputResult,
  type TerminalSnapshotResult,
} from "./session-protocol.js";

/** Reserve envelope/JSON-escape headroom inside the 256 KiB control result cap. */
const SNAPSHOT_SCROLLBACK_MAX_JSON_BYTES = 180 * 1024;
const OUTPUT_TRUNCATION_NOTICE = "[terminal output truncated]\n";
export const RUNNER_TERMINAL_IDLE_CLOSED_REASON = "Terminal closed after 30 minutes of inactivity.";

export type RunnerTerminalController = {
  open(input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly cols?: number;
    readonly rows?: number;
  }): TerminalSnapshotResult;
  input(input: { readonly sessionId: string; readonly data: string }): TerminalInputResult;
  resize(input: {
    readonly sessionId: string;
    readonly cols: number;
    readonly rows: number;
  }): TerminalSnapshotResult;
  close(input: { readonly sessionId: string; readonly reason?: string }): TerminalCloseResult;
  closeAll(reason?: string): void;
  hasActive(sessionId?: string): boolean;
};

export type RunnerTerminalManagerOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly flushMs?: number;
  readonly idleTimeoutMs?: number;
  readonly wrapCommand?: ConsoleRunnerPtyCommandWrapper;
  readonly emitEvent: (sessionId: string, event: RunnerToConsoleEvent) => void;
};

type ManagedTerminal = {
  readonly sessionId: string;
  readonly ptyId: string;
  outputSeq: number;
  pending: string;
  truncatedPending: boolean;
  flushTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closedEmitted: boolean;
  closeReason: string | null;
};

function clampTerminalDim(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Take a UTF-8 prefix of `text` that fits inside `maxBytes` without splitting surrogate pairs. */
export function takeUtf8BytePrefix(
  text: string,
  maxBytes: number
): { readonly head: string; readonly tail: string } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { head: text, tail: "" };
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = Math.max(1, lo);
  // Avoid cutting between a high surrogate and low surrogate.
  if (cut < text.length) {
    const prev = text.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      cut = Math.max(1, cut - 1);
    }
  }
  return { head: text.slice(0, cut), tail: text.slice(cut) };
}

/** Keep the most recent tail of scrollback within character and JSON byte limits, scrubbed. */
export function sanitizeTerminalScrollback(raw: string): string {
  const scrubbed = redactRunnerControlSecrets(raw);
  let clipped =
    scrubbed.length > RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS
      ? scrubbed.slice(scrubbed.length - RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS)
      : scrubbed;
  while (
    clipped.length > 0 &&
    Buffer.byteLength(JSON.stringify(clipped), "utf8") > SNAPSHOT_SCROLLBACK_MAX_JSON_BYTES
  ) {
    const excessRatio =
      SNAPSHOT_SCROLLBACK_MAX_JSON_BYTES / Buffer.byteLength(JSON.stringify(clipped), "utf8");
    const nextLen = Math.max(0, Math.floor(clipped.length * Math.min(0.9, excessRatio)));
    clipped = clipped.slice(clipped.length - nextLen);
  }
  return clipped;
}

export function createRunnerTerminalManager(
  options: RunnerTerminalManagerOptions
): RunnerTerminalController {
  const registry = new ConsoleRunnerPtyRegistry();
  const managed = new Map<string, ManagedTerminal>();
  const flushMs = Math.max(1, options.flushMs ?? RUNNER_TERMINAL_FLUSH_MS);
  const idleTimeoutMs = Math.max(10, options.idleTimeoutMs ?? RUNNER_TERMINAL_IDLE_TIMEOUT_MS);

  const clearTimers = (entry: ManagedTerminal): void => {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };

  const emitClosedOnce = (
    entry: ManagedTerminal,
    reason: string | null,
    exitCode: number | null
  ): void => {
    if (entry.closedEmitted) return;
    entry.closedEmitted = true;
    clearTimers(entry);
    if (managed.get(entry.sessionId) === entry) {
      managed.delete(entry.sessionId);
    }
    options.emitEvent(entry.sessionId, {
      type: "terminal.closed",
      ptyId: entry.ptyId,
      reason: reason ? redactRunnerControlSecrets(reason) : null,
      exitCode,
    });
  };

  const flushOutput = (entry: ManagedTerminal, drainAll = false): void => {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    while (entry.pending.length > 0) {
      const scrubbed = redactRunnerControlSecrets(entry.pending);
      const { head, tail } = takeUtf8BytePrefix(scrubbed, RUNNER_TERMINAL_OUTPUT_MAX_BYTES);
      entry.pending = tail;
      entry.truncatedPending = false;
      if (head.length > 0) {
        entry.outputSeq += 1;
        options.emitEvent(entry.sessionId, {
          type: "terminal.output",
          ptyId: entry.ptyId,
          data: head,
          seq: entry.outputSeq,
        });
      }
      if (!drainAll) break;
    }
    if (entry.pending.length > 0 && !entry.closedEmitted) {
      entry.flushTimer = setTimeout(() => flushOutput(entry, false), flushMs);
      entry.flushTimer.unref?.();
    }
  };

  const scheduleFlush = (entry: ManagedTerminal): void => {
    if (entry.flushTimer || entry.closedEmitted) return;
    entry.flushTimer = setTimeout(() => flushOutput(entry, false), flushMs);
    entry.flushTimer.unref?.();
  };

  const armIdleTimer = (entry: ManagedTerminal): void => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.closedEmitted) return;
    entry.idleTimer = setTimeout(() => {
      if (managed.get(entry.sessionId) !== entry) return;
      entry.closeReason = RUNNER_TERMINAL_IDLE_CLOSED_REASON;
      registry.close(entry.sessionId);
      flushOutput(entry, true);
      emitClosedOnce(entry, RUNNER_TERMINAL_IDLE_CLOSED_REASON, null);
    }, idleTimeoutMs);
    entry.idleTimer.unref?.();
  };

  const toSnapshotResult = (
    snap: ConsoleRunnerPtySnapshot,
    entry: ManagedTerminal | undefined
  ): TerminalSnapshotResult => ({
    ptyId: snap.ptyId,
    sessionId: snap.sessionId,
    // The console needs the folder's name, not where it is on the customer's disk.
    cwd: basename(snap.cwd),
    cols: snap.cols,
    rows: snap.rows,
    alive: snap.alive,
    scrollback: sanitizeTerminalScrollback(snap.scrollback),
    seq: entry?.outputSeq ?? 0,
  });

  return {
    open(input) {
      const cols = clampTerminalDim(
        input.cols,
        RUNNER_TERMINAL_COLS_MIN,
        RUNNER_TERMINAL_COLS_MAX,
        80
      );
      const rows = clampTerminalDim(
        input.rows,
        RUNNER_TERMINAL_ROWS_MIN,
        RUNNER_TERMINAL_ROWS_MAX,
        24
      );
      const existing = managed.get(input.sessionId);
      if (existing && registry.has(input.sessionId)) {
        armIdleTimer(existing);
        const snap = registry.resize(input.sessionId, cols, rows);
        return toSnapshotResult(snap, existing);
      }
      if (existing) {
        clearTimers(existing);
        managed.delete(input.sessionId);
      }
      let entryRef: ManagedTerminal | null = null;
      const snap = registry.create({
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        cols,
        rows,
        env: options.env,
        wrapCommand: options.wrapCommand,
        onData: (chunk) => {
          const entry = entryRef ?? managed.get(input.sessionId);
          if (!entry || entry.closedEmitted) return;
          const next = entry.pending + chunk;
          if (next.length > RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS) {
            const tail = next.slice(next.length - RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS);
            entry.pending = entry.truncatedPending ? tail : `${OUTPUT_TRUNCATION_NOTICE}${tail}`;
            entry.truncatedPending = true;
          } else {
            entry.pending = next;
          }
          scheduleFlush(entry);
        },
        onExit: (info) => {
          const entry = entryRef ?? managed.get(input.sessionId);
          if (!entry || entry.ptyId !== info.ptyId) return;
          flushOutput(entry, true);
          emitClosedOnce(
            entry,
            entry.closeReason ??
              (info.exitCode !== null ? `Shell exited (${info.exitCode}).` : "Terminal closed."),
            info.exitCode
          );
        },
      });
      const entry: ManagedTerminal = {
        sessionId: input.sessionId,
        ptyId: snap.ptyId,
        outputSeq: 0,
        pending: "",
        truncatedPending: false,
        flushTimer: null,
        idleTimer: null,
        closedEmitted: false,
        closeReason: null,
      };
      entryRef = entry;
      managed.set(input.sessionId, entry);
      armIdleTimer(entry);
      return toSnapshotResult(snap, entry);
    },

    input(input) {
      if (Buffer.byteLength(input.data, "utf8") > RUNNER_TERMINAL_INPUT_MAX_BYTES) {
        throw new Error(
          `Terminal input is too large. The limit is ${RUNNER_TERMINAL_INPUT_MAX_BYTES} bytes.`
        );
      }
      const entry = managed.get(input.sessionId);
      if (!entry || !registry.has(input.sessionId)) {
        throw new Error("terminal_closed: No live terminal for this session.");
      }
      armIdleTimer(entry);
      const snap = registry.input(input.sessionId, input.data);
      return {
        ptyId: snap.ptyId,
        sessionId: snap.sessionId,
        alive: snap.alive,
        seq: entry.outputSeq,
      };
    },

    resize(input) {
      const entry = managed.get(input.sessionId);
      if (!entry || !registry.has(input.sessionId)) {
        throw new Error("terminal_closed: No live terminal for this session.");
      }
      const cols = clampTerminalDim(
        input.cols,
        RUNNER_TERMINAL_COLS_MIN,
        RUNNER_TERMINAL_COLS_MAX,
        80
      );
      const rows = clampTerminalDim(
        input.rows,
        RUNNER_TERMINAL_ROWS_MIN,
        RUNNER_TERMINAL_ROWS_MAX,
        24
      );
      armIdleTimer(entry);
      const snap = registry.resize(input.sessionId, cols, rows);
      return toSnapshotResult(snap, entry);
    },

    close(input) {
      const entry = managed.get(input.sessionId);
      const ptyId = entry?.ptyId ?? registry.snapshot(input.sessionId)?.ptyId ?? null;
      if (!entry && !registry.snapshot(input.sessionId)) {
        return { closed: false, ptyId: null };
      }
      const reason = input.reason?.trim() || "Terminal closed.";
      if (entry) {
        entry.closeReason = reason;
      }
      registry.close(input.sessionId);
      if (entry) {
        flushOutput(entry, true);
        emitClosedOnce(entry, reason, null);
      }
      return { closed: true, ptyId };
    },

    closeAll(reason = "Computer disconnected.") {
      for (const sessionId of [...managed.keys()]) {
        this.close({ sessionId, reason });
      }
      registry.closeAll();
    },

    hasActive(sessionId) {
      if (sessionId !== undefined) {
        return managed.has(sessionId) && registry.has(sessionId);
      }
      return registry.activeSessionIds().length > 0;
    },
  };
}
