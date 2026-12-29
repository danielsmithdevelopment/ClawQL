/**
 * Runs a whole Vitest suite with JSON state in Postgres instead of files.
 *
 * Differences from the default (file) run:
 *  - every test process gets the least-privilege app and system URLs (`setup.mjs`);
 *  - hand-written environments in tests (`{ CLAWQL_HOME: home }`) also get those URLs.
 *    Without them the store under test would quietly use files;
 *  - a test file fails when a state store is written to disk (`setup.mjs`);
 *  - the run fails when two test files share rows or a write skips row-level
 *    security (`global-setup.mjs`).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const TEST_FILE = /\.test\.[cm]?tsx?$/;
/** These tests truncate or drop the shared tables, so they cannot run beside others. */
const NEEDS_WHOLE_DATABASE = /\bacquireStatePostgresTestLock\b/;

/**
 * Test files that need the whole database. CI runs them one at a time in the
 * `state-postgres-json` job; `check:postgres-tests-in-workflows` proves each is listed there.
 */
export function needsWholeDatabase(path) {
  return NEEDS_WHOLE_DATABASE.test(readFileSync(path, "utf8"));
}

/** Add the state URLs to each object literal that sets `CLAWQL_HOME`. Keeps line numbers. */
export function addStateUrlsToTestEnvs(code, id) {
  if (!code.includes("CLAWQL_HOME")) return null;
  const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true);
  const at = [];
  const named = (literal, name) =>
    literal.properties.find((property) => property.name && property.name.getText() === name);
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const home = named(node, "CLAWQL_HOME");
      if (home && !named(node, "CLAWQL_STATE_DATABASE_URL")) at.push(home.getStart());
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (at.length === 0) return null;
  let out = code;
  for (const position of at.reverse()) {
    out = `${out.slice(0, position)}...globalThis.__clawqlStateTestEnv(), ${out.slice(position)}`;
  }
  return { code: out, map: null };
}

/** Vitest settings to merge over a suite's normal config. */
export function postgresStateMode() {
  return {
    plugins: [
      {
        name: "clawql-postgres-state-test-env",
        enforce: "pre",
        transform(code, id) {
          const path = id.split("?")[0];
          return TEST_FILE.test(path) ? addStateUrlsToTestEnvs(code, path) : null;
        },
      },
    ],
    test: {
      globalSetup: [join(here, "global-setup.mjs")],
      setupFiles: [join(here, "setup.mjs")],
    },
  };
}
