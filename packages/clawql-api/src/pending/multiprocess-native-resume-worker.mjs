/**
 * P3 / NativeResume worker: multi-process race through the real native gate
 * (`gateNativeToolBeforeInvoke` → `tryConsumeApprovedMandate`), not raw SQL.
 *
 * Env:
 *   CLAWQL_HOME, CLAWQL_PENDING_STORE=sqlite, CLAWQL_OPERATION_RISK_ENFORCE=1
 *   NATIVE_TOOL, NATIVE_ARGS_JSON (bind args without approvedExecutionId)
 *   CONSUME_EID, CONSUME_BY, CONSUME_ATTEMPTS, CONSUME_START_AT_MS (optional)
 */
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const home = process.env.CLAWQL_HOME;
const eid = process.env.CONSUME_EID;
const toolName = process.env.NATIVE_TOOL || "clawql_settings_update";
const by = process.env.CONSUME_BY ?? `pid:${process.pid}`;
const attempts = Number(process.env.CONSUME_ATTEMPTS ?? "20");
const startAtMs = Number(process.env.CONSUME_START_AT_MS ?? "0");
const bindArgs = JSON.parse(process.env.NATIVE_ARGS_JSON || "{}");

if (!home || !eid) {
  console.error("multiprocess-native-resume-worker: CLAWQL_HOME and CONSUME_EID required");
  process.exit(2);
}

process.env.CLAWQL_PENDING_STORE = process.env.CLAWQL_PENDING_STORE || "sqlite";
process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "..", "dist", "index.js");
const { gateNativeToolBeforeInvoke } = await import(pathToFileURL(distIndex).href);

// Process WORM append is best-effort and no-ops until boot — enable for shared-file audit.
if (process.env.CLAWQL_WORM_ENABLED !== "0") {
  const { bootProcessWormFromEnv } = await import("clawql-audit");
  await bootProcessWormFromEnv();
}

if (Number.isFinite(startAtMs) && startAtMs > Date.now()) {
  await new Promise((r) => setTimeout(r, startAtMs - Date.now()));
}

let wins = 0;
let losses = 0;

for (let i = 0; i < attempts; i++) {
  const args = { ...bindArgs, approvedExecutionId: eid };
  const decision = await gateNativeToolBeforeInvoke({
    toolName,
    args,
    env: process.env,
  });
  if (!decision.blocked && decision.consumedExecutionId === eid) {
    wins += 1;
  } else {
    losses += 1;
  }
}

if (process.send) {
  process.send({ wins, losses, label: by });
}
process.exit(0);
