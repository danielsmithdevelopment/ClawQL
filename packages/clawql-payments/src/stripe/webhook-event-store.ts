/**
 * Durable Stripe webhook event ids and last-applied subscription timestamps.
 * Repeated events are ignored. Older events do not overwrite newer subscription state.
 */
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import { join } from "node:path";
import { resolvePaymentsDir } from "../config/paths.js";
import { withPaymentsJsonFileLock } from "./payments-json-file-lock.js";

type WebhookEventFile = {
  version: 1;
  processedEventIds: string[];
  subscriptionUpdatedAt: Record<string, number>;
};

const MAX_EVENT_IDS = 5_000;

export function stripeWebhookEventStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaymentsDir(env), "stripe-webhook-events.json");
}

function emptyFile(): WebhookEventFile {
  return { version: 1, processedEventIds: [], subscriptionUpdatedAt: {} };
}

async function loadFile(env: NodeJS.ProcessEnv): Promise<WebhookEventFile> {
  const parsed = await readJsonObjectFile(stripeWebhookEventStorePath(env), env);
  if (!parsed || parsed.version !== 1) return emptyFile();
  const processedEventIds = Array.isArray(parsed.processedEventIds)
    ? parsed.processedEventIds.filter((id): id is string => typeof id === "string")
    : [];
  const subscriptionUpdatedAt =
    parsed.subscriptionUpdatedAt && typeof parsed.subscriptionUpdatedAt === "object"
      ? (parsed.subscriptionUpdatedAt as Record<string, number>)
      : {};
  return { version: 1, processedEventIds, subscriptionUpdatedAt };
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
  await withPaymentsJsonFileLock(path, async () => {
    const file = await loadFile(env);
    if (!file.processedEventIds.includes(eventId)) {
      file.processedEventIds.push(eventId);
      if (file.processedEventIds.length > MAX_EVENT_IDS) {
        file.processedEventIds = file.processedEventIds.slice(-MAX_EVENT_IDS);
      }
    }
    await writeJsonObjectFileAtomic(path, file, env);
  });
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
  await withPaymentsJsonFileLock(path, async () => {
    const file = await loadFile(env);
    const last = file.subscriptionUpdatedAt[subscriptionId] ?? 0;
    if (eventCreatedUnix >= last) {
      file.subscriptionUpdatedAt[subscriptionId] = eventCreatedUnix;
    }
    await writeJsonObjectFileAtomic(path, file, env);
  });
}
