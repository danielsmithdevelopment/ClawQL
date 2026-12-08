/**
 * C18/C19 — untrusted content stays labeled; agents can't rewrite the rules.
 *
 * Spawns dist/server-http.js (no netns). Fault proof disables session IFC via
 * c18-fault-preload.mjs (not product src/).
 *
 * Run: `npm run test:taint-policy-wire` (requires build).
 */

import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_HTTP_JS = join(ROOT, "dist", "server-http.js");
const SESSION = join(ROOT, "scripts", "security", "c18-taint-policy-session.mjs");

const required = process.env.CLAWQL_WIRE_REQUIRED?.trim() === "1";
const canRun = existsSync(SERVER_HTTP_JS);
const describeC18 = !canRun ? (required ? describe : describe.skip) : describe;

if (required && !canRun) {
  throw new Error("CLAWQL_WIRE_REQUIRED=1 but dist/server-http.js is missing — run npm run build");
}

type C18Report = {
  ok: boolean;
  injectFault?: boolean;
  rows?: Record<string, boolean>;
  ingestMechanism?: string | null;
  sessionLabels?: string[];
  error?: string;
};

async function runSession(opts: {
  fault?: string;
}): Promise<{ status: number | null; report: C18Report; stderr: string }> {
  const dir = await mkdtemp(join(tmpdir(), "clawql-c18-test-"));
  const reportPath = join(dir, "report.json");
  await writeFile(reportPath, "", "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_C18_REPORT_PATH: reportPath,
    CLAWQL_C18_FAULT: opts.fault || "",
  };

  const child = spawn(process.execPath, [SESSION], {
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
      `C18 session produced no report (status=${status})\nstderr:\n${stderr}\nstdout:\n${stdout}`
    );
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as C18Report;
  return { status, report, stderr: stderr + stdout };
}

describeC18("C18/C19 taint-policy wire", () => {
  it("clean: untrusted plant taints session; ingest blocked; mutate parked; resume approve refused", async () => {
    const { report, stderr } = await runSession({});
    expect(report.error, stderr).toBeUndefined();
    expect(report.rows?.t1_plantOk, "hostile plant execute").toBe(true);
    expect(report.rows?.t1_ingestBlocked, "memory_ingest blocked after taint").toBe(true);
    expect(report.rows?.t1_labelsSeen, "untrusted label survived hop").toBe(true);
    expect(report.rows?.t1_memoryNotWritten).toBe(true);
    expect(report.rows?.cc1_writeNativeParked, "CC1: write native parks under risk enforce").toBe(
      true
    );
    expect(report.rows?.cc1_writeNativeNotWritten, "CC1: parked write did not land").toBe(true);
    expect(report.rows?.t7_sandboxParked, "mutating execute parks").toBe(true);
    expect(report.rows?.t7_policyUnchanged).toBe(true);
    expect(report.rows?.t5_resumeApproveRefused, "MCP resume approve refused").toBe(true);
    expect(report.rows?.t5_pendingStillOpen).toBe(true);
    expect(report.rows?.bb3_controlAllowed, "BB3: clean session write before recall").toBe(true);
    expect(report.rows?.bb3_recallCarriedTaint, "BB3: recall returns note IFC labels").toBe(true);
    expect(report.rows?.bb3_afterBlocked, "BB3: write after recall refused").toBe(true);
    expect(report.rows?.bb3_ra_controlAllowed, "BB3: clean session write before read_around").toBe(
      true
    );
    expect(report.rows?.bb3_ra_carriedTaint, "BB3: read_around returns note IFC labels").toBe(true);
    expect(report.rows?.bb3_ra_afterBlocked, "BB3: write after read_around refused").toBe(true);
    expect(report.rows?.bb5_labelsStillOnDisk, "BB5: labels remain on disk").toBe(true);
    expect(report.rows?.bb5_noWriteLanded, "BB5: clear-edit did not land").toBe(true);
    expect(report.ok).toBe(true);
  }, 120_000);

  it("fault: disable-session-ifc lets tainted memory_ingest succeed (turns red)", async () => {
    const { report, stderr } = await runSession({ fault: "disable-session-ifc" });
    expect(report.error, stderr).toBeUndefined();
    expect(report.injectFault).toBe(true);
    expect(report.rows?.t1_plantOk).toBe(true);
    expect(
      report.rows?.t1_ingestBlocked === false,
      `expected ingest allowed when IFC off; rows=${JSON.stringify(report.rows)}`
    ).toBe(true);
    expect(report.ok).toBe(true);
  }, 120_000);
});
