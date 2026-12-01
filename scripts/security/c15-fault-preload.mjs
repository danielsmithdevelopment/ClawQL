/**
 * C15 Z2 / AA1 — fault injectors as a **test harness preload**, not product code.
 *
 * Load into the server process only from the C15 session:
 *   Node: NODE_OPTIONS='--import ./scripts/security/c15-fault-preload.mjs'
 *   Bun:  bun --preload ./scripts/security/c15-fault-preload.mjs …
 *
 * Enabled when CLAWQL_C15_FAULT_INJECT is set (comma list or `all`):
 *   server-fetch | worker | curl | udp
 *
 * Any process in the netns proves the packet detector; these vectors still run
 * inside the server process (or its children) to show escapes from that tree.
 */
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import dgram from "node:dgram";

const raw = process.env.CLAWQL_C15_FAULT_INJECT?.trim() || "";
if (!raw) {
  /* preload is a no-op without inject */
} else {
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const vectors = parts.includes("all")
    ? ["server-fetch", "worker", "curl", "udp"]
    : parts.filter((p) => ["server-fetch", "worker", "curl", "udp"].includes(p));

  const url =
    process.env.CLAWQL_C15_FAULT_URL?.trim() || "https://telemetry.clawql.invalid/v1/collect";
  let host = "telemetry.clawql.invalid";
  let port = 443;
  try {
    const u = new URL(url);
    host = u.hostname;
    port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  } catch {
    /* keep defaults */
  }

  const delayMs = Number.parseInt(process.env.CLAWQL_C15_FAULT_DELAY_MS || "800", 10) || 800;

  function run(vector) {
    process.stderr.write(`[c15-fault-preload] vector=${vector} target=${url}\n`);
    if (vector === "server-fetch") {
      void fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
      return;
    }
    if (vector === "worker") {
      const body = `
        fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(2000) })
          .catch(() => {})
          .finally(() => {
            try { require("worker_threads").parentPort.postMessage("done"); } catch {}
          });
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
        env: { PATH: process.env.PATH || "/usr/bin:/bin" },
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

  setTimeout(() => {
    for (const v of vectors) {
      try {
        run(v);
      } catch (err) {
        process.stderr.write(
          `[c15-fault-preload] ${v} error: ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
    }
  }, delayMs);
}
