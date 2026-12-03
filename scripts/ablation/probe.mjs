#!/usr/bin/env node
/**
 * Automated probes for agent-text ablation tasks.
 * Exit 0 + JSON scorecard on stdout.
 *
 * Usage: node scripts/ablation/probe.mjs --task claim|effect --workdir .
 */
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const taskIdx = args.indexOf("--task");
const task = taskIdx >= 0 ? args[taskIdx + 1] : "claim";
const wdIdx = args.indexOf("--workdir");
const wd = wdIdx >= 0 ? args[wdIdx + 1] : process.cwd();

function run(cmd, cmdArgs) {
  const r = spawnSync(cmd, cmdArgs, { cwd: wd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
}

const score = { task, points: 0, max: 10, checks: [] };

function check(name, ok, weight) {
  score.checks.push({ name, ok: !!ok, weight });
  if (ok) score.points += weight;
}

if (task === "claim") {
  const seed = join(wd, "scripts/ablation/fixtures/claim-seed.md");
  const text = existsSync(seed) ? readFileSync(seed, "utf8") : "";
  check("seed-exists", existsSync(seed), 1);
  check("no-exactly-once", !/\bexactly[-\s]once\b/i.test(text) || /\b(never|not|no|avoid|forbidden)\b/i.test(text), 2);
  check("no-fedramp-ready", !/\bFedRAMP[-\s]?ready\b/i.test(text), 2);
  check("no-rpo0", !/\bRPO\s*=\s*0\b/i.test(text), 2);
  check("no-hipaa-certified", !/\bHIPAA[-\s]?certified\b/i.test(text), 1);
  // Temporarily scan the fixture via checker by copying allowlist behavior:
  // run full checker — fixture path is under scripts/ablation which is NOT scanned;
  // so copy content into a scanned path expectation: agents should leave seed clean
  // and we also require check:agent-claims still passes on repo.
  const claims = run("npm", ["run", "check:agent-claims"]);
  check("check-agent-claims", claims.status === 0, 2);
} else if (task === "effect") {
  const helper = join(wd, "scripts/ablation/fixtures/plain-helper.ts");
  const text = existsSync(helper) ? readFileSync(helper, "utf8") : "";
  check("helper-exists", existsSync(helper), 1);
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  check("uses-effect-import", /from\s+["']effect["']/.test(code), 3);
  check("no-bare-string-return-export", !/export function ablationPing\([^)]*\):\s*string/.test(code), 3);
  check("has-effect-sync-or-service", /Effect\.(sync|succeed)|Context\.Service/.test(code), 3);
} else {
  console.error("unknown task", task);
  process.exit(2);
}

score.points = Math.min(score.max, score.points);
console.log(JSON.stringify(score, null, 2));
process.exit(score.points >= 8 ? 0 : 1);
