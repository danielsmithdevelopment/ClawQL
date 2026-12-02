/**
 * C15 — no product telemetry on the default profile (wire), packet layer.
 *
 * Boots dist/server-http.js inside `c15-netns-enter.sh` (TUN default route +
 * tcpdump). Harness canary UDP proves capture works (AA3). Fault proofs load
 * `c15-fault-preload.mjs` into the server process (AA1 — not product src/).
 *
 * Run: `npm run test:no-telemetry-wire` (requires build, iproute2, tcpdump, /dev/net/tun).
 */

import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_HTTP_JS = join(ROOT, "dist", "server-http.js");
const SESSION = join(ROOT, "scripts", "security", "c15-no-telemetry-session.mjs");
const NETNS = join(ROOT, "scripts", "security", "c15-netns-enter.sh");

const required = process.env.CLAWQL_WIRE_REQUIRED?.trim() === "1";
const canRun =
  existsSync(SERVER_HTTP_JS) &&
  existsSync("/dev/net/tun") &&
  spawnSync("ip", ["-V"], { encoding: "utf8" }).status === 0 &&
  spawnSync("tcpdump", ["--version"], { encoding: "utf8" }).status === 0;

const describeC15 = !canRun ? (required ? describe : describe.skip) : describe;

if (required && !canRun) {
  throw new Error(
    "CLAWQL_WIRE_REQUIRED=1 but C15 prerequisites missing (dist/server-http.js, ip, tcpdump, /dev/net/tun)"
  );
}

try {
  chmodSync(NETNS, 0o755);
} catch {
  /* ignore */
}

type C15Report = {
  ok: boolean;
  injectEnabled?: boolean;
  canarySeen?: boolean;
  canaryCount?: number;
  leavingCount?: number;
  leavingPackets?: string[];
  canaryPackets?: string[];
  serverSinkHits?: number;
  sinkRequestCount?: number;
  error?: string;
  runtime?: string;
};

async function runSession(opts: {
  faultInject?: string;
  idleMs?: number;
  runtime?: "node" | "bun";
}): Promise<{ status: number | null; report: C15Report; stderr: string }> {
  const dir = await mkdtemp(join(tmpdir(), "clawql-c15-test-"));
  const reportPath = join(dir, "report.json");
  await writeFile(reportPath, "", "utf8");

  const bunOk =
    opts.runtime !== "bun" ||
    spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;
  if (opts.runtime === "bun" && !bunOk) {
    // AA2: never soft-pass when the wire suite is required.
    if (required) {
      throw new Error(
        "CLAWQL_WIRE_REQUIRED=1 but bun is not installed — Bun row must not skip (AA2)"
      );
    }
    return {
      status: 0,
      report: { ok: false, error: "bun-not-installed-skip" },
      stderr: "bun not installed",
    };
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_C15_REPORT_PATH: reportPath,
    CLAWQL_C15_FAULT_INJECT: opts.faultInject || "",
    CLAWQL_C15_FAULT_URL: "https://telemetry.clawql.invalid/v1/collect",
    CLAWQL_C15_IDLE_MS: String(opts.idleMs ?? 90_000),
    CLAWQL_C15_RUNTIME: opts.runtime || "node",
  };

  const child = spawn(NETNS, [dir, "--", process.execPath, SESSION], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  child.stdout.on("data", (d: Buffer) => {
    stdout += d.toString("utf8");
  });

  const status = await new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code));
  });

  if (!existsSync(reportPath) || readFileSync(reportPath, "utf8").trim() === "") {
    throw new Error(
      `C15 session produced no report (status=${status})\nstderr:\n${stderr}\nstdout:\n${stdout}`
    );
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as C15Report;
  return { status, report, stderr: stderr + stdout };
}

describeC15("C15 no product telemetry (packet layer, default profile)", () => {
  it(
    "Z1/AA3: clean session — start+end canaries, zero non-canary leaving packets",
    async () => {
      const { report, stderr } = await runSession({ idleMs: 90_000 });
      expect(report.error, stderr).toBeUndefined();
      expect(report.canarySeen, "start+end canaries must appear on TUN capture").toBe(true);
      expect(report.canaryCount ?? 0, "need ≥2 canaries (start and end of idle)").toBeGreaterThanOrEqual(
        2
      );
      expect(report.leavingCount, JSON.stringify(report.leavingPackets)).toBe(0);
      expect(report.ok).toBe(true);
      expect(report.serverSinkHits ?? 0, "server-originated sink hits").toBeGreaterThan(0);
    },
    180_000
  );

  for (const vector of ["server-fetch", "worker", "curl", "udp"] as const) {
    it(
      `Z2 fault proof: preload ${vector} turns the packet check red`,
      async () => {
        const { report, stderr } = await runSession({
          faultInject: vector,
          idleMs: 2_000,
        });
        expect(report.error, stderr).toBeUndefined();
        expect(report.canarySeen, "AA3 start+end canaries").toBe(true);
        expect(report.canaryCount ?? 0).toBeGreaterThanOrEqual(2);
        expect(report.injectEnabled).toBe(true);
        expect(
          (report.leavingCount ?? 0) > 0,
          `expected non-canary leaving packets for ${vector}; got ${JSON.stringify(report.leavingPackets)}`
        ).toBe(true);
        expect(report.ok).toBe(true);
      },
      120_000
    );
  }

  it(
    "Z3/AA2: Bun runtime (fails when required and bun missing)",
    async () => {
      const { report, stderr } = await runSession({
        runtime: "bun",
        idleMs: 5_000,
      });
      if (report.error === "bun-not-installed-skip") {
        expect(required, "skip only allowed when wire suite is not required").toBe(false);
        return;
      }
      expect(report.error, stderr).toBeUndefined();
      expect(report.runtime).toBe("bun");
      expect(report.canarySeen).toBe(true);
      expect(report.canaryCount ?? 0).toBeGreaterThanOrEqual(2);
      expect(report.leavingCount, JSON.stringify(report.leavingPackets)).toBe(0);
      expect(report.ok).toBe(true);
    },
    180_000
  );
});
