#!/usr/bin/env node
/**
 * Fail a pull request that changes public website or docs brand images
 * unless the pull request has the go-public label.
 *
 * The public claim check reads text only, so a logo or share image can
 * ship a new name while the page text still uses the current one.
 */
import { execFileSync } from "node:child_process";

const LABEL = "go-public";
const WATCHED = [
  /^apps\/www\/public\/(?:brand\/|favicon\.ico$|apple-touch-icon\.png$|og-image\.png$|ClawQL-logo\.jpeg$)/,
  /^apps\/docs-astro\/public\/(?:brand\/|favicon\.ico$|apple-touch-icon\.png$|og-image\.png$|ClawQL-logo\.jpeg$)/,
];

function changedFiles(base, head) {
  const out = execFileSync("git", ["diff", "--name-only", `${base}...${head}`], {
    encoding: "utf8",
  });
  return out.split("\n").map((line) => line.trim()).filter(Boolean);
}

function labelsFromEnv() {
  const raw = process.env.PR_LABELS ?? "";
  return raw.split(",").map((item) => item.trim()).filter(Boolean);
}

const base = process.env.PR_BASE_SHA;
const head = process.env.PR_HEAD_SHA ?? "HEAD";
if (!base) {
  console.error("PR_BASE_SHA is required");
  process.exit(1);
}

const hits = changedFiles(base, head).filter((file) => WATCHED.some((rule) => rule.test(file)));
if (hits.length === 0) {
  console.log("public brand assets unchanged");
  process.exit(0);
}

if (labelsFromEnv().includes(LABEL)) {
  console.log(`public brand assets changed with ${LABEL}:`);
  for (const file of hits) console.log(`  ${file}`);
  process.exit(0);
}

console.error("Public website or docs brand images changed without the go-public label:");
for (const file of hits) console.error(`  ${file}`);
console.error("Merging deploys those sites. Add the go-public label only when the public launch is approved.");
process.exit(1);
