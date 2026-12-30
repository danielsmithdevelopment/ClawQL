#!/usr/bin/env node
/**
 * Compare a masked run-results.json with the committed baseline and print a
 * markdown report. A baseline row with no current result is reported as not run.
 *
 *   --problems <problems.jsonl>  list tools and scripts that could not run
 *   --fail-on-regression         exit 1 on a runner problem or a pass that now fails
 *   --fail-on-drift              exit 1 on any status change
 */
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function compare(baseline, current) {
  const ids = [...new Set([...baseline.keys(), ...current.keys()])].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );
  return ids
    .map((id) => ({
      id,
      before: baseline.get(id)?.status ?? "(not in baseline)",
      after: current.get(id)?.status ?? "(not run)",
      notes: current.get(id)?.notes ?? "No script recorded this row.",
    }))
    .filter((row) => row.before !== row.after);
}

export function report({ baseline, current, problems }) {
  const changes = compare(baseline, current);
  const regressions = changes.filter((c) => c.before === "pass" && c.after === "fail");
  const lines = ["## Behavioral matrix diff against baseline", ""];
  const count = (rows, status) => [...rows.values()].filter((r) => r.status === status).length;
  const statuses = ["pass", "fail", "blocked", "deferred"];
  lines.push(`| | ${statuses.join(" | ")} | not run |`, "| --- | --- | --- | --- | --- | --- |");
  const notRun = [...baseline.keys()].filter((id) => !current.has(id)).length;
  lines.push(`| Baseline | ${statuses.map((s) => count(baseline, s)).join(" | ")} | |`);
  lines.push(`| This run | ${statuses.map((s) => count(current, s)).join(" | ")} | ${notRun} |`, "");
  if (problems.length) {
    lines.push("### Checks that could not run", "");
    for (const p of problems) lines.push(`- ${p.script}: ${p.kind}: ${p.detail}`);
    lines.push("");
  }
  const table = (title, rows) => {
    if (!rows.length) return;
    lines.push(`### ${title}`, "", "| ID | Baseline | Current | Reason |", "| --- | --- | --- | --- |");
    for (const row of rows) {
      const reason = row.notes.replace(/\s+/g, " ").slice(0, 220).replace(/[\\|]/g, "\\$&");
      lines.push(`| ${row.id} | ${row.before} | ${row.after} | ${reason} |`);
    }
    lines.push("");
  };
  table("Passed in the baseline, fails now", regressions);
  table("Other status changes", changes.filter((c) => !regressions.includes(c)));
  if (!changes.length) lines.push("No status changes.", "");
  return { markdown: `${lines.join("\n")}\n`, changes, regressions };
}

function rows(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  return new Map((Array.isArray(data) ? data : data.results || []).map((row) => [row.id, row]));
}

function main(argv) {
  const args = [...argv];
  const at = args.indexOf("--problems");
  const problemsPath = at >= 0 ? args.splice(at, 2)[1] : "";
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  const [baselinePath, currentPath] = args.filter((a) => !a.startsWith("--"));
  if (!baselinePath || !currentPath) {
    console.error("usage: node diff-baseline.mjs <baseline.json> <current.json> [options]");
    return 2;
  }
  const problems =
    problemsPath && existsSync(problemsPath)
      ? readFileSync(problemsPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const result = report({ baseline: rows(baselinePath), current: rows(currentPath), problems });
  process.stdout.write(result.markdown);
  if (flags.has("--fail-on-drift") && result.changes.length) return 1;
  if (flags.has("--fail-on-regression") && (result.regressions.length || problems.length)) return 1;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
