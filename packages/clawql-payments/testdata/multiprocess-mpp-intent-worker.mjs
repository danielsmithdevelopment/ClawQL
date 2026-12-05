/**
 * P4 worker: race ensureMppStripeIntent on a shared CLAWQL_HOME.
 *
 * Env: CLAWQL_HOME, DURABLE_ID, PROPOSED_KEY_SUFFIX, CONSUME_START_AT_MS, WORKER_LABEL
 */
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const home = process.env.CLAWQL_HOME;
const durableId = process.env.DURABLE_ID || "chal_shared";
const startAtMs = Number(process.env.CONSUME_START_AT_MS || "0");
const label = process.env.WORKER_LABEL || `pid:${process.pid}`;

if (!home) {
  console.error("multiprocess-mpp-intent-worker: CLAWQL_HOME required");
  process.exit(2);
}

process.env.CLAWQL_HOME = home;

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "dist", "index.js");
const distStripe = join(here, "..", "dist", "stripe", "index.js");
const { ensureMppStripeIntent } = await import(pathToFileURL(distIndex).href);
const { stripeIdempotencyKeyForMpp } = await import(pathToFileURL(distStripe).href);

if (Number.isFinite(startAtMs) && startAtMs > Date.now()) {
  await new Promise((r) => setTimeout(r, startAtMs - Date.now()));
}

const proposedKey =
  stripeIdempotencyKeyForMpp(durableId) +
  (process.env.PROPOSED_KEY_SUFFIX ? `:${process.env.PROPOSED_KEY_SUFFIX}` : "");

const nowIso = new Date().toISOString();
const ensured = await ensureMppStripeIntent({
  durableId,
  tenantId: process.env.TENANT_ID || "t1",
  resource: process.env.RESOURCE || "res",
  amount: Number(process.env.AMOUNT || "100"),
  currency: "usd",
  idempotencyKey: proposedKey,
  createdAt: nowIso,
  updatedAt: nowIso,
});

if (process.send) {
  process.send({
    label,
    durableId,
    idempotencyKey: ensured.idempotencyKey,
  });
}
process.exit(0);
