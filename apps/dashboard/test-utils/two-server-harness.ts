/**
 * Two-server Postgres test harness (T31 step 6).
 *
 * Boots two completely isolated Node child processes (`serverA` and `serverB`)
 * with distinct `CLAWQL_HOME` disk directories (`homeA`, `homeB`), sharing one
 * Postgres `clawql_state` database (`CLAWQL_STATE_DATABASE_URL`) via a common
 * `CLAWQL_STATE_HOME` and identical encryption key material.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { TwoServerWorkerCall, WorkerRpcRequest, WorkerRpcResponse } from "./two-server-worker";

const here = dirname(fileURLToPath(import.meta.url));
const dashboardRoot = join(here, "..");
const workerBootScript = join(here, "two-server-worker-boot.mjs");

export class TwoServerRpcError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "TwoServerRpcError";
    this.status = status;
  }
}

export type TwoServerNodeHandle = {
  readonly name: string;
  readonly home: string;
  readonly pid: number;
  readonly call: <T = unknown>(call: TwoServerWorkerCall) => Promise<T>;
  readonly close: () => Promise<void>;
};

export type TwoServerCluster = {
  readonly serverA: TwoServerNodeHandle;
  readonly serverB: TwoServerNodeHandle;
  readonly homeA: string;
  readonly homeB: string;
  readonly clusterKey: string;
  readonly encryptionKey: string;
  readonly close: () => Promise<void>;
};

export async function listDiskFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
      throw cause;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        out.push(relative(root, full).split(sep).join("/"));
      }
    }
  }
  await walk(root);
  out.sort();
  return out;
}

export function spawnReplicaNode(input: {
  readonly name: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<TwoServerNodeHandle> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, [workerBootScript], {
      cwd: dashboardRoot,
      env: {
        CLAWQL_DEV_AUDIT_KEY: "two-server-test-shared-dev-audit-key",
        ...input.env,
        CLAWQL_HOME: input.home,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    let stderr = "";
    let nextId = 1;
    let ready = false;
    const inflight = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (err: Error) => void }
    >();

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const failAll = (reason: string) => {
      for (const pending of inflight.values()) {
        pending.reject(new Error(reason));
      }
      inflight.clear();
    };

    child.on("error", (err) => {
      if (!ready) reject(err);
      failAll(`${input.name} process error: ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      const detail = `${input.name} exited (code=${String(code)}, signal=${String(signal)}): ${stderr}`;
      if (!ready) reject(new Error(detail));
      failAll(detail);
    });

    const call = <T = unknown>(rpc: TwoServerWorkerCall): Promise<T> =>
      new Promise<T>((res, rej) => {
        if (!child.connected) {
          rej(new Error(`${input.name} IPC channel closed`));
          return;
        }
        const id = nextId++;
        inflight.set(id, {
          resolve: (v) => res(v as T),
          reject: rej,
        });
        const req: WorkerRpcRequest = { id, call: rpc };
        child.send(req);
      });

    const close = async (): Promise<void> => {
      if (child.exitCode !== null || child.killed) return;
      try {
        await Promise.race([call({ op: "shutdown" }), new Promise((r) => setTimeout(r, 2_000))]);
      } catch {
        // Ignore shutdown RPC failure and ensure child terminates.
      }
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    };

    child.on("message", (raw: unknown) => {
      const msg = raw as
        { readonly ready?: boolean; readonly pid?: number } | WorkerRpcResponse | null;
      if (!msg || typeof msg !== "object") return;
      if ("ready" in msg && msg.ready === true && !ready) {
        ready = true;
        resolve({
          name: input.name,
          home: input.home,
          pid: msg.pid ?? child.pid ?? 0,
          call,
          close,
        });
        return;
      }
      if ("id" in msg && typeof msg.id === "number") {
        const pending = inflight.get(msg.id);
        if (!pending) return;
        inflight.delete(msg.id);
        if (msg.ok) {
          pending.resolve(msg.value);
        } else {
          pending.reject(new TwoServerRpcError(msg.error, msg.status));
        }
      }
    });
  });
}

export async function createTwoServerCluster(input: {
  readonly dbUrl: string;
  readonly systemDbUrl: string;
  readonly adminDbUrl?: string;
  readonly extraEnv?: NodeJS.ProcessEnv;
}): Promise<TwoServerCluster> {
  const homeA = await mkdtemp(join(tmpdir(), "clawql-two-server-a-"));
  const homeB = await mkdtemp(join(tmpdir(), "clawql-two-server-b-"));
  const clusterKey = `two-server-cluster-${randomBytes(6).toString("hex")}`;
  const encryptionKey = randomBytes(32).toString("hex");

  const sharedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(input.extraEnv ?? {}),
    CLAWQL_STATE_DATABASE_URL: input.dbUrl,
    CLAWQL_STATE_SYSTEM_DATABASE_URL: input.systemDbUrl,
    ...(input.adminDbUrl ? { CLAWQL_STATE_DATABASE_ADMIN_URL: input.adminDbUrl } : {}),
    CLAWQL_STATE_HOME: clusterKey,
    CLAWQL_CONNECTION_SECRETS_KEY: encryptionKey,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
  };

  const [serverA, serverB] = await Promise.all([
    spawnReplicaNode({ name: "serverA", home: homeA, env: sharedEnv }),
    spawnReplicaNode({ name: "serverB", home: homeB, env: sharedEnv }),
  ]);

  return {
    serverA,
    serverB,
    homeA,
    homeB,
    clusterKey,
    encryptionKey,
    close: async () => {
      await Promise.all([serverA.close(), serverB.close()]);
      await Promise.all([
        rm(homeA, { recursive: true, force: true }),
        rm(homeB, { recursive: true, force: true }),
      ]);
    },
  };
}
