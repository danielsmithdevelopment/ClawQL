/**
 * Runner-owned Agent Chat dev servers (ADR 0024).
 *
 * The console supplies the org-stored start command. This process never reads
 * a start command from the session checkout. A typed URL does not start a server.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { Context, Effect, Layer } from "effect";

import { buildNpmCacheDir, buildScratchHome, prepareBuildChildEnv } from "../acp/child-env.js";
import { discoverSessionListenPorts, type DiscoveredListenPort } from "./port-discovery.js";
import type { ConsoleRunnerPtyCommandWrapper } from "./pty.js";

export const DEV_SERVER_URL_REFUSED = "dev_server_url_refused";
export const DEV_SERVER_COMMAND_REQUIRED = "dev_server_command_required";
export const DEV_SERVER_WORKSPACE_REQUIRED = "dev_server_workspace_required";
export const DEV_SERVER_UNAVAILABLE = "dev_server_unavailable";

export type ManagedDevServerRecord = {
  readonly sessionId: string;
  readonly command: string;
  readonly workspaceRoot: string;
  readonly pid: number;
  readonly startedAt: string;
};

type OwnedProcess = ManagedDevServerRecord & {
  readonly child: ChildProcess;
};

const ownedByOwner = new WeakMap<object, Map<string, OwnedProcess>>();

export function managedDevServerRegistry(owner: object): Map<string, OwnedProcess> {
  const existing = ownedByOwner.get(owner);
  if (existing) return existing;
  const created = new Map<string, OwnedProcess>();
  ownedByOwner.set(owner, created);
  return created;
}

function looksLikeUrl(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value.trim());
}

async function listChildPids(parentPid: number): Promise<number[]> {
  const found: number[] = [];
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return found;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === parentPid) continue;
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const rest = stat.slice(close + 2).split(" ");
      const ppid = Number(rest[1]);
      if (ppid === parentPid) found.push(pid);
    } catch {
      // Process exited.
    }
  }
  return found;
}

async function collectProcessTree(rootPid: number): Promise<number[]> {
  const seen = new Set<number>();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    const children = await listChildPids(pid);
    for (const child of children) stack.push(child);
  }
  return [...seen];
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    signalPid(pid, signal);
  }
}

async function processAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function stopOwnedProcessTree(pid: number): Promise<readonly number[]> {
  const tree = await collectProcessTree(pid);
  for (const member of tree) signalPid(member, "SIGTERM");
  signalProcessGroup(pid, "SIGTERM");
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const remaining = [];
    for (const member of tree) {
      if (await processAlive(member)) remaining.push(member);
    }
    if (remaining.length === 0) return tree;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  for (const member of await collectProcessTree(pid)) signalPid(member, "SIGKILL");
  signalProcessGroup(pid, "SIGKILL");
  return tree;
}

async function waitForDiscoveredPort(input: {
  readonly workspaceRoot: string;
  readonly timeoutMs?: number;
}): Promise<readonly DiscoveredListenPort[]> {
  const deadline = Date.now() + (input.timeoutMs ?? 8_000);
  let ports: readonly DiscoveredListenPort[] = [];
  while (Date.now() < deadline) {
    ports = await discoverSessionListenPorts({ workspaceRoot: input.workspaceRoot });
    if (ports.length > 0) return ports;
    await new Promise((resolveWait) => setTimeout(resolveWait, 75));
  }
  return ports;
}

export async function startManagedDevServer(input: {
  readonly registry: Map<string, OwnedProcess>;
  readonly orgId: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly command: string;
  readonly url?: string | null;
  readonly wrapCommand?: ConsoleRunnerPtyCommandWrapper;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{
  readonly record: ManagedDevServerRecord;
  readonly ports: readonly DiscoveredListenPort[];
}> {
  if (typeof input.url === "string" && input.url.trim()) {
    throw Object.assign(new Error("A typed URL does not start a managed dev server."), {
      code: DEV_SERVER_URL_REFUSED,
    });
  }
  const command = input.command.trim();
  if (!command || looksLikeUrl(command)) {
    throw Object.assign(
      new Error(
        looksLikeUrl(command)
          ? "A typed URL does not start a managed dev server."
          : "A stored start command is required."
      ),
      { code: looksLikeUrl(command) ? DEV_SERVER_URL_REFUSED : DEV_SERVER_COMMAND_REQUIRED }
    );
  }
  const workspaceRoot = input.workspaceRoot.trim();
  if (!workspaceRoot) {
    throw Object.assign(new Error("A session workspace is required."), {
      code: DEV_SERVER_WORKSPACE_REQUIRED,
    });
  }
  const existing = input.registry.get(input.sessionId);
  if (existing && (await processAlive(existing.pid))) {
    const ports = await discoverSessionListenPorts({ workspaceRoot: existing.workspaceRoot });
    return { record: existing, ports };
  }
  if (existing) input.registry.delete(input.sessionId);

  const cwd = resolve(workspaceRoot);
  const sourceEnv = input.env ?? process.env;
  const baseEnv = await prepareBuildChildEnv({
    scratchHome: buildScratchHome(cwd, input.sessionId),
    cacheDir: buildNpmCacheDir(input.orgId, sourceEnv),
    source: sourceEnv,
  });
  // Bind common dev servers strictly to loopback on the customer's computer.
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    HOST: "127.0.0.1",
    HOSTNAME: "127.0.0.1",
    BIND_ADDRESS: "127.0.0.1",
  };
  const baseSpec = {
    command: "bash",
    args: ["-c", command] as readonly string[],
    cwd,
    env: childEnv,
  };
  const wrapped = input.wrapCommand ? input.wrapCommand(baseSpec) : baseSpec;
  const child = spawn(wrapped.command, [...wrapped.args], {
    cwd,
    env: wrapped.env ?? childEnv,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.unref();
  if (!child.pid) {
    throw Object.assign(new Error("The runner could not start the recorded command."), {
      code: DEV_SERVER_UNAVAILABLE,
    });
  }
  const record: OwnedProcess = {
    sessionId: input.sessionId,
    command,
    workspaceRoot: cwd,
    pid: child.pid,
    startedAt: new Date().toISOString(),
    child,
  };
  input.registry.set(input.sessionId, record);
  const ports = await waitForDiscoveredPort({ workspaceRoot: cwd });
  return { record, ports };
}

export async function stopManagedDevServers(input: {
  readonly registry: Map<string, OwnedProcess>;
  readonly sessionId: string;
}): Promise<{ readonly stoppedPids: readonly number[]; readonly command: string | null }> {
  const owned = input.registry.get(input.sessionId);
  if (!owned) return { stoppedPids: [], command: null };
  input.registry.delete(input.sessionId);
  const stoppedPids = await stopOwnedProcessTree(owned.pid);
  try {
    owned.child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
  return { stoppedPids, command: owned.command };
}

export async function readManagedDevServerStatus(input: {
  readonly registry: Map<string, OwnedProcess>;
  readonly sessionId: string;
  readonly workspaceRoot?: string | null;
}): Promise<{
  readonly running: boolean;
  readonly pid: number | null;
  readonly command: string | null;
  readonly ports: readonly DiscoveredListenPort[];
}> {
  const owned = input.registry.get(input.sessionId);
  const running = Boolean(owned && (await processAlive(owned.pid)));
  if (owned && !running) input.registry.delete(input.sessionId);
  const workspaceRoot = owned?.workspaceRoot ?? input.workspaceRoot ?? null;
  const ports = workspaceRoot ? await discoverSessionListenPorts({ workspaceRoot }) : [];
  return {
    running,
    pid: running && owned ? owned.pid : null,
    command: owned?.command ?? null,
    ports,
  };
}

export type ManagedDevServerApi = {
  readonly start: (input: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly command: string;
    readonly url?: string | null;
  }) => Effect.Effect<
    { readonly record: ManagedDevServerRecord; readonly ports: readonly DiscoveredListenPort[] },
    Error
  >;
  readonly stop: (
    sessionId: string
  ) => Effect.Effect<
    { readonly stoppedPids: readonly number[]; readonly command: string | null },
    Error
  >;
};

export class ConsoleRunnerDevServer extends Context.Service<
  ConsoleRunnerDevServer,
  ManagedDevServerApi
>()("clawql/ConsoleRunnerDevServer") {}

export const ConsoleRunnerDevServerLive = (registry: Map<string, OwnedProcess>) =>
  Layer.succeed(
    ConsoleRunnerDevServer,
    ConsoleRunnerDevServer.of({
      start: (input) =>
        Effect.tryPromise({
          try: () => startManagedDevServer({ ...input, registry }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      stop: (sessionId) =>
        Effect.tryPromise({
          try: () => stopManagedDevServers({ registry, sessionId }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
    })
  );
