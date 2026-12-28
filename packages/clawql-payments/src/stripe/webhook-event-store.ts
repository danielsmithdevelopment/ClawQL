/**
 * Durable Stripe webhook event ids, failed delivery backlog, and last-applied subscription timestamps.
 * Repeated events are ignored. Older events do not overwrite newer subscription state.
 */
import { setBillingWebhookBacklogMetric } from "clawql-api";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";
import { join } from "node:path";
import { resolvePaymentsDir } from "../config/paths.js";

type WebhookEventFile = {
  version: 1;
  processedEventIds: string[];
  failedEventIds: string[];
  subscriptionUpdatedAt: Record<string, number>;
};

const MAX_EVENT_IDS = 5_000;

export function stripeWebhookEventStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaymentsDir(env), "stripe-webhook-events.json");
}

function emptyFile(): WebhookEventFile {
  return { version: 1, processedEventIds: [], failedEventIds: [], subscriptionUpdatedAt: {} };
}

function parseWebhookEventFile(parsed: Record<string, unknown> | null): WebhookEventFile {
  if (!parsed || parsed.version !== 1) return emptyFile();
  const processedEventIds = Array.isArray(parsed.processedEventIds)
    ? parsed.processedEventIds.filter((id): id is string => typeof id === "string")
    : [];
  const failedEventIds = Array.isArray(parsed.failedEventIds)
    ? parsed.failedEventIds.filter((id): id is string => typeof id === "string")
    : [];
  const subscriptionUpdatedAt =
    parsed.subscriptionUpdatedAt && typeof parsed.subscriptionUpdatedAt === "object"
      ? { ...(parsed.subscriptionUpdatedAt as Record<string, number>) }
      : {};
  return {
    version: 1,
    processedEventIds: [...processedEventIds],
    failedEventIds: [...failedEventIds],
    subscriptionUpdatedAt,
  };
}

async function loadFile(env: NodeJS.ProcessEnv): Promise<WebhookEventFile> {
  return parseWebhookEventFile(await readJsonObjectFile(stripeWebhookEventStorePath(env), env));
}

export async function hasProcessedStripeEvent(
  eventId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  const file = await loadFile(env);
  return file.processedEventIds.includes(eventId);
}

export async function markStripeEventProcessed(
  eventId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const path = stripeWebhookEventStorePath(env);
  let remainingBacklog = 0;
  await updateJsonObject(
    path,
    (current) => {
      const file = parseWebhookEventFile(current);
      if (!file.processedEventIds.includes(eventId)) {
        file.processedEventIds.push(eventId);
        if (file.processedEventIds.length > MAX_EVENT_IDS) {
          file.processedEventIds = file.processedEventIds.slice(-MAX_EVENT_IDS);
        }
      }
      if (file.failedEventIds.includes(eventId)) {
        file.failedEventIds = file.failedEventIds.filter((id) => id !== eventId);
      }
      remainingBacklog = file.failedEventIds.length;
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  setBillingWebhookBacklogMetric(remainingBacklog);
}

/** Record a failed Stripe webhook event in the durable backlog and update Prometheus gauge. */
export async function recordStripeWebhookFailure(
  eventId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const path = stripeWebhookEventStorePath(env);
  let backlog = 0;
  await updateJsonObject(
    path,
    (current) => {
      const file = parseWebhookEventFile(current);
      if (!file.failedEventIds.includes(eventId)) {
        file.failedEventIds.push(eventId);
        if (file.failedEventIds.length > MAX_EVENT_IDS) {
          file.failedEventIds = file.failedEventIds.slice(-MAX_EVENT_IDS);
        }
      }
      backlog = file.failedEventIds.length;
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  setBillingWebhookBacklogMetric(backlog);
  return backlog;
}

/** Return the current list of failed/unreplayed Stripe webhook event IDs. */
export async function listFailedStripeWebhookEvents(
  env: NodeJS.ProcessEnv = process.env
): Promise<readonly string[]> {
  const file = await loadFile(env);
  return [...file.failedEventIds];
}

/** Return the current count of failed/unreplayed Stripe webhook events. */
export async function getStripeWebhookBacklogCount(
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const file = await loadFile(env);
  return file.failedEventIds.length;
}

/**
 * Remove a stuck Stripe webhook event ID from `failedEventIds` and update the
 * Prometheus backlog gauge. Callers should use {@link dismissFailedStripeWebhookEventEffect}
 * so operator dismissals are durably audited in WORM.
 */
export async function removeFailedStripeWebhookEvent(
  eventId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ readonly removed: boolean; readonly remainingBacklog: number }> {
  const trimmed = eventId.trim();
  const path = stripeWebhookEventStorePath(env);
  let removed = false;
  let remainingBacklog = 0;
  await updateJsonObject(
    path,
    (current) => {
      const file = parseWebhookEventFile(current);
      removed = false;
      if (file.failedEventIds.includes(trimmed)) {
        file.failedEventIds = file.failedEventIds.filter((id) => id !== trimmed);
        removed = true;
      }
      remainingBacklog = file.failedEventIds.length;
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  setBillingWebhookBacklogMetric(remainingBacklog);
  return { removed, remainingBacklog };
}

/** Refresh `clawql_billing_webhook_backlog` from durable Stripe webhook event state. */
export function refreshBillingWebhookBacklogMetricEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<number> {
  return Effect.tryPromise({
    try: async () => {
      const count = await getStripeWebhookBacklogCount(env);
      setBillingWebhookBacklogMetric(count);
      return count;
    },
    catch: () => 0,
  }).pipe(Effect.orElseSucceed(() => 0));
}

/** True when this event is at least as new as the last applied subscription event. */
export async function shouldApplySubscriptionEvent(
  subscriptionId: string,
  eventCreatedUnix: number,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  const file = await loadFile(env);
  const last = file.subscriptionUpdatedAt[subscriptionId];
  if (typeof last === "number" && eventCreatedUnix < last) return false;
  return true;
}

export async function markSubscriptionEventApplied(
  subscriptionId: string,
  eventCreatedUnix: number,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const path = stripeWebhookEventStorePath(env);
  await updateJsonObject(
    path,
    (current) => {
      const file = parseWebhookEventFile(current);
      const last = file.subscriptionUpdatedAt[subscriptionId] ?? 0;
      if (eventCreatedUnix >= last) {
        file.subscriptionUpdatedAt[subscriptionId] = eventCreatedUnix;
      }
      return file as unknown as Record<string, unknown>;
    },
    env
  );
}
