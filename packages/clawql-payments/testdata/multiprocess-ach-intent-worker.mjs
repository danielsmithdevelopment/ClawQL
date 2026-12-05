/**
 * P4 worker: race real AchTopupService.createTopup against a shared CLAWQL_HOME
 * with a multiprocess-safe fake Stripe client (records creates by Idempotency-Key).
 *
 * Env:
 *   CLAWQL_HOME (required)
 *   DURABLE_ID / correlationId
 *   MODE=ensure|charge  (ensure seeds write-ahead only; charge calls createTopup)
 *   LOOKUP_STATUS=found|not_found|search_unavailable
 *   FORCE_EXPIRED=1 — pre-seed write-ahead with createdAt past Stripe TTL
 *   FORGET_IDEMPOTENCY_KEYS=1 — post-TTL Stripe forgets keys (new create = new charge)
 *   CONSUME_START_AT_MS, WORKER_LABEL, AMOUNT_USD, CUSTOMER_ID, TENANT_ID
 */
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { Effect } from "effect";

const home = process.env.CLAWQL_HOME;
const durableId = process.env.DURABLE_ID || "top_shared";
const mode = process.env.MODE || "charge";
const startAtMs = Number(process.env.CONSUME_START_AT_MS || "0");
const label = process.env.WORKER_LABEL || `pid:${process.pid}`;

if (!home) {
  console.error("multiprocess-ach-intent-worker: CLAWQL_HOME required");
  process.exit(2);
}

process.env.CLAWQL_HOME = home;
process.env.CLAWQL_CREDITS_ENABLED = "1";
process.env.CLAWQL_ACH_TOPUP_ENABLED = "1";
process.env.CLAWQL_ACH_TOPUP_DRY_RUN = "0";
process.env.CLAWQL_PAYMENTS_AUDIT_STORE = "memory";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_p4_fake";

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "dist", "index.js");
const distTesting = join(here, "..", "dist", "testing", "index.js");

const {
  AchTopupService,
  ensureAchTopupIntent,
  loadAchTopupIntent,
  stripeIdempotencyKeyForAchTopup,
  STRIPE_IDEMPOTENCY_TTL_MS,
} = await import(pathToFileURL(distIndex).href);
const { fakeStripeClientLayer, achTopupHarnessLayer, runWithLayer, listFakeStripeCreates } =
  await import(pathToFileURL(distTesting).href);

if (Number.isFinite(startAtMs) && startAtMs > Date.now()) {
  await new Promise((r) => setTimeout(r, startAtMs - Date.now()));
}

const lookupStatus = process.env.LOOKUP_STATUS || "search_unavailable";
const forgetKeys = process.env.FORGET_IDEMPOTENCY_KEYS === "1";
const stripe = fakeStripeClientLayer(process.env, {
  lookupMode: lookupStatus,
  forgetIdempotencyKeys: forgetKeys,
});
const layer = achTopupHarnessLayer(process.env, stripe);

const nowIso = new Date().toISOString();
const createdAt =
  process.env.FORCE_EXPIRED === "1"
    ? new Date(Date.now() - STRIPE_IDEMPOTENCY_TTL_MS - 60_000).toISOString()
    : nowIso;

if (process.env.FORCE_EXPIRED === "1" || mode === "ensure") {
  const proposedKey =
    stripeIdempotencyKeyForAchTopup(durableId) +
    (process.env.PROPOSED_KEY_SUFFIX ? `:${process.env.PROPOSED_KEY_SUFFIX}` : "");
  await ensureAchTopupIntent({
    durableId,
    tenantId: process.env.TENANT_ID || "t1",
    amountCents: Math.round(Number(process.env.AMOUNT_USD || "25") * 100),
    customerId: process.env.CUSTOMER_ID || "cus_1",
    idempotencyKey: proposedKey,
    createdAt,
    updatedAt: nowIso,
  });
}

let paymentIntentId = null;
let created = 0;
let failClosed = 0;
let error = null;
let idempotencyKey = null;

if (mode === "ensure") {
  const row = await loadAchTopupIntent(durableId);
  idempotencyKey = row?.idempotencyKey ?? null;
  paymentIntentId = row?.paymentIntentId ?? null;
} else {
  const createsBefore = await listFakeStripeCreates(process.env);
  try {
    const result = await runWithLayer(
      Effect.gen(function* () {
        const ach = yield* AchTopupService;
        return yield* ach.createTopup({
          customerId: process.env.CUSTOMER_ID || "cus_1",
          amountUsd: Number(process.env.AMOUNT_USD || "25"),
          tenantId: process.env.TENANT_ID || "t1",
          correlationId: durableId,
          paymentMethodId: "pm_us_bank_p4",
        });
      }),
      layer
    );
    paymentIntentId = result.paymentIntentId;
    const row = await loadAchTopupIntent(durableId);
    idempotencyKey = row?.idempotencyKey ?? null;
  } catch (e) {
    const reason =
      e && typeof e === "object" && "reason" in e && typeof e.reason === "string"
        ? e.reason
        : e instanceof Error
          ? e.message
          : String(e);
    error = reason || String(e);
    if (/refusing to create a second charge|search unavailable|idempotency TTL/i.test(error)) {
      failClosed = 1;
    }
    const row = await loadAchTopupIntent(durableId).catch(() => null);
    idempotencyKey = row?.idempotencyKey ?? null;
  }
  const createsAfter = await listFakeStripeCreates(process.env);
  const beforeKeys = new Set(Object.keys(createsBefore));
  created = Object.keys(createsAfter).filter((k) => !beforeKeys.has(k)).length;
}

if (process.send) {
  process.send({
    label,
    durableId,
    idempotencyKey,
    paymentIntentId,
    created,
    reused: paymentIntentId && created === 0 && failClosed === 0 ? 1 : 0,
    failClosed,
    error,
  });
}
process.exit(0);
