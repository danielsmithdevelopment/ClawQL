/**
 * P4 worker: race ensureAchTopupIntent (+ optional fake charge) on a shared CLAWQL_HOME.
 *
 * Env:
 *   CLAWQL_HOME (required)
 *   DURABLE_ID, TENANT_ID, AMOUNT_CENTS, CUSTOMER_ID
 *   PROPOSED_KEY_SUFFIX — appended so losers would propose a different key without CAS
 *   MODE=ensure|charge  (default ensure)
 *   LOOKUP_STATUS=found|not_found|search_unavailable  (charge + expired keys)
 *   FORCE_EXPIRED=1 — treat key as past TTL
 *   CONSUME_START_AT_MS — barrier after import
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const home = process.env.CLAWQL_HOME;
const durableId = process.env.DURABLE_ID || "top_shared";
const mode = process.env.MODE || "ensure";
const startAtMs = Number(process.env.CONSUME_START_AT_MS || "0");
const label = process.env.WORKER_LABEL || `pid:${process.pid}`;

if (!home) {
  console.error("multiprocess-ach-intent-worker: CLAWQL_HOME required");
  process.exit(2);
}

process.env.CLAWQL_HOME = home;

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "dist", "index.js");
const distStripe = join(here, "..", "dist", "stripe", "index.js");

const {
  ensureAchTopupIntent,
  attachAchTopupPaymentIntentId,
  loadAchTopupIntent,
  withPaymentsJsonFileLock,
} = await import(pathToFileURL(distIndex).href);
const {
  stripeIdempotencyKeyForAchTopup,
  stripeIdempotencyKeyLikelyExpired,
  decidePostTtlPaymentIntentAction,
  STRIPE_IDEMPOTENCY_TTL_MS,
} = await import(pathToFileURL(distStripe).href);

if (Number.isFinite(startAtMs) && startAtMs > Date.now()) {
  await new Promise((r) => setTimeout(r, startAtMs - Date.now()));
}

const proposedKey =
  stripeIdempotencyKeyForAchTopup(durableId) +
  (process.env.PROPOSED_KEY_SUFFIX ? `:${process.env.PROPOSED_KEY_SUFFIX}` : "");

const nowIso = new Date().toISOString();
const createdAt =
  process.env.FORCE_EXPIRED === "1"
    ? new Date(Date.now() - STRIPE_IDEMPOTENCY_TTL_MS - 60_000).toISOString()
    : nowIso;

const ensured = await ensureAchTopupIntent({
  durableId,
  tenantId: process.env.TENANT_ID || "t1",
  amountCents: Number(process.env.AMOUNT_CENTS || "2500"),
  customerId: process.env.CUSTOMER_ID || "cus_1",
  idempotencyKey: proposedKey,
  createdAt,
  updatedAt: nowIso,
});

let created = 0;
let reused = 0;
let failClosed = 0;
let piId = ensured.paymentIntentId ?? null;

async function recordCreate(key, piIdCandidate) {
  const createsPath = join(home, "Payments", "p4-fake-creates.json");
  await mkdir(dirname(createsPath), { recursive: true });
  return withPaymentsJsonFileLock(createsPath, async () => {
    let store = {};
    try {
      store = JSON.parse(await readFile(createsPath, "utf8"));
    } catch {
      store = {};
    }
    if (store[key]) return { created: false, piId: store[key] };
    store[key] = piIdCandidate;
    await writeFile(createsPath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
    return { created: true, piId: piIdCandidate };
  });
}

if (mode === "charge") {
  const fresh = await loadAchTopupIntent(durableId);
  if (fresh?.paymentIntentId) {
    reused = 1;
    piId = fresh.paymentIntentId;
  } else if (stripeIdempotencyKeyLikelyExpired(fresh?.createdAt ?? ensured.createdAt)) {
    const lookupStatus = process.env.LOOKUP_STATUS || "search_unavailable";
    const lookup =
      lookupStatus === "found"
        ? { status: "found", intent: { id: `pi_recovered_${durableId}` } }
        : lookupStatus === "not_found"
          ? { status: "not_found" }
          : { status: "search_unavailable", cause: new Error("search down") };
    const decision = decidePostTtlPaymentIntentAction(lookup);
    if (decision.action === "fail_closed") {
      failClosed = 1;
    } else if (decision.action === "reuse") {
      const attached = await attachAchTopupPaymentIntentId(durableId, decision.intent.id);
      piId = attached.paymentIntentId ?? decision.intent.id;
      reused = 1;
    } else {
      const r = await recordCreate(ensured.idempotencyKey, `pi_new_${ensured.idempotencyKey}`);
      created = r.created ? 1 : 0;
      reused = r.created ? 0 : 1;
      const attached = await attachAchTopupPaymentIntentId(durableId, r.piId);
      piId = attached.paymentIntentId ?? r.piId;
    }
  } else {
    const r = await recordCreate(ensured.idempotencyKey, `pi_${ensured.idempotencyKey}`);
    created = r.created ? 1 : 0;
    reused = r.created ? 0 : 1;
    const attached = await attachAchTopupPaymentIntentId(durableId, r.piId);
    piId = attached.paymentIntentId ?? r.piId;
  }
}

if (process.send) {
  process.send({
    label,
    durableId,
    idempotencyKey: ensured.idempotencyKey,
    paymentIntentId: piId,
    created,
    reused,
    failClosed,
  });
}
process.exit(0);
