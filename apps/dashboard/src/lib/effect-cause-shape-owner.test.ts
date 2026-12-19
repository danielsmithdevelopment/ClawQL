/**
 * Effect 4 moved Fail payloads from `cause.failures` to `cause.reasons`.
 * Hand-rolled walkers kept returning plausible HTTP statuses while missing
 * the typed error. Only `effect-exit-message.ts` may read that shape.
 *
 * Dashboard ESLint is the edit-time guard; this scan is the CI guard
 * (`npm run test --prefix apps/dashboard`).
 *
 * The ban is intentionally broad: `.failures` / `.reasons` on any object.
 * If this is not an Effect cause, disable with a comment naming the type.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

const OWNER = "lib/effect-exit-message.ts";

const CAUSE_SHAPE_SCAN_MESSAGE =
  "Direct .failures / .reasons access is reserved for Effect cause reads in effect-exit-message.ts. If this is not an Effect cause, disable with a comment naming the type.";

function walkDashboardSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next") continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walkDashboardSources(path, out);
    else if (
      /\.(ts|tsx)$/.test(name) &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".test.tsx")
    ) {
      out.push(path);
    }
  }
  return out;
}

/** Disable comments must name the non-cause type, e.g. `-- ValidationResult`. */
function isCauseShapeDisable(line: string): boolean {
  return (
    /eslint-disable(?:-next-line|-line)?\b/.test(line) && /--\s*[A-Za-z][A-Za-z0-9._]*/.test(line)
  );
}

/** Catch `.failures` / `.reasons`, computed access, and `"failures" in cause`. */
function findCauseShapeHits(text: string, file: string): string[] {
  const hits: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const prev = i > 0 ? (lines[i - 1] ?? "") : "";
    if (isCauseShapeDisable(line) || isCauseShapeDisable(prev)) continue;
    if (/\.failures\b/.test(line)) hits.push(`${file}: .failures`);
    if (/\.reasons\b/.test(line)) hits.push(`${file}: .reasons`);
    if (/\[[\s]*["']failures["'][\s]*\]/.test(line)) hits.push(`${file}: ["failures"]`);
    if (/\[[\s]*["']reasons["'][\s]*\]/.test(line)) hits.push(`${file}: ["reasons"]`);
    if (/["']failures["']\s+in\s+/.test(line)) hits.push(`${file}: "failures" in`);
    if (/["']reasons["']\s+in\s+/.test(line)) hits.push(`${file}: "reasons" in`);
  }
  return hits;
}

describe("Effect cause-shape owner (dashboard)", () => {
  it("bans direct cause.failures / cause.reasons access outside the owner module", () => {
    const root = join(__dirname, "..");
    const hits: string[] = [];
    for (const file of walkDashboardSources(root)) {
      const rel = relative(root, file).replaceAll("\\", "/");
      if (rel === OWNER) continue;
      hits.push(...findCauseShapeHits(readFileSync(file, "utf8"), rel));
    }
    expect(hits, CAUSE_SHAPE_SCAN_MESSAGE).toEqual([]);
  });

  it("scanner catches member, computed, and in-operator shapes", () => {
    expect(findCauseShapeHits(`const first = cause.failures[0]`, "a.ts")).toEqual([
      "a.ts: .failures",
    ]);
    expect(findCauseShapeHits(`const rows = exit.cause.reasons`, "b.ts")).toEqual([
      "b.ts: .reasons",
    ]);
    expect(findCauseShapeHits(`cause["failures"]`, "c.ts")).toEqual(['c.ts: ["failures"]']);
    expect(findCauseShapeHits(`cause['reasons']`, "d.ts")).toEqual(['d.ts: ["reasons"]']);
    expect(findCauseShapeHits(`if ("failures" in cause) {}`, "e.ts")).toEqual([
      'e.ts: "failures" in',
    ]);
    expect(findCauseShapeHits(`if ("reasons" in cause) {}`, "f.ts")).toEqual([
      'f.ts: "reasons" in',
    ]);
    expect(findCauseShapeHits(`firstEffectFailureError(exit.cause)`, "ok.ts")).toEqual([]);
    expect(
      findCauseShapeHits(
        `const r = result.reasons; // eslint-disable-line no-restricted-properties -- ValidationResult`,
        "allowed.ts"
      )
    ).toEqual([]);
    expect(
      findCauseShapeHits(
        `// eslint-disable-next-line no-restricted-properties -- ValidationResult\nconst r = result.reasons;`,
        "allowed-next.ts"
      )
    ).toEqual([]);
  });
});
