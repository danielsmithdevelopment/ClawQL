/**
 * Track E4 — Cloud Agent Chat privacy suite (release gate).
 *
 * Run: `npm run test:agent-chat-privacy`
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNNER = join(ROOT, "scripts/security/agent-chat-privacy/run-suite.mjs");

describe("Cloud Agent Chat privacy suite (E4)", () => {
  it(
    "binary scan + decoy path probe pass (netns phased when unavailable)",
    () => {
      expect(existsSync(RUNNER), "run-suite.mjs missing").toBe(true);
      const dir = mkdtempSync(join(tmpdir(), "clawql-privacy-suite-test-"));
      const outMd = join(dir, "results.md");
      const outJson = join(dir, "results.json");

      const result = spawnSync(process.execPath, [RUNNER], {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          CLAWQL_PRIVACY_SUITE_OUT: outMd,
          CLAWQL_PRIVACY_SUITE_JSON: outJson,
        },
        maxBuffer: 8 * 1024 * 1024,
      });

      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(existsSync(outMd)).toBe(true);
      expect(existsSync(outJson)).toBe(true);

      const report = JSON.parse(readFileSync(outJson, "utf8")) as {
        ok: boolean;
        binary: { ok: boolean; hits: unknown[] };
        pathProbe: { ok: boolean; fsAuditHits: unknown[] };
      };
      expect(report.ok).toBe(true);
      expect(report.binary.ok).toBe(true);
      expect(report.binary.hits).toEqual([]);
      expect(report.pathProbe.ok).toBe(true);
      expect(report.pathProbe.fsAuditHits).toEqual([]);

      const md = readFileSync(outMd, "utf8");
      expect(md).toContain("Overall: **PASS**");
      expect(md).toContain("Decoy credential path probe");
    },
    120_000
  );
});
