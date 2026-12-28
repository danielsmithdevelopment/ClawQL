/**
 * Write-ahead store for MPP Stripe SPT PaymentIntent idempotency keys.
 * Load→merge→save runs under an exclusive file lock for shared-home races.
 * Saves are atomic (tmp+fsync+rename); corrupt files fail closed (never `{}`).
 */

import { join } from "node:path";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { resolvePaymentsDir } from "../config/paths.js";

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
  const parsed = await readJsonObjectFile(mppStripeIntentsPath(env), env);
  return (parsed as IntentStore | null) ?? {};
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
  let result = intent;
  await updateJsonObject(
    path,
    (current) => {
      const store: IntentStore = current ? { ...(current as IntentStore) } : {};
      const existing = store[intent.durableId];
      if (existing) {
        result = existing;
        return store as unknown as Record<string, unknown>;
      }
      store[intent.durableId] = intent;
      result = intent;
      return store as unknown as Record<string, unknown>;
    },
    env
  );
  return result;
}

export async function attachMppStripePaymentIntentId(
  durableId: string,
  paymentIntentId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<MppStripeIntent> {
  const path = mppStripeIntentsPath(env);
  const key = durableId.trim();
  let result!: MppStripeIntent;
  await updateJsonObject(
    path,
    (current) => {
      const store: IntentStore = current ? { ...(current as IntentStore) } : {};
      const existing = store[key];
      if (!existing) {
        throw new Error(`Unknown MPP Stripe intent: ${durableId}`);
      }
      if (existing.paymentIntentId) {
        result = existing;
        return store as unknown as Record<string, unknown>;
      }
      const next: MppStripeIntent = {
        ...existing,
        paymentIntentId: paymentIntentId.trim(),
        updatedAt: new Date().toISOString(),
      };
      store[key] = next;
      result = next;
      return store as unknown as Record<string, unknown>;
    },
    env
  );
  return result;
}
