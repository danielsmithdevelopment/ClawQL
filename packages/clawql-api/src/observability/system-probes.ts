/**
 * T31 Step 1 — Live operational metric probes for disk space, TLS certificates,
 * backup age, and Postgres / NATS / Vault dependency health.
 *
 * Designed to run on `/metrics` and `/api/metrics` scrapes with short bounded
 * timeouts and strict zero-customer-content guarantees.
 */

import { X509Certificate } from "node:crypto";
import { readFile, statfs } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { join } from "node:path";
import { Effect } from "effect";

import {
  setBackupAgeMetric,
  setDependencyHealthMetric,
  setDiskSpaceMetric,
  setTlsCertExpiryMetric,
  type LaunchCertName,
  type LaunchMountName,
} from "./launch-metrics.js";

export type DiskProbeTarget = {
  readonly mount: LaunchMountName;
  readonly path: string;
};

export type TlsCertProbeTarget = {
  readonly cert: LaunchCertName;
  readonly path: string;
};

export function collectDiskSpaceMetricsEffect(
  targets: readonly DiskProbeTarget[]
): Effect.Effect<void> {
  return Effect.forEach(
    targets,
    (target) =>
      Effect.tryPromise({
        try: async () => {
          const stats = await statfs(target.path);
          const totalBytes = Number(stats.blocks) * Number(stats.bsize);
          const freeBytes = Number(stats.bavail) * Number(stats.bsize);
          setDiskSpaceMetric({
            mount: target.mount,
            totalBytes,
            freeBytes,
          });
        },
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined)),
    { concurrency: 3 }
  ).pipe(Effect.asVoid);
}

export function collectTlsCertExpiryMetricsEffect(
  targets: readonly TlsCertProbeTarget[],
  nowMs: number = Date.now()
): Effect.Effect<void> {
  return Effect.forEach(
    targets,
    (target) =>
      Effect.tryPromise({
        try: async () => {
          const pem = await readFile(target.path, "utf8");
          const x509 = new X509Certificate(pem);
          const validToMs = Date.parse(x509.validTo);
          if (Number.isFinite(validToMs)) {
            const expirySeconds = Math.floor((validToMs - nowMs) / 1000);
            setTlsCertExpiryMetric({ cert: target.cert, expirySeconds });
          }
        },
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined)),
    { concurrency: 3 }
  ).pipe(Effect.asVoid);
}

export function collectBackupAgeMetricsEffect(input: {
  readonly statusPath: string;
  readonly nowSeconds?: number;
}): Effect.Effect<boolean> {
  return Effect.tryPromise({
    try: async () => {
      const raw = await readFile(input.statusPath, "utf8");
      const parsed = JSON.parse(raw) as {
        readonly lastSuccessTimestampSeconds?: unknown;
        readonly createdAt?: unknown;
      };
      let lastSec = Number.NaN;
      if (typeof parsed.lastSuccessTimestampSeconds === "number") {
        lastSec = parsed.lastSuccessTimestampSeconds;
      } else if (typeof parsed.createdAt === "string") {
        const ms = Date.parse(parsed.createdAt);
        if (Number.isFinite(ms)) lastSec = Math.floor(ms / 1000);
      }
      if (!Number.isFinite(lastSec) || lastSec <= 0) return false;
      setBackupAgeMetric({
        lastSuccessTimestampSeconds: lastSec,
        nowSeconds: input.nowSeconds,
      });
      return true;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function parseHostPort(rawUrl: string, defaultPort: number): { host: string; port: number } | null {
  try {
    const normalized = rawUrl.includes("://") ? rawUrl : `tcp://${rawUrl}`;
    const u = new URL(normalized);
    if (!u.hostname) return null;
    const port = u.port ? Number.parseInt(u.port, 10) : defaultPort;
    if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

export function collectDependencyHealthMetricsEffect(input?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<void> {
  const env = input?.env ?? process.env;
  const timeoutMs = input?.timeoutMs ?? 1500;
  const fetchImpl = input?.fetchImpl ?? fetch;

  const pgUrl =
    env.CLAWQL_STATE_DATABASE_URL?.trim() ||
    env.DATABASE_URL?.trim() ||
    env.CLAWQL_PENDING_DATABASE_URL?.trim() ||
    "";
  const natsUrl = env.CLAWQL_NATS_URL?.trim() || env.NATS_URL?.trim() || "";
  const vaultAddr = env.VAULT_ADDR?.trim() || env.CLAWQL_VAULT_ADDR?.trim() || "";

  return Effect.gen(function* () {
    const tasks: Array<Effect.Effect<void>> = [];

    if (pgUrl) {
      const parsed = parseHostPort(pgUrl, 5432);
      if (parsed) {
        tasks.push(
          Effect.tryPromise({
            try: async () => {
              const t0 = performance.now();
              const ok = await tcpProbe(parsed.host, parsed.port, timeoutMs);
              setDependencyHealthMetric({
                dependency: "postgres",
                up: ok,
                durationMs: performance.now() - t0,
              });
            },
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => undefined))
        );
      }
    }

    if (natsUrl) {
      const parsed = parseHostPort(natsUrl, 4222);
      if (parsed) {
        tasks.push(
          Effect.tryPromise({
            try: async () => {
              const t0 = performance.now();
              const ok = await tcpProbe(parsed.host, parsed.port, timeoutMs);
              setDependencyHealthMetric({
                dependency: "nats",
                up: ok,
                durationMs: performance.now() - t0,
              });
            },
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => undefined))
        );
      }
    }

    if (vaultAddr) {
      tasks.push(
        Effect.tryPromise({
          try: async () => {
            const t0 = performance.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
              const res = await fetchImpl(`${vaultAddr.replace(/\/$/, "")}/v1/sys/health`, {
                method: "GET",
                signal: controller.signal,
              });
              // Vault returns 200 (initialized, unsealed, active) or 429 (unsealed standby);
              // 503 means sealed, 501 means uninitialized.
              const ok = res.status === 200 || res.status === 429;
              setDependencyHealthMetric({
                dependency: "vault",
                up: ok,
                durationMs: performance.now() - t0,
              });
            } catch {
              setDependencyHealthMetric({
                dependency: "vault",
                up: false,
                durationMs: performance.now() - t0,
              });
            } finally {
              clearTimeout(timer);
            }
          },
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined))
      );
    }

    yield* Effect.all(tasks, { concurrency: 4 }).pipe(Effect.asVoid);
  });
}

export function refreshOperationalMetricsFromEnvEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void> {
  const home = env.CLAWQL_HOME?.trim() || process.cwd();
  const diskTargets: DiskProbeTarget[] = [
    { mount: "clawql_home", path: home },
    { mount: "tmp", path: "/tmp" },
  ];
  const certTargets: TlsCertProbeTarget[] = [];
  if (env.CLAWQL_TLS_CERT_PATH?.trim()) {
    certTargets.push({ cert: "gateway_tls", path: env.CLAWQL_TLS_CERT_PATH.trim() });
  }
  if (env.GRPC_TLS_CERT?.trim()) {
    certTargets.push({ cert: "grpc_tls", path: env.GRPC_TLS_CERT.trim() });
  }
  if (env.CLAWQL_CONSOLE_TLS_CERT_PATH?.trim()) {
    certTargets.push({ cert: "console_tls", path: env.CLAWQL_CONSOLE_TLS_CERT_PATH.trim() });
  }
  const backupStatusPath =
    env.CLAWQL_BACKUP_STATUS_PATH?.trim() || join(home, "Ops", "last-backup-status.json");

  return Effect.all(
    [
      collectDiskSpaceMetricsEffect(diskTargets),
      collectTlsCertExpiryMetricsEffect(certTargets),
      collectBackupAgeMetricsEffect({ statusPath: backupStatusPath }).pipe(Effect.asVoid),
      collectDependencyHealthMetricsEffect({ env }),
    ],
    { concurrency: 4 }
  ).pipe(Effect.asVoid);
}
