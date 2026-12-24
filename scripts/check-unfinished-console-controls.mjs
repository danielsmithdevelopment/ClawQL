#!/usr/bin/env node
/**
 * CI guard: fail if customer console source still contains the unfinished-control phrase,
 * or if a DisabledAction reason is not on the approved permission/state list.
 *
 * Run: npm run check:unfinished-console-controls
 * Self-test: node scripts/check-unfinished-console-controls.mjs --self-test
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const defaultSrc = join(root, "apps/dashboard/src");

const APPROVED_DISABLED_ACTION_REASONS = [
  "Approve this connection in Review first",
  "Demo fixture entries are not a verified hash chain.",
  "Only billing admins can send invites",
  "Only billing admins can manage members",
];

const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx"]);

function isTestFile(path) {
  return /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/.test(path) || path.endsWith(".wire.test.ts");
}

function walk(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) {
      if (name === "node_modules" || name === "dist") continue;
      walk(path, files);
      continue;
    }
    if (SOURCE_EXT.has(extname(name))) files.push(path);
  }
  return files;
}

function disabledActionReasons(text) {
  const reasons = [];
  const re = /<DisabledAction\b([^>]*)>/g;
  let match;
  while ((match = re.exec(text))) {
    const attrs = match[1] ?? "";
    const reasonMatch =
      attrs.match(/\breason=\{?["']([^"']+)["']\}?/) ||
      attrs.match(/\breason=\{([A-Z0-9_]+)\}/);
    if (reasonMatch) reasons.push(reasonMatch[1]);
  }
  return reasons;
}

function resolveConstReason(text, name) {
  const re = new RegExp(`(?:const|let)\\s+${name}\\s*=\\s*["']([^"']+)["']`);
  return text.match(re)?.[1] ?? name;
}

export function scanDashboardSrc(srcRoot) {
  const comingSoon = [];
  const unapprovedDisabledReasons = [];
  for (const file of walk(srcRoot)) {
    if (isTestFile(file)) continue;
    const text = readFileSync(file, "utf8");
    const rel = relative(srcRoot, file);
    if (/coming soon/i.test(text)) {
      comingSoon.push(rel);
    }
    if (!text.includes("DisabledAction")) continue;
    for (const raw of disabledActionReasons(text)) {
      const reason = /^[A-Z0-9_]+$/.test(raw) ? resolveConstReason(text, raw) : raw;
      if (!APPROVED_DISABLED_ACTION_REASONS.includes(reason)) {
        unapprovedDisabledReasons.push(`${rel}: ${reason}`);
      }
    }
  }
  return { comingSoon, unapprovedDisabledReasons };
}

function runSelfTest() {
  const dir = mkdtempSync(join(tmpdir(), "unfinished-console-"));
  try {
    mkdirSync(join(dir, "components"), { recursive: true });
    writeFileSync(join(dir, "components", "Planted.tsx"), 'export const x = "Coming soon";\n');
    const planted = scanDashboardSrc(dir);
    if (planted.comingSoon.length === 0) {
      console.error("self-test failed: planted Coming soon was not detected");
      process.exit(1);
    }

    writeFileSync(
      join(dir, "components", "Planted.tsx"),
      'export function Planted() { return <DisabledAction reason="Rotate later">Go</DisabledAction>; }\n',
    );
    const badReason = scanDashboardSrc(dir);
    if (badReason.unapprovedDisabledReasons.length === 0) {
      console.error("self-test failed: unapproved DisabledAction reason was not detected");
      process.exit(1);
    }

    writeFileSync(
      join(dir, "components", "Planted.tsx"),
      'export function Planted() { return <DisabledAction reason="Only billing admins can manage members">Manage</DisabledAction>; }\n',
    );
    const allowed = scanDashboardSrc(dir);
    if (allowed.comingSoon.length !== 0 || allowed.unapprovedDisabledReasons.length !== 0) {
      console.error("self-test failed: approved permission reason should pass");
      process.exit(1);
    }

    writeFileSync(join(dir, "components", "ok.test.ts"), 'export const x = "Coming soon";\n');
    writeFileSync(join(dir, "components", "Planted.tsx"), "export const x = 1;\n");
    const testsOk = scanDashboardSrc(dir);
    if (testsOk.comingSoon.length !== 0) {
      console.error("self-test failed: test files should be allowed to mention coming soon");
      process.exit(1);
    }

    console.log("check-unfinished-console-controls self-test passed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  if (process.argv.includes("--self-test")) {
    runSelfTest();
    return;
  }
  const srcRoot = process.argv[2] ? resolve(process.cwd(), process.argv[2]) : defaultSrc;
  const result = scanDashboardSrc(srcRoot);
  if (result.comingSoon.length || result.unapprovedDisabledReasons.length) {
    if (result.comingSoon.length) {
      console.error('Found "coming soon" in apps/dashboard/src (excluding tests):');
      for (const file of result.comingSoon) console.error(`  ${file}`);
    }
    if (result.unapprovedDisabledReasons.length) {
      console.error("Found DisabledAction reasons that are not on the approved list:");
      for (const row of result.unapprovedDisabledReasons) console.error(`  ${row}`);
    }
    process.exit(1);
  }
  console.log("check-unfinished-console-controls: clean");
}

main();
