/**
 * Runner-owned interactive PTY. The console is a view: it never spawns bash.
 * Each session gets at most one PTY whose cwd is the session workspace.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { Effect } from "effect";

import { filterAcpChildEnv } from "../acp/child-env.js";

const SCROLLBACK_CAP = 256_000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/** Python helper: allocate a real PTY, exec bash -i, forward IO, apply resize on fd 3. */
export const CONSOLE_RUNNER_PTY_HELPER = `
import errno, fcntl, json, os, pty, select, signal, struct, sys, termios

cwd = sys.argv[1]
cols = int(sys.argv[2])
rows = int(sys.argv[3])
shell = sys.argv[4]

def set_size(fd, c, r):
    packed = struct.pack("HHHH", r, c, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, packed)

pid, master = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.environ["TERM"] = os.environ.get("TERM") or "xterm-256color"
    os.environ["PS1"] = os.environ.get("PS1") or "\\\\w$ "
    os.execvp(shell, [shell, "-i"])

set_size(master, cols, rows)
control_fd = 3
stdin_fd = 0
stdout_fd = 1
control_buf = b""

def handle_control(chunk):
    global control_buf, cols, rows
    control_buf += chunk
    while b"\\n" in control_buf:
        line, control_buf = control_buf.split(b"\\n", 1)
        text = line.decode("utf-8", "replace").strip()
        if not text:
            continue
        if text.startswith("RESIZE "):
            parts = text.split()
            if len(parts) == 3:
                try:
                    cols = max(2, int(parts[1]))
                    rows = max(2, int(parts[2]))
                    set_size(master, cols, rows)
                except ValueError:
                    pass
        elif text.startswith("{"):
            try:
                msg = json.loads(text)
            except json.JSONDecodeError:
                continue
            if msg.get("type") == "resize":
                cols = max(2, int(msg.get("cols") or cols))
                rows = max(2, int(msg.get("rows") or rows))
                set_size(master, cols, rows)

alive = True
while alive:
    watch = [master, stdin_fd, control_fd]
    try:
        readable, _, _ = select.select(watch, [], [])
    except InterruptedError:
        continue
    if master in readable:
        try:
            data = os.read(master, 8192)
        except OSError as err:
            if err.errno == errno.EIO:
                break
            raise
        if not data:
            break
        os.write(stdout_fd, data)
    if stdin_fd in readable:
        data = os.read(stdin_fd, 8192)
        if not data:
            break
        os.write(master, data)
    if control_fd in readable:
        chunk = os.read(control_fd, 1024)
        if chunk:
            handle_control(chunk)

try:
    os.kill(pid, signal.SIGHUP)
except OSError:
    pass
try:
    os.waitpid(pid, 0)
except OSError:
    pass
`;

export type ConsoleRunnerPtyCommandSpec = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
};

/** Optional sandbox wrapper hook (e.g. macOS Seatbelt from T11/#1901). */
export type ConsoleRunnerPtyCommandWrapper = (spec: ConsoleRunnerPtyCommandSpec) => {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
};

export type ConsoleRunnerPtyExitInfo = {
  readonly ptyId: string;
  readonly sessionId: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
};

export type ConsoleRunnerPtyChunk = {
  readonly seq: number;
  readonly data: string;
};

export type ConsoleRunnerPtySnapshot = {
  readonly ptyId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly alive: boolean;
  readonly scrollback: string;
  readonly chunks?: readonly ConsoleRunnerPtyChunk[];
  readonly seq: number;
};

type LivePty = {
  ptyId: string;
  sessionId: string;
  cwd: string;
  cols: number;
  rows: number;
  seq: number;
  scrollback: string;
  chunks: ConsoleRunnerPtyChunk[];
  chunksChars: number;
  alive: boolean;
  child: ChildProcess;
  exitedNotified: boolean;
  onExit?: (info: ConsoleRunnerPtyExitInfo) => void;
};

function pythonBin(): string {
  return process.env.CLAWQL_AGENT_CHAT_PTY_PYTHON?.trim() || "python3";
}

/** A missing helper would otherwise show only as a terminal that closes at once. */
function assertPtyHelperInstalled(bin: string, env: NodeJS.ProcessEnv): void {
  // Without PATH the system looks in its own default folders, which this cannot see.
  if (env.PATH === undefined) return;
  const candidates = isAbsolute(bin)
    ? [bin]
    : env.PATH.split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, bin));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return;
    } catch {
      // Try the next folder on PATH.
    }
  }
  throw new Error(
    "The terminal needs python3, and this computer does not have it. Install it first."
  );
}

function clampSize(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(400, Math.max(2, Math.floor(value)));
}

function appendScrollback(current: string, chunk: string): string {
  const next = current + chunk;
  if (next.length <= SCROLLBACK_CAP) return next;
  return next.slice(next.length - SCROLLBACK_CAP);
}

function appendPtyChunk(live: LivePty, data: string): void {
  live.seq += 1;
  live.chunks.push({ seq: live.seq, data });
  live.chunksChars += data.length;
  while (live.chunks.length > 1 && live.chunksChars > SCROLLBACK_CAP) {
    const dropped = live.chunks.shift();
    if (dropped) live.chunksChars -= dropped.data.length;
  }
}

/**
 * Create a stateful UTF-8 chunk decoder for PTY byte streams so multi-byte
 * characters (accented letters, CJK, emoji) split across Buffer boundaries
 * decode losslessly without U+FFFD replacement characters.
 */
export function createPtyUtf8ChunkDecoder(): {
  write(chunk: Buffer): string;
  end(): string;
} {
  const decoder = new StringDecoder("utf8");
  return {
    write: (chunk) => decoder.write(chunk),
    end: () => decoder.end(),
  };
}

export function assertPtyWorkspace(workspaceRoot: string): string {
  const cwd = workspaceRoot.trim();
  if (!cwd || !isAbsolute(cwd)) {
    throw new Error("PTY cwd must be an absolute session workspace path.");
  }
  const info = statSync(cwd);
  if (!info.isDirectory()) {
    throw new Error("PTY cwd is not a directory.");
  }
  return cwd;
}

export class ConsoleRunnerPtyRegistry {
  readonly #bySession = new Map<string, LivePty>();

  snapshot(sessionId: string): ConsoleRunnerPtySnapshot | null {
    const live = this.#bySession.get(sessionId);
    if (!live) return null;
    return {
      ptyId: live.ptyId,
      sessionId: live.sessionId,
      cwd: live.cwd,
      cols: live.cols,
      rows: live.rows,
      alive: live.alive,
      scrollback: live.scrollback,
      seq: live.seq,
    };
  }

  has(sessionId: string): boolean {
    const live = this.#bySession.get(sessionId);
    return Boolean(live?.alive);
  }

  activeSessionIds(): readonly string[] {
    const ids: string[] = [];
    for (const [sessionId, live] of this.#bySession.entries()) {
      if (live.alive) ids.push(sessionId);
    }
    return ids;
  }

  create(input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly cols?: number;
    readonly rows?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly onData?: (chunk: string, snap: ConsoleRunnerPtySnapshot) => void;
    readonly onExit?: (info: ConsoleRunnerPtyExitInfo) => void;
    readonly wrapCommand?: ConsoleRunnerPtyCommandWrapper;
  }): ConsoleRunnerPtySnapshot {
    const existing = this.#bySession.get(input.sessionId);
    if (existing?.alive) return this.snapshot(input.sessionId)!;
    if (existing) this.close(input.sessionId);
    const cwd = assertPtyWorkspace(input.workspaceRoot);
    const cols = clampSize(input.cols, DEFAULT_COLS);
    const rows = clampSize(input.rows, DEFAULT_ROWS);
    const childEnv: NodeJS.ProcessEnv = {
      ...filterAcpChildEnv(input.env ?? process.env),
      TERM: "xterm-256color",
      SHELL: "/bin/bash",
    };
    const python = pythonBin();
    assertPtyHelperInstalled(python, childEnv);
    const baseSpec: ConsoleRunnerPtyCommandSpec = {
      command: python,
      args: ["-c", CONSOLE_RUNNER_PTY_HELPER, cwd, String(cols), String(rows), "bash"],
      cwd,
      env: childEnv,
    };
    const wrapped = input.wrapCommand ? input.wrapCommand(baseSpec) : baseSpec;
    const child = spawn(wrapped.command, [...wrapped.args], {
      cwd,
      env: wrapped.env ?? childEnv,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const live: LivePty = {
      ptyId: `pty_${randomBytes(6).toString("hex")}`,
      sessionId: input.sessionId,
      cwd,
      cols,
      rows,
      seq: 0,
      scrollback: "",
      chunks: [],
      chunksChars: 0,
      alive: true,
      child,
      exitedNotified: false,
      onExit: input.onExit,
    };
    const stdoutDecoder = createPtyUtf8ChunkDecoder();
    const stderrDecoder = createPtyUtf8ChunkDecoder();
    const emitDecoded = (text: string) => {
      if (!text) return;
      live.scrollback = appendScrollback(live.scrollback, text);
      appendPtyChunk(live, text);
      const snap = this.snapshot(input.sessionId);
      if (snap) input.onData?.(text, snap);
    };
    const flushDecoders = () => {
      emitDecoded(stdoutDecoder.end());
      emitDecoded(stderrDecoder.end());
    };
    const notifyExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (live.exitedNotified) return;
      flushDecoders();
      live.exitedNotified = true;
      live.alive = false;
      live.onExit?.({
        ptyId: live.ptyId,
        sessionId: live.sessionId,
        exitCode,
        signal,
      });
    };
    const ignorePipe = () => undefined;
    child.stdout?.on("data", (chunk: Buffer) => emitDecoded(stdoutDecoder.write(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => emitDecoded(stderrDecoder.write(chunk)));
    child.stdout?.on("end", () => emitDecoded(stdoutDecoder.end()));
    child.stderr?.on("end", () => emitDecoded(stderrDecoder.end()));
    child.stdin?.on("error", ignorePipe);
    child.stdout?.on("error", ignorePipe);
    child.stderr?.on("error", ignorePipe);
    const control = child.stdio[3];
    if (control && "on" in control) control.on("error", ignorePipe);
    child.on("exit", (code, signal) => {
      notifyExit(code, signal);
    });
    child.on("error", () => {
      notifyExit(null, null);
    });
    this.#bySession.set(input.sessionId, live);
    return this.snapshot(input.sessionId)!;
  }

  attach(sessionId: string): ConsoleRunnerPtySnapshot {
    const snap = this.snapshot(sessionId);
    if (!snap) throw new Error("No live PTY for this session.");
    return snap;
  }

  input(sessionId: string, data: string): ConsoleRunnerPtySnapshot {
    const live = this.#bySession.get(sessionId);
    if (!live?.alive || !live.child.stdin) throw new Error("No live PTY for this session.");
    live.child.stdin.write(data);
    return this.snapshot(sessionId)!;
  }

  resize(sessionId: string, cols: number, rows: number): ConsoleRunnerPtySnapshot {
    const live = this.#bySession.get(sessionId);
    if (!live?.alive) throw new Error("No live PTY for this session.");
    live.cols = clampSize(cols, live.cols);
    live.rows = clampSize(rows, live.rows);
    const control = live.child.stdio[3];
    if (control && "write" in control) {
      control.write(`RESIZE ${live.cols} ${live.rows}\n`);
    }
    return this.snapshot(sessionId)!;
  }

  scrollback(sessionId: string): ConsoleRunnerPtySnapshot {
    return this.attach(sessionId);
  }

  read(
    sessionId: string,
    afterSeq = 0
  ): ConsoleRunnerPtySnapshot & { readonly unchanged: boolean } {
    const live = this.#bySession.get(sessionId);
    const snap = this.attach(sessionId);
    const chunks = live ? live.chunks.filter((chunk) => chunk.seq > afterSeq) : [];
    return { ...snap, chunks, unchanged: snap.seq <= afterSeq };
  }

  close(sessionId: string): void {
    const live = this.#bySession.get(sessionId);
    if (!live) return;
    live.alive = false;
    try {
      live.child.stdin?.end();
    } catch {
      // Already closed.
    }
    try {
      live.child.kill("SIGHUP");
    } catch {
      // Already gone.
    }
    this.#bySession.delete(sessionId);
  }

  closeAll(): void {
    for (const sessionId of [...this.#bySession.keys()]) this.close(sessionId);
  }
}

export const createConsoleRunnerPtyEffect = (input: {
  readonly registry: ConsoleRunnerPtyRegistry;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ConsoleRunnerPtySnapshot, Error> =>
  Effect.try({
    try: () => input.registry.create(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
