/**
 * Write-ahead store for MPP Stripe SPT PaymentIntent idempotency keys.
 * Load→merge→save runs under an exclusive file lock for shared-home races.
 * Saves are atomic (tmp+fsync+rename); corrupt files fail closed (never `{}`).
 */

import { join } from "node:path";
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import { resolvePaymentsDir } from "../config/paths.js";
import { withPaymentsJsonFileLock } from "../stripe/payments-json-file-lock.js";

export type MppStripeIntent = {
  readonly durableId: string;
  readonly tenantId: string;
  readonly resource: string;
  readonly amount: number;
  readonly currency: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly paymentIntentId?: string;
};

type IntentStore = Record<string, MppStripeIntent>;

export function mppStripeIntentsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaymentsDir(env), "mpp-stripe-intents.json");
}

async function loadStoreUnlocked(env: NodeJS.ProcessEnv): Promise<IntentStore> {
  const parsed = await readJsonObjectFile(mppStripeIntentsPath(env));
  return (parsed as IntentStore | null) ?? {};
}

async function saveStoreUnlocked(env: NodeJS.ProcessEnv, store: IntentStore): Promise<void> {
  await writeJsonObjectFileAtomic(mppStripeIntentsPath(env), store);
}

export async function loadMppStripeIntent(
  durableId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<MppStripeIntent | null> {
  const store = await loadStoreUnlocked(env);
  return store[durableId.trim()] ?? null;
}

export async function ensureMppStripeIntent(
  intent: MppStripeIntent,
  env: NodeJS.ProcessEnv = process.env
): Promise<MppStripeIntent> {
  const path = mppStripeIntentsPath(env);
  return withPaymentsJsonFileLock(path, async () => {
    const store = await loadStoreUnlocked(env);
    const existing = store[intent.durableId];
    if (existing) return existing;
    store[intent.durableId] = intent;
    await saveStoreUnlocked(env, store);
    return intent;
  });
}

export async function attachMppStripePaymentIntentId(
  durableId: string,
  paymentIntentId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<MppStripeIntent> {
  const path = mppStripeIntentsPath(env);
  return withPaymentsJsonFileLock(path, async () => {
    const store = await loadStoreUnlocked(env);
    const existing = store[durableId.trim()];
    if (!existing) {
      throw new Error(`Unknown MPP Stripe intent: ${durableId}`);
    }
    if (existing.paymentIntentId) return existing;
    const next: MppStripeIntent = {
      ...existing,
      paymentIntentId: paymentIntentId.trim(),
      updatedAt: new Date().toISOString(),
    };
    store[durableId.trim()] = next;
    await saveStoreUnlocked(env, store);
    return next;
  });
}
