#!/usr/bin/env node
/**
 * Fail closed if any `*postgres*.integration.test.ts` file in the repository, or
 * any test that takes the shared state database lock, is not explicitly
 * referenced by at least one `.github/workflows/*.yml` file. Tests with the lock
 * are left out of the whole-suite Postgres run, so nothing else would run them.
 *
 * Prevents silent CI coverage gaps where a new Postgres integration test is
 * committed but never wired into a workflow job with a live Postgres service.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  "artifacts",
  "coverage",
  ".turbo",
]);

const POSTGRES_IT_RE = /postgres.*\.integration\.test\.ts$/;
const TAKES_STATE_LOCK_RE = /\bacquireStatePostgresTestLock\b/;

function needsWorkflowReference(name, full) {
  if (!name.endsWith(".test.ts")) return false;
  return POSTGRES_IT_RE.test(name) || TAKES_STATE_LOCK_RE.test(readFileSync(full, "utf8"));
}

/**
 * Recursively find the test files under `rootDir` that a workflow must name.
 * @param {string} rootDir
 * @returns {string[]} sorted POSIX-normalized repo-relative paths
 */
export function findPostgresIntegrationTests(rootDir) {
  /** @type {string[]} */
  const found = [];

  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && needsWorkflowReference(entry.name, full)) {
        found.push(relative(rootDir, full).split("\\").join("/"));
      }
    }
  };

  walk(rootDir);
  return found.sort();
}

/**
 * Read all non-comment lines from `.github/workflows/*.yml`.
 * @param {string} rootDir
 * @returns {string}
 */
export function loadWorkflowActiveText(rootDir) {
  const wfDir = join(rootDir, ".github", "workflows");
  const chunks = [];
  for (const name of readdirSync(wfDir).sort()) {
    if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
    const full = join(wfDir, name);
    if (!statSync(full).isFile()) continue;
    const raw = readFileSync(full, "utf8");
    const active = raw
      .split(/\r?\n/)
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    chunks.push(active);
  }
  return chunks.join("\n");
}

/**
 * Return candidate reference paths a workflow may use to invoke `relPath`.
 * For workspace apps invoked after `cd apps/<app>`, allow the app-relative path
 * (e.g. `src/lib/managed/live/foo.postgres.integration.test.ts`) in addition to
 * the full repo-relative path.
 * @param {string} relPath
 * @returns {string[]}
 */
export function candidateWorkflowRefs(relPath) {
  const candidates = [relPath];
  const appMatch = /^apps\/[^/]+\/(.+)$/.exec(relPath);
  if (appMatch?.[1]) {
    candidates.push(appMatch[1]);
  }
  return candidates;
}

/**
 * Find any `*postgres*.integration.test.ts` files not referenced in workflows.
 * @param {string} rootDir
 * @returns {{ total: number; orphaned: string[]; wired: string[] }}
 */
export function checkPostgresTestsInWorkflows(rootDir) {
  const tests = findPostgresIntegrationTests(rootDir);
  const workflowText = loadWorkflowActiveText(rootDir);
  /** @type {string[]} */
  const orphaned = [];
  /** @type {string[]} */
  const wired = [];

  for (const relPath of tests) {
    const refs = candidateWorkflowRefs(relPath);
    const matched = refs.some((ref) => workflowText.includes(ref));
    if (matched) {
      wired.push(relPath);
    } else {
      orphaned.push(relPath);
    }
  }

  return { total: tests.length, orphaned, wired };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootDir = process.cwd();
  const result = checkPostgresTestsInWorkflows(rootDir);
  if (result.orphaned.length > 0) {
    console.error(
      `ERROR: ${result.orphaned.length} Postgres integration test(s) are not wired into .github/workflows/*.yml:`
    );
    for (const file of result.orphaned) {
      console.error(`  - ${file}`);
    }
    process.exit(1);
  }
  console.log(
    `OK: all ${result.total} Postgres integration test(s) are referenced in .github/workflows/*.yml`
  );
}
