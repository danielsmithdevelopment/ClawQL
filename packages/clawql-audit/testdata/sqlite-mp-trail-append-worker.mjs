/**
 * Q2 worker using real ClawQL append path:
 * WORMAuditTrail + SQLiteBackend.appendSealedFromTip under BEGIN IMMEDIATE.
 *
 * usage:
 *   node sqlite-mp-trail-append-worker.mjs <dbPath> <count> <label> <startAtMs>
 *
 * Wait for startAtMs *after* creating the trail (import/create can drift), then
 * append so both processes overlap on the write loop.
 */
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const dbPath = process.argv[2];
const n = Number(process.argv[3] || "20");
const label = process.argv[4] || "p";
const startAtMs = Number(process.argv[5] || "0");

if (!dbPath) {
  console.error("usage: sqlite-mp-trail-append-worker.mjs <dbPath> <count> <label> <startAtMs>");
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "dist", "index.js");
const { MemoryBackend, SQLiteBackend, WORMAuditTrail } = await import(
  pathToFileURL(distIndex).href
);

const trail = await WORMAuditTrail.create({
  writeDialectFixedOnBoot: false,
  local: new SQLiteBackend({ path: dbPath }),
  remote: new MemoryBackend(),
  retryMaxAttempts: 2,
  retryBackoffMs: 1,
  reconcileIntervalMs: 0,
  merkleBatchSize: 0,
});

try {
  if (Number.isFinite(startAtMs) && startAtMs > Date.now()) {
    await new Promise((r) => setTimeout(r, startAtMs - Date.now()));
  }
  for (let i = 0; i < n; i++) {
    await trail.append({
      type: "SESSION_START",
      timestamp: new Date().toISOString(),
      sessionId: "p1-q2",
      metadata: { label, i },
    });
  }
  process.stdout.write("ok\n");
} finally {
  await trail.stop();
}
