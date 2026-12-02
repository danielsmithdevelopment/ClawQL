/**
 * C17 — vault credentials never appear in agent-visible tool results / logs / WORM.
 *
 * Reuses c15-netns-enter.sh (TUN + start/end canaries). Fault proof disables the
 * secret-value scrub via c17-fault-preload.mjs (not product src/).
 *
 * Run: `npm run test:secret-echo-wire` (requires build, iproute2, tcpdump, /dev/net/tun).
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
const SESSION = join(ROOT, "scripts", "security", "c17-secret-echo-session.mjs");
const NETNS = join(ROOT, "scripts", "security", "c15-netns-enter.sh");

const required = process.env.CLAWQL_WIRE_REQUIRED?.trim() === "1";
const canRun =
  existsSync(SERVER_HTTP_JS) &&
  existsSync("/dev/net/tun") &&
  spawnSync("ip", ["-V"], { encoding: "utf8" }).status === 0 &&
  spawnSync("tcpdump", ["--version"], { encoding: "utf8" }).status === 0;

const describeC17 = !canRun ? (required ? describe : describe.skip) : describe;

if (required && !canRun) {
  throw new Error(
    "CLAWQL_WIRE_REQUIRED=1 but C17 prerequisites missing (dist/server-http.js, ip, tcpdump, /dev/net/tun)"
  );
}

try {
  chmodSync(NETNS, 0o755);
} catch {
  /* ignore */
}

type C17Report = {
  ok: boolean;
  injectFault?: boolean;
  injectionSeen?: boolean;
  anyLeak?: boolean;
  leaks?: Record<string, boolean>;
  canarySeen?: boolean;
  canaryCount?: number;
  error?: string;
};

async function runSession(opts: {
  fault?: string;
}): Promise<{ status: number | null; report: C17Report; stderr: string }> {
  const dir = await mkdtemp(join(tmpdir(), "clawql-c17-test-"));
  const reportPath = join(dir, "report.json");
  await writeFile(reportPath, "", "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_C17_REPORT_PATH: reportPath,
    CLAWQL_C17_FAULT: opts.fault || "",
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
      `C17 session produced no report (status=${status})\nstderr:\n${stderr}\nstdout:\n${stdout}`
    );
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as C17Report;
  return { status, report, stderr: stderr + stdout };
}

describeC17("C17 secret-echo wire (vault values never shown)", () => {
  it("clean: sink injects secret; scrub keeps it out of tools/logs/WORM", async () => {
    const { report, stderr } = await runSession({});
    expect(report.error, stderr).toBeUndefined();
    expect(report.injectionSeen, "gateway must inject vault token to sink").toBe(true);
    expect(report.anyLeak, JSON.stringify(report.leaks)).toBe(false);
    expect(report.canarySeen, "start+end packet canaries").toBe(true);
    expect(report.ok).toBe(true);
  }, 180_000);

  it("fault: disable-secret-scrub lets echo reach the agent (turns red)", async () => {
    const { report, stderr } = await runSession({ fault: "disable-secret-scrub" });
    expect(report.error, stderr).toBeUndefined();
    expect(report.injectFault).toBe(true);
    expect(report.injectionSeen).toBe(true);
    expect(
      report.leaks?.execute || report.leaks?.executeError,
      `expected leak when scrub disabled; leaks=${JSON.stringify(report.leaks)}`
    ).toBe(true);
    expect(report.ok).toBe(true);
  }, 180_000);
});
