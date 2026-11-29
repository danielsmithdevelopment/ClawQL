/**
 * U1: cross-process trail boot worker.
 * Boots WORMAuditTrail with writeDialectFixedOnBoot (default) on a shared SQLite path
 * under CLAWQL_HOME, then exits. Concurrent boots must treat "already exists" as success.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const home = process.argv[2];
if (!home) {
  console.error("usage: sqlite-mp-dialect-boot-worker.mjs <CLAWQL_HOME>");
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "dist", "index.js");
const { MemoryBackend, SQLiteBackend, WORMAuditTrail } = await import(
  pathToFileURL(distIndex).href
);

const wormDir = join(home, "worm");
mkdirSync(wormDir, { recursive: true });
const dbPath = join(wormDir, "clawql-worm.sqlite");

const trail = await WORMAuditTrail.create({
  local: new SQLiteBackend({ path: dbPath }),
  remote: new MemoryBackend(),
  retryMaxAttempts: 2,
  retryBackoffMs: 1,
  reconcileIntervalMs: 0,
  merkleBatchSize: 0,
});
await trail.stop();
process.stdout.write("ok\n");
