#!/usr/bin/env node
/**
 * Fail when code reads an allowlisted JSON state store with readFileSync or existsSync.
 * Those stores live in Postgres when CLAWQL_STATE_DATABASE_URL is set.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const allowlistedNames = [
  "virtual-keys.json",
  "fallback-chains.json",
  "identities.json",
  "api-keys.json",
  "issued-api-key-orgs.json",
  "org-credits.json",
  "agent-sessions.json",
  "webauthn-credentials.json",
  "passkey-recovery.json",
  "agent-chat-usage.json",
  "review-evidence.json",
  "memory-erasure.json",
  "console-sessions",
];

const baseline = new Set(["src/composition/gateway-auth.ts", "src/onboarding/gateway-cli.ts"]);

const hits = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git") continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path);
      continue;
    }
    if (
      !/\.(ts|tsx|js|mjs)$/.test(name) ||
      name.endsWith(".test.ts") ||
      name.endsWith(".test.mjs")
    ) {
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (!/\b(readFileSync|existsSync)\b/.test(text)) continue;
    if (!allowlistedNames.some((store) => text.includes(store))) continue;
    const rel = relative(root, path);
    if (baseline.has(rel)) continue;
    hits.push(rel);
  }
}

for (const dir of ["src", "packages", "apps/dashboard/src"]) {
  walk(join(root, dir));
}

if (hits.length) {
  console.error("Direct disk reads of allowlisted state stores:");
  for (const hit of hits) console.error(`  ${hit}`);
  process.exit(1);
}

console.log("check:state-direct-reads ok");
