/**
 * P3 redrive worker: race `resolvePendingOutcomeUnknown(retry_with_key)` across
 * processes after a consume (audit 2.18 CAS on redriveClaimedAt).
 *
 * Env: CLAWQL_HOME, CLAWQL_PENDING_STORE=sqlite, CONSUME_EID, CONSUME_BY,
 *      CONSUME_ATTEMPTS, CONSUME_START_AT_MS (optional)
 */
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const home = process.env.CLAWQL_HOME;
const eid = process.env.CONSUME_EID;
const by = process.env.CONSUME_BY ?? `pid:${process.pid}`;
const attempts = Number(process.env.CONSUME_ATTEMPTS ?? "20");
const startAtMs = Number(process.env.CONSUME_START_AT_MS ?? "0");

if (!home || !eid) {
  console.error("multiprocess-redrive-worker: CLAWQL_HOME and CONSUME_EID required");
  process.exit(2);
}

process.env.CLAWQL_PENDING_STORE = process.env.CLAWQL_PENDING_STORE || "sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "..", "dist", "index.js");
const { resolvePendingOutcomeUnknown } = await import(pathToFileURL(distIndex).href);

if (Number.isFinite(startAtMs) && startAtMs > Date.now()) {
  await new Promise((r) => setTimeout(r, startAtMs - Date.now()));
}

let wins = 0;
let losses = 0;

for (let i = 0; i < attempts; i++) {
  try {
    const claimed = await resolvePendingOutcomeUnknown(eid, "retry_with_key", home);
    if (claimed?.redriveClaimedAt) {
      wins += 1;
    } else {
      losses += 1;
    }
  } catch {
    losses += 1;
  }
}

if (process.send) {
  process.send({ wins, losses, label: by });
}
process.exit(0);
