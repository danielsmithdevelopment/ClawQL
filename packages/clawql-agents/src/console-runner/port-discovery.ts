/**
 * Discover loopback TCP listeners that belong to an Agent Chat session.
 *
 * Reads kernel tables and process cwd. It does not open cookie stores or
 * other applications' credential files.
 */
import { execFile } from "node:child_process";
import { readdir, readlink } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";

import { Effect } from "effect";

const execFileAsync = promisify(execFile);

export type DiscoveredListenPort = {
  readonly port: number;
  readonly address: string;
  readonly pid: number | null;
  readonly cwd: string | null;
  readonly url: string;
};

export type ProcListenRow = {
  readonly address: string;
  readonly port: number;
  readonly inode: string;
};

const LISTEN_STATE = "0A";

function hexToIpv4(hex: string): string {
  const value = Number.parseInt(hex, 16);
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff].join(".");
}

function hexToIpv6(hex: string): string {
  const parts: string[] = [];
  for (let i = 0; i < 32; i += 8) {
    const word = hex.slice(i, i + 8);
    const swapped = word.slice(6, 8) + word.slice(4, 6) + word.slice(2, 4) + word.slice(0, 2);
    parts.push(swapped.slice(0, 4), swapped.slice(4, 8));
  }
  const normalized = parts.join(":").replace(/(^|:)0+([0-9a-f])/gi, "$1$2");
  return normalized.toLowerCase();
}

function isLoopbackAddress(address: string): boolean {
  const value = address.toLowerCase();
  return (
    value === "127.0.0.1" ||
    value === "0.0.0.0" ||
    value === "::1" ||
    value === "::" ||
    value.startsWith("::ffff:127.") ||
    value === "::ffff:0.0.0.0"
  );
}

/** Parse `/proc/net/tcp` or `/proc/net/tcp6` listen rows. */
export function parseProcNetListenTable(text: string, ipv6: boolean): readonly ProcListenRow[] {
  const rows: ProcListenRow[] = [];
  for (const line of text.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    if (cols[3] !== LISTEN_STATE) continue;
    const local = cols[1] ?? "";
    const [addrHex, portHex] = local.split(":");
    if (!addrHex || !portHex) continue;
    const address = ipv6 ? hexToIpv6(addrHex) : hexToIpv4(addrHex);
    if (!isLoopbackAddress(address)) continue;
    const port = Number.parseInt(portHex, 16);
    if (!Number.isFinite(port) || port <= 0) continue;
    rows.push({ address, port, inode: cols[9] ?? "" });
  }
  return rows;
}

function contained(rootAbs: string, candidateAbs: string): boolean {
  const root = resolve(rootAbs);
  const candidate = resolve(candidateAbs);
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

async function inodeToPidMap(): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  let pids: string[];
  try {
    pids = await readdir("/proc");
  } catch {
    return map;
  }
  for (const pidText of pids) {
    if (!/^\d+$/.test(pidText)) continue;
    const pid = Number(pidText);
    let fds: string[];
    try {
      fds = await readdir(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = await readlink(`/proc/${pid}/fd/${fd}`);
        const match = /^socket:\[(\d+)\]$/.exec(target);
        if (match?.[1]) map.set(match[1], pid);
      } catch {
        // Process exited or fd is unreadable.
      }
    }
  }
  return map;
}

async function processCwd(pid: number): Promise<string | null> {
  try {
    return await readlink(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

async function processParent(pid: number): Promise<number | null> {
  try {
    const { readFile } = await import("node:fs/promises");
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const rest = stat.slice(close + 2).split(" ");
    const ppid = Number(rest[1]);
    return Number.isFinite(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

async function cwdBelongsToWorkspace(
  pid: number,
  workspaceRoot: string,
  cache: Map<number, boolean>
): Promise<boolean> {
  const cached = cache.get(pid);
  if (cached !== undefined) return cached;
  const cwd = await processCwd(pid);
  if (cwd && contained(workspaceRoot, cwd)) {
    cache.set(pid, true);
    return true;
  }
  const parent = await processParent(pid);
  if (parent && parent > 1 && parent !== pid) {
    const inherited = await cwdBelongsToWorkspace(parent, workspaceRoot, cache);
    cache.set(pid, inherited);
    return inherited;
  }
  cache.set(pid, false);
  return false;
}

export type LsofListenEntry = {
  readonly pid: number;
  readonly address: string;
  readonly port: number;
};

/** Parse `lsof -nP -iTCP -sTCP:LISTEN -F pn` output for loopback listeners (macOS). */
export function parseLsofListenOutput(text: string): readonly LsofListenEntry[] {
  const rows: LsofListenEntry[] = [];
  let currentPid: number | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      const pid = Number.parseInt(value, 10);
      currentPid = Number.isFinite(pid) && pid > 0 ? pid : null;
      continue;
    }
    if (tag === "n" && currentPid !== null) {
      // Examples: "127.0.0.1:3000", "[::1]:3000", "*:3000", "localhost:3000"
      const lastColon = value.lastIndexOf(":");
      if (lastColon <= 0) continue;
      const hostRaw = value.slice(0, lastColon).trim();
      const port = Number.parseInt(value.slice(lastColon + 1), 10);
      if (!Number.isFinite(port) || port <= 0 || port > 65535) continue;
      const host = hostRaw.replace(/^\[|\]$/g, "").toLowerCase();
      const normalized = host === "*" ? "0.0.0.0" : host === "localhost" ? "127.0.0.1" : host;
      if (!isLoopbackAddress(normalized)) continue;
      rows.push({ pid: currentPid, address: normalized, port });
    }
  }
  return rows;
}

async function darwinProcessCwd(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      timeout: 3_000,
    });
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith("n") && line.length > 1) {
        return line.slice(1).trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function darwinProcessParent(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "ppid=", "-p", String(pid)], {
      timeout: 2_000,
    });
    const ppid = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

async function darwinCwdBelongsToWorkspace(
  pid: number,
  workspaceRoot: string,
  cache: Map<number, boolean>
): Promise<boolean> {
  const cached = cache.get(pid);
  if (cached !== undefined) return cached;
  const cwd = await darwinProcessCwd(pid);
  if (cwd && contained(workspaceRoot, cwd)) {
    cache.set(pid, true);
    return true;
  }
  const parent = await darwinProcessParent(pid);
  if (parent && parent > 1 && parent !== pid) {
    const inherited = await darwinCwdBelongsToWorkspace(parent, workspaceRoot, cache);
    cache.set(pid, inherited);
    return inherited;
  }
  cache.set(pid, false);
  return false;
}

async function discoverDarwinListenPorts(input: {
  readonly workspaceRoot: string | null;
  readonly exclude: ReadonlySet<number>;
}): Promise<readonly DiscoveredListenPort[]> {
  let stdout: string;
  try {
    const result = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn"], {
      timeout: 4_000,
    });
    stdout = result.stdout;
  } catch {
    return [];
  }
  const entries = parseLsofListenOutput(stdout);
  const belongCache = new Map<number, boolean>();
  const seen = new Set<number>();
  const found: DiscoveredListenPort[] = [];
  for (const row of entries) {
    if (input.exclude.has(row.port) || seen.has(row.port)) continue;
    const cwd = await darwinProcessCwd(row.pid);
    if (input.workspaceRoot) {
      if (!(await darwinCwdBelongsToWorkspace(row.pid, input.workspaceRoot, belongCache))) {
        continue;
      }
    }
    seen.add(row.port);
    found.push({
      port: row.port,
      address: row.address,
      pid: row.pid,
      cwd,
      url: `http://127.0.0.1:${row.port}/`,
    });
  }
  return found.sort((left, right) => left.port - right.port);
}

export async function discoverSessionListenPorts(input: {
  readonly workspaceRoot?: string | null;
  readonly excludePorts?: readonly number[];
}): Promise<readonly DiscoveredListenPort[]> {
  const { readFile } = await import("node:fs/promises");
  const exclude = new Set(input.excludePorts ?? []);
  const workspace = input.workspaceRoot?.trim() ? resolve(input.workspaceRoot) : null;

  if (process.platform === "darwin") {
    return discoverDarwinListenPorts({ workspaceRoot: workspace, exclude });
  }

  const tables: ProcListenRow[] = [];
  try {
    tables.push(...parseProcNetListenTable(await readFile("/proc/net/tcp", "utf8"), false));
  } catch {
    // Non-Linux hosts have no proc net tables.
  }
  try {
    tables.push(...parseProcNetListenTable(await readFile("/proc/net/tcp6", "utf8"), true));
  } catch {
    // IPv6 table may be absent.
  }
  const inodePids = await inodeToPidMap();
  const belongCache = new Map<number, boolean>();
  const seen = new Set<number>();
  const found: DiscoveredListenPort[] = [];
  for (const row of tables) {
    if (exclude.has(row.port) || seen.has(row.port)) continue;
    const pid = inodePids.get(row.inode) ?? null;
    const cwd = pid ? await processCwd(pid) : null;
    if (workspace) {
      if (!pid) continue;
      if (!(await cwdBelongsToWorkspace(pid, workspace, belongCache))) continue;
    }
    seen.add(row.port);
    found.push({
      port: row.port,
      address: row.address,
      pid,
      cwd,
      url: `http://127.0.0.1:${row.port}/`,
    });
  }
  return found.sort((left, right) => left.port - right.port);
}

export const discoverSessionListenPortsEffect = (input: {
  readonly workspaceRoot?: string | null;
  readonly excludePorts?: readonly number[];
}): Effect.Effect<readonly DiscoveredListenPort[], Error> =>
  Effect.tryPromise({
    try: () => discoverSessionListenPorts(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
