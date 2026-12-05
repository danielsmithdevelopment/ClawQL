/**
 * P4 worker: race real AcpCheckoutService.completeSession on a shared session id.
 *
 * Env: CLAWQL_HOME, SESSION_ID, LOOKUP_STATUS, FORGET_IDEMPOTENCY_KEYS,
 *      CONSUME_START_AT_MS, WORKER_LABEL
 */
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { Effect } from "effect";

const home = process.env.CLAWQL_HOME;
const sessionId = process.env.SESSION_ID;
const startAtMs = Number(process.env.CONSUME_START_AT_MS || "0");
const label = process.env.WORKER_LABEL || `pid:${process.pid}`;

if (!home || !sessionId) {
  console.error("multiprocess-acp-complete-worker: CLAWQL_HOME and SESSION_ID required");
  process.exit(2);
}

process.env.CLAWQL_HOME = home;
process.env.CLAWQL_ACP_ENABLED = "1";
process.env.CLAWQL_ACP_DRY_RUN = "0";
process.env.CLAWQL_PAYMENTS_AUDIT_STORE = "memory";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_p4_fake";

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "dist", "index.js");
const distTesting = join(here, "..", "dist", "testing", "index.js");

const { AcpCheckoutService } = await import(pathToFileURL(distIndex).href);
const { fakeStripeClientLayer, acpCheckoutHarnessLayer, runWithLayer, listFakeStripeCreates } =
  await import(pathToFileURL(distTesting).href);

if (Number.isFinite(startAtMs) && startAtMs > Date.now()) {
  await new Promise((r) => setTimeout(r, startAtMs - Date.now()));
}

const stripe = fakeStripeClientLayer(process.env, {
  lookupMode: process.env.LOOKUP_STATUS || "search_unavailable",
  forgetIdempotencyKeys: process.env.FORGET_IDEMPOTENCY_KEYS === "1",
});
const layer = acpCheckoutHarnessLayer(process.env, stripe);

const createsBefore = await listFakeStripeCreates(process.env);
let session = null;
let error = null;
try {
  session = await runWithLayer(
    Effect.gen(function* () {
      const acp = yield* AcpCheckoutService;
      return yield* acp.completeSession({
        checkout_session_id: sessionId,
        payment_data: { token: "spt_p4_token", provider: "stripe" },
      });
    }),
    layer
  );
} catch (e) {
  error =
    e && typeof e === "object" && "reason" in e && typeof e.reason === "string"
      ? e.reason
      : e instanceof Error
        ? e.message
        : String(e);
}

const createsAfter = await listFakeStripeCreates(process.env);
const beforeKeys = new Set(Object.keys(createsBefore));
const created = Object.keys(createsAfter).filter((k) => !beforeKeys.has(k)).length;

if (process.send) {
  process.send({
    label,
    sessionId,
    stripeIdempotencyKey: session?.stripe_idempotency_key ?? null,
    paymentIntentId: session?.payment_intent_id ?? null,
    status: session?.status ?? null,
    created,
    error,
  });
}
process.exit(0);
