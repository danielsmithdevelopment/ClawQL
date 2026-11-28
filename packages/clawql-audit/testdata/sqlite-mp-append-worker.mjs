/**
 * Cross-process append worker for Q2 tests.
 * Mirrors SQLiteBackend.appendSealedFromTip: BEGIN IMMEDIATE → tip → insert → COMMIT.
 */
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const dbPath = process.argv[2];
const n = Number(process.argv[3] || "20");
const label = process.argv[4] || "p";

if (!dbPath) {
  console.error("usage: worker.mjs <dbPath> <count> <label>");
  process.exit(2);
}

const db = new DatabaseSync(dbPath);
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS worm_entries (
    id TEXT PRIMARY KEY,
    chain_index INTEGER UNIQUE NOT NULL,
    hash TEXT UNIQUE NOT NULL,
    prev_hash TEXT NOT NULL,
    written_at TEXT NOT NULL,
    entry_json TEXT NOT NULL
  );
`);

for (let i = 0; i < n; i++) {
  let done = false;
  for (let attempt = 0; attempt < 64 && !done; attempt++) {
    try {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* none */
      }
      db.exec("BEGIN IMMEDIATE");
      const tipRow = db
        .prepare(`SELECT entry_json FROM worm_entries ORDER BY chain_index DESC LIMIT 1`)
        .get();
      const tip = tipRow ? JSON.parse(tipRow.entry_json) : null;
      const chainIndex = tip ? tip.chainIndex + 1 : 0;
      const prevHash = tip ? tip.hash : "0".repeat(64);
      const id = `${label}-${i}-${randomBytes(4).toString("hex")}`;
      const writtenAt = new Date().toISOString();
      const entry = {
        id,
        chainIndex,
        prevHash,
        writtenAt,
        type: "TEST",
        timestamp: writtenAt,
        sessionId: "mp",
        backendAcks: [],
      };
      entry.hash = createHash("sha256").update(JSON.stringify(entry)).digest("hex");
      db.prepare(
        `INSERT INTO worm_entries
          (id, chain_index, hash, prev_hash, written_at, entry_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(id, chainIndex, entry.hash, prevHash, writtenAt, JSON.stringify(entry));
      db.exec("COMMIT");
      done = true;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* none */
      }
      if (attempt === 63) throw e;
    }
  }
}

db.close();
