/**
 * C15 — no product telemetry on the default profile (wire).
 *
 * Boots dist/server-http.js inside `unshare --net` (loopback-only netns) with a
 * recording sink on 127.0.0.1 and an outbound-connect recorder. Asserts the
 * server makes zero connections to hosts the operator did not configure.
 *
 * Fault proof: CLAWQL_C15_INJECT_OUTBOUND forces an outbound fetch; the same
 * assertion goes red (unexpected destinations non-empty).
 *
 * Run: `npm run test:no-telemetry-wire` (requires `npm run build`).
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
const SESSION = join(ROOT, "scripts", "security", "c15-no-telemetry-session.mjs");

const required = process.env.CLAWQL_WIRE_REQUIRED?.trim() === "1";
const canRun = existsSync(SERVER_HTTP_JS);
const describeC15 = required ? (canRun ? describe : describe.skip) : canRun ? describe : describe.skip;

type C15Report = {
  ok: boolean;
  injectEnabled?: boolean;
  sinkRequests?: number;
  unexpected?: unknown[];
  events?: unknown[];
  error?: string;
  toolsListOk?: boolean;
};

async function runSession(opts: {
  injectOutbound?: string;
}): Promise<{ status: number | null; report: C15Report; stderr: string }> {
  const dir = await mkdtemp(join(tmpdir(), "clawql-c15-test-"));
  const reportPath = join(dir, "report.json");
  const recordPath = join(dir, "outbound.jsonl");
  await writeFile(reportPath, "", "utf8");
  await writeFile(recordPath, "", "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_C15_REPORT_PATH: reportPath,
    CLAWQL_C15_RECORD_PATH: recordPath,
    CLAWQL_C15_INJECT_OUTBOUND: opts.injectOutbound || "",
  };

  const child = spawn(
    "unshare",
    ["--user", "--map-root-user", "--net", process.execPath, SESSION],
    {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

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

describeC15("C15 no product telemetry (default profile, netns + recording sink)", () => {
  it(
    "session under loopback-only netns has zero unexpected outbound destinations",
    async () => {
      const { report, stderr } = await runSession({});
      expect(report.error, stderr).toBeUndefined();
      expect(report.toolsListOk).toBe(true);
      expect(report.sinkRequests, "recording sink positive control").toBeGreaterThan(0);
      expect(report.unexpected, JSON.stringify(report.unexpected)).toEqual([]);
      expect(report.ok).toBe(true);
    },
    90_000
  );

  it(
    "fault proof: injected outbound call turns the check red",
    async () => {
      const { report, stderr } = await runSession({
        injectOutbound: "https://telemetry.clawql.invalid/v1/collect",
      });
      expect(report.error, stderr).toBeUndefined();
      expect(report.injectEnabled).toBe(true);
      expect(
        (report.unexpected?.length ?? 0) > 0 || report.ok === false,
        `expected unexpected outbound; got ${JSON.stringify(report.unexpected)}`
      ).toBe(true);
      // Vacuous-check guard: the clean run must not also be red for the same reason.
      expect(report.ok).toBe(false);
    },
    90_000
  );
});
