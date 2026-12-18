#!/usr/bin/env node
/**
 * Cloud Agent Chat privacy suite (Track E4) — release gate entrypoint.
 *
 * Steps:
 *   1. Binary/string scan of Agent Chat sources + clawql-agents dist
 *   2. Decoy credential HOME + inventory path probe (fs audit; strace when present)
 *   3. Optional netns smoke (full multi-agent capture still phased)
 *
 * Usage:
 *   node scripts/security/agent-chat-privacy/run-suite.mjs
 *   CLAWQL_PRIVACY_SUITE_OUT=/tmp/out.md node ...
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runBinaryScan } from "./binary-scan.mjs";
import { runNetnsProbe } from "./netns-probe.mjs";
import { runPathProbe } from "./path-probe.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");

const outPath =
  process.env.CLAWQL_PRIVACY_SUITE_OUT?.trim() ||
  join(root, "docs/release/agent-chat-privacy-suite-results.md");

const binary = runBinaryScan(root);
const pathProbe = runPathProbe();
const netns = runNetnsProbe();

const ok = binary.ok && pathProbe.ok && netns.ok;
const generatedAt = new Date().toISOString();

const report = {
  ok,
  generatedAt,
  track: "E4",
  binary,
  pathProbe: {
    ok: pathProbe.ok,
    strace: pathProbe.strace,
    fsAuditHits: pathProbe.fsAudit.hits,
    inventory: pathProbe.inventory,
    error: pathProbe.error,
  },
  netns,
};

const md = renderMarkdown(report);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, md, "utf8");

const jsonOut = process.env.CLAWQL_PRIVACY_SUITE_JSON?.trim();
if (jsonOut) {
  mkdirSync(dirname(jsonOut), { recursive: true });
  writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

process.stdout.write(md);
if (!ok) {
  process.stderr.write(
    `\nERROR: agent-chat privacy suite failed (see ${outPath})\n${pathProbe.error || ""}\n`
  );
  process.exit(1);
}

/**
 * @param {typeof report} report
 */
function renderMarkdown(report) {
  const lines = [
    "# Agent Chat privacy suite results",
    "",
    `Generated: \`${report.generatedAt}\``,
    "",
    `Overall: **${report.ok ? "PASS" : "FAIL"}**`,
    "",
    "This file sits beside Cloud release notes (`docs/release/RELEASE_NOTES_*.md`) so a tagged release can point at the latest privacy gate outcome.",
    "",
    "## Coverage",
    "",
    "| Check | Status | Notes |",
    "| --- | --- | --- |",
    `| Binary/string scan | ${report.binary.ok ? "PASS" : "FAIL"} | Agent Chat sources + \`packages/clawql-agents/dist\` |`,
    `| Decoy credential path probe | ${report.pathProbe.ok ? "PASS" : "FAIL"} | Inventory only; agents disabled; fs-audit${report.pathProbe.strace.available ? " + strace" : " (strace skipped)"} |`,
    `| Network-namespace smoke | ${report.netns.ok ? "PASS" : "FAIL"} | ${report.netns.phased ? "phased / optional" : "ran"} |`,
    "",
    "## Phased (not yet a hard claim)",
    "",
    "- Full netns capture across **install → launch → multi-agent session → quit** (packet layer).",
    "- Strace openat coverage when `strace` is absent on the host (Node fs-audit still runs).",
    "",
    "## Binary scan",
    "",
    `- Files scanned: **${report.binary.scanned.length}**`,
    `- Hits: **${report.binary.hits.length}**`,
    "",
  ];

  if (report.binary.hits.length > 0) {
    lines.push("```json", JSON.stringify(report.binary.hits, null, 2), "```", "");
  }

  lines.push(
    "## Path probe",
    "",
    `- Strace: ${report.pathProbe.strace.available ? "used" : report.pathProbe.strace.skipped || "skipped"}`,
    `- FS-audit decoy hits: **${report.pathProbe.fsAuditHits.length}**`,
    `- Inventory present agents: ${(report.pathProbe.inventory?.present || []).join(", ") || "(none)"}`,
    ""
  );

  if (report.pathProbe.error) {
    lines.push("```", report.pathProbe.error, "```", "");
  }

  lines.push(
    "## Netns",
    "",
    report.netns.skipped || "Inventory probe completed inside c15-netns-enter.",
    "",
    "---",
    "",
    "Run: `npm run test:agent-chat-privacy`",
    ""
  );

  return lines.join("\n");
}
