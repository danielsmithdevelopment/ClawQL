#!/usr/bin/env node
/**
 * Compare a masked run-results.json with the committed baseline.
 * Prints a markdown table of status changes. Exit 0 even when statuses drift,
 * so the nightly job can publish the diff. Pass --fail-on-drift to exit 1.
 */
import { readFileSync } from "node:fs";

const baselinePath = process.argv[2];
const currentPath = process.argv[3];
const failOnDrift = process.argv.includes("--fail-on-drift");
if (!baselinePath || !currentPath) {
  console.error("usage: node diff-baseline.mjs <baseline.json> <current.json> [--fail-on-drift]");
  process.exit(2);
}

function byId(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  const rows = Array.isArray(data) ? data : data.results || [];
  return new Map(rows.map((row) => [row.id, row.status]));
}

const baseline = byId(baselinePath);
const current = byId(currentPath);
const ids = [...new Set([...baseline.keys(), ...current.keys()])].sort();
const changes = [];
for (const id of ids) {
  const before = baseline.get(id) ?? "(missing)";
  const after = current.get(id) ?? "(missing)";
  if (before !== after) changes.push({ id, before, after });
}

const lines = [
  "## Behavioral matrix diff against baseline",
  "",
  `Baseline rows: ${baseline.size}. Current rows: ${current.size}. Status changes: ${changes.length}.`,
  "",
];
if (changes.length === 0) {
  lines.push("No status changes.");
} else {
  lines.push("| ID | Baseline | Current |", "| --- | --- | --- |");
  for (const change of changes) {
    lines.push(`| ${change.id} | ${change.before} | ${change.after} |`);
  }
}
const markdown = `${lines.join("\n")}\n`;
process.stdout.write(markdown);
if (failOnDrift && changes.length > 0) process.exit(1);
