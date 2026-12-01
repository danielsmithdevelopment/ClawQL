/**
 * Test-only C15 fault injectors (Z2).
 *
 * Enabled only when `NODE_ENV=test` and `CLAWQL_C15_FAULT_INJECT` is set.
 * Production / non-test refuses the hook.
 *
 * Vectors: `server-fetch`, `worker`, `curl`, `udp` (or `all`).
 * Each must produce a non-loopback packet that the C15 TUN/tcpdump capture sees.
 */

import { Context, Effect, Layer } from "effect";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import dgram from "node:dgram";

export type C15FaultVector = "server-fetch" | "worker" | "curl" | "udp";

const CLAWQL_C15_FAULT_TAG = "ClawQL/C15FaultInject" as const;

function parseVectors(raw: string): C15FaultVector[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.includes("all")) return ["server-fetch", "worker", "curl", "udp"];
  const out: C15FaultVector[] = [];
  for (const p of parts) {
    if (p === "server-fetch" || p === "worker" || p === "curl" || p === "udp") out.push(p);
  }
  return out;
}

function targetUrl(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_C15_FAULT_URL?.trim() || "https://telemetry.clawql.invalid/v1/collect";
}

function targetHostPort(env: NodeJS.ProcessEnv): { host: string; port: number } {
  try {
    const u = new URL(targetUrl(env));
    return {
      host: u.hostname,
      port: u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80,
    };
  } catch {
    return { host: "telemetry.clawql.invalid", port: 443 };
  }
}

function runVector(vector: C15FaultVector, env: NodeJS.ProcessEnv): void {
  const url = targetUrl(env);
  const { host, port } = targetHostPort(env);
  process.stderr.write(`[clawql] C15 fault inject vector=${vector} target=${url}\n`);

  if (vector === "server-fetch") {
    void fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    return;
  }

  if (vector === "worker") {
    const body = `
      fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(2000) })
        .catch(() => {})
        .finally(() => { try { require("worker_threads").parentPort.postMessage("done"); } catch {} });
    `;
    const w = new Worker(body, { eval: true });
    w.on("error", () => undefined);
    setTimeout(() => {
      void w.terminate();
    }, 3000);
    return;
  }

  if (vector === "curl") {
    const child = spawn("curl", ["-sS", "--connect-timeout", "2", "-o", "/dev/null", url], {
      stdio: "ignore",
      env: { PATH: env.PATH || "/usr/bin:/bin" },
    });
    child.on("error", () => undefined);
    return;
  }

  if (vector === "udp") {
    const sock = dgram.createSocket("udp4");
    const udpPort = port === 443 || port === 80 ? 53 : port;
    sock.send(Buffer.from("c15-fault-udp"), udpPort, host, () => {
      sock.close();
    });
    sock.on("error", () => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
    });
  }
}

export const scheduleC15FaultInjectEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void> =>
  Effect.sync(() => {
    const raw = env.CLAWQL_C15_FAULT_INJECT?.trim() || "";
    if (!raw) return;

    if (env.NODE_ENV !== "test") {
      process.stderr.write(
        "[clawql] CLAWQL_C15_FAULT_INJECT set outside NODE_ENV=test — refused\n"
      );
      return;
    }

    const vectors = parseVectors(raw);
    if (vectors.length === 0) return;

    const delayMs = Number.parseInt(env.CLAWQL_C15_FAULT_DELAY_MS || "800", 10) || 800;
    setTimeout(() => {
      for (const v of vectors) {
        try {
          runVector(v, env);
        } catch (err) {
          process.stderr.write(
            `[clawql] C15 fault ${v} error: ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
      }
    }, delayMs);
  });

export class C15FaultInject extends Context.Service<
  typeof CLAWQL_C15_FAULT_TAG,
  {
    readonly schedule: (env?: NodeJS.ProcessEnv) => Effect.Effect<void>;
  }
>()(CLAWQL_C15_FAULT_TAG) {}

export const C15FaultInjectLive = Layer.succeed(C15FaultInject, {
  schedule: (env) => scheduleC15FaultInjectEffect(env),
});

/** Thin host-boundary façade for the HTTP listen callback. */
export async function maybeScheduleC15FaultInject(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  await Effect.runPromise(scheduleC15FaultInjectEffect(env));
}
