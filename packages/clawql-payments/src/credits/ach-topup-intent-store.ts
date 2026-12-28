/**
 * Write-ahead store for ACH top-up Stripe idempotency keys.
 * Persist key before paymentIntents.create; attach PI id after.
 * Load→merge→save runs under an exclusive file lock for shared-home races.
 * Saves are atomic (tmp+fsync+rename); corrupt files fail closed (never `{}`).
 */

import { join } from "node:path";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { resolvePaymentsDir } from "../config/paths.js";

export type AchTopupIntent = {
  readonly durableId: string;
  readonly tenantId: string;
  readonly amountCents: number;
  readonly customerId: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly paymentIntentId?: string;
};

type IntentStore = Record<string, AchTopupIntent>;

export function achTopupIntentsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaymentsDir(env), "ach-topup-intents.json");
}

async function loadStoreUnlocked(env: NodeJS.ProcessEnv): Promise<IntentStore> {
  const parsed = await readJsonObjectFile(achTopupIntentsPath(env), env);
  return (parsed as IntentStore | null) ?? {};
}

export async function loadAchTopupIntent(
  durableId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<AchTopupIntent | null> {
  const store = await loadStoreUnlocked(env);
  return store[durableId.trim()] ?? null;
}

export async function ensureAchTopupIntent(
  intent: AchTopupIntent,
  env: NodeJS.ProcessEnv = process.env
): Promise<AchTopupIntent> {
  const path = achTopupIntentsPath(env);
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

export async function attachAchTopupPaymentIntentId(
  durableId: string,
  paymentIntentId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<AchTopupIntent> {
  const path = achTopupIntentsPath(env);
  const key = durableId.trim();
  let result!: AchTopupIntent;
  await updateJsonObject(
    path,
    (current) => {
      const store: IntentStore = current ? { ...(current as IntentStore) } : {};
      const existing = store[key];
      if (!existing) {
        throw new Error(`Unknown ACH top-up intent: ${durableId}`);
      }
      if (existing.paymentIntentId) {
        result = existing;
        return store as unknown as Record<string, unknown>;
      }
      const next: AchTopupIntent = {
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
