/**
 * Multiprocess-safe fake Stripe PaymentIntent create/search for P4 property workers.
 * Creates are recorded under `$CLAWQL_HOME/Payments/p4-fake-stripe-creates.json`
 * keyed by Idempotency-Key (Stripe-within-TTL behavior).
 */

import { join } from "node:path";
import { createHash } from "node:crypto";
import { Layer } from "effect";
import { Effect } from "effect";
import type Stripe from "stripe";
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import { resolvePaymentsDir } from "../config/paths.js";
import { withPaymentsJsonFileLock } from "../stripe/payments-json-file-lock.js";
import { StripeClientService } from "../stripe/stripe-client-service.js";

export type FakeStripeLookupMode = "found" | "not_found" | "search_unavailable";

export function fakeStripeCreatesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaymentsDir(env), "p4-fake-stripe-creates.json");
}

async function loadCreates(env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const parsed = await readJsonObjectFile(fakeStripeCreatesPath(env));
  return (parsed as Record<string, string> | null) ?? {};
}

export async function countFakeStripeCreates(
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  return Object.keys(await loadCreates(env)).length;
}

export async function listFakeStripeCreates(
  env: NodeJS.ProcessEnv = process.env
): Promise<Record<string, string>> {
  return loadCreates(env);
}

function piIdForKey(key: string): string {
  const h = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `pi_fake_${h}`;
}

/**
 * Build a StripeClientService Layer whose paymentIntents.create is durable across
 * processes (shared JSON under CLAWQL_HOME) and whose search behavior is controlled
 * by `lookupMode` (post-TTL recovery).
 */
export function fakeStripeClientLayer(
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    readonly lookupMode?: FakeStripeLookupMode;
    /** When set, create ignores Stripe's key reuse (post-TTL forget). Default false. */
    readonly forgetIdempotencyKeys?: boolean;
  }
): Layer.Layer<StripeClientService> {
  const lookupMode = opts?.lookupMode ?? "search_unavailable";
  const forgetKeys = opts?.forgetIdempotencyKeys ?? false;
  const createsPath = fakeStripeCreatesPath(env);

  const create = async (
    _params: Stripe.PaymentIntentCreateParams,
    createOpts?: Stripe.RequestOptions
  ): Promise<Stripe.PaymentIntent> => {
    const key = String(createOpts?.idempotencyKey ?? "").trim();
    if (!key) throw new Error("fake Stripe create requires idempotencyKey");
    return withPaymentsJsonFileLock(createsPath, async () => {
      const store = await loadCreates(env);
      if (!forgetKeys && store[key]) {
        return {
          id: store[key],
          status: "processing",
          object: "payment_intent",
        } as Stripe.PaymentIntent;
      }
      const id = piIdForKey(`${key}:${Object.keys(store).length}`);
      store[key] = id;
      await writeJsonObjectFileAtomic(createsPath, store);
      return {
        id,
        status: "processing",
        object: "payment_intent",
      } as Stripe.PaymentIntent;
    });
  };

  const search = async (): Promise<Stripe.ApiSearchResultPromise<Stripe.PaymentIntent>> => {
    if (lookupMode === "search_unavailable") {
      throw new Error("fake Stripe PaymentIntent search unavailable");
    }
    if (lookupMode === "not_found") {
      return {
        data: [],
        has_more: false,
      } as unknown as Stripe.ApiSearchResultPromise<Stripe.PaymentIntent>;
    }
    // found — recover first create if any, else a stable recovered id
    const store = await loadCreates(env);
    const first = Object.values(store)[0] ?? "pi_recovered_meta";
    return {
      data: [{ id: first, object: "payment_intent", status: "processing" }],
      has_more: false,
    } as unknown as Stripe.ApiSearchResultPromise<Stripe.PaymentIntent>;
  };

  const client = {
    paymentIntents: { create, search },
  } as unknown as Stripe;

  return Layer.succeed(
    StripeClientService,
    StripeClientService.of({
      isConfigured: () => true,
      getClient: () => Effect.succeed(client),
      getClientOptional: () => client,
    })
  );
}
