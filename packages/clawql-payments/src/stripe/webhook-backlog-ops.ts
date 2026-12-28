/**
 * Operator remediation for stuck Stripe webhook events in `failedEventIds` (T31 Review Fix 3).
 *
 * Every retry and dismissal removes the resolved event from `failedEventIds`,
 * updates `clawql_billing_webhook_backlog`, and writes a durable WORM audit entry
 * recording operator identity, event ID, action, and reason.
 */
import { Effect } from "effect";
import type Stripe from "stripe";

import {
  appendPaymentWormEntry,
  buildStripeWebhookDismissedEntry,
  buildStripeWebhookRetriedEntry,
} from "../audit/index.js";
import { createStripeClient } from "./client.js";
import { processStripeWebhookEvent } from "./webhook.js";
import {
  getStripeWebhookBacklogCount,
  listFailedStripeWebhookEvents,
  removeFailedStripeWebhookEvent,
} from "./webhook-event-store.js";

export type DismissFailedStripeWebhookInput = {
  readonly eventId: string;
  readonly operator: string;
  readonly reason: string;
  readonly tenantId?: string;
  readonly env?: NodeJS.ProcessEnv;
};

export type DismissFailedStripeWebhookResult = {
  readonly dismissed: boolean;
  readonly eventId: string;
  readonly remainingBacklog: number;
  readonly auditWritten: boolean;
};

function toError(cause: unknown): Error {
  if (cause instanceof Error) {
    if (cause.message) return cause;
    const reason = (cause as { readonly reason?: unknown }).reason;
    if (typeof reason === "string" && reason.trim()) {
      return new Error(reason, { cause });
    }
    return cause;
  }
  return new Error(String(cause));
}

export function dismissFailedStripeWebhookEventEffect(
  input: DismissFailedStripeWebhookInput
): Effect.Effect<DismissFailedStripeWebhookResult, Error> {
  return Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const eventId = input.eventId.trim();
      const operator = input.operator.trim();
      const reason = input.reason.trim();
      if (!eventId) throw new Error("eventId is required to dismiss a failed Stripe webhook");
      if (!operator) throw new Error("operator is required to dismiss a failed Stripe webhook");
      if (!reason) throw new Error("reason is required to dismiss a failed Stripe webhook");

      const failed = await listFailedStripeWebhookEvents(env);
      if (!failed.includes(eventId)) {
        return {
          dismissed: false,
          eventId,
          remainingBacklog: failed.length,
          auditWritten: false,
        };
      }

      // Fail closed: seal the WORM audit record BEFORE mutating failedEventIds so
      // an audit write failure never drops a failed event without a record.
      await appendPaymentWormEntry(
        buildStripeWebhookDismissedEntry({
          tenantId: input.tenantId?.trim() || "platform",
          eventId,
          operator,
          reason,
          correlationId: eventId,
        }),
        env
      );

      const { removed, remainingBacklog } = await removeFailedStripeWebhookEvent(eventId, env);

      return {
        dismissed: removed,
        eventId,
        remainingBacklog,
        auditWritten: true,
      };
    },
    catch: toError,
  });
}

export type RetryFailedStripeWebhookInput = {
  readonly eventId: string;
  readonly operator: string;
  /** Optional pre-loaded Stripe event payload (e.g. from `--payload`). When omitted, fetches live via Stripe API. */
  readonly event?: Stripe.Event;
  readonly tenantId?: string;
  readonly env?: NodeJS.ProcessEnv;
};

export type RetryFailedStripeWebhookResult = {
  readonly retried: boolean;
  readonly handled: boolean;
  readonly eventId: string;
  readonly eventType: string;
  readonly remainingBacklog: number;
  readonly auditWritten: boolean;
};

export function retryFailedStripeWebhookEventEffect(
  input: RetryFailedStripeWebhookInput
): Effect.Effect<RetryFailedStripeWebhookResult, Error> {
  return Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const eventId = input.eventId.trim();
      const operator = input.operator.trim();
      if (!eventId) throw new Error("eventId is required to retry a failed Stripe webhook");
      if (!operator) throw new Error("operator is required to retry a failed Stripe webhook");

      let stripeEvent: Stripe.Event;
      if (input.event) {
        if (input.event.id !== eventId) {
          throw new Error(
            `Payload event id (${input.event.id}) does not match requested eventId (${eventId})`
          );
        }
        stripeEvent = input.event;
      } else {
        const client = createStripeClient(env);
        stripeEvent = await client.events.retrieve(eventId);
      }

      const processed = await processStripeWebhookEvent(stripeEvent, {
        tenantId: input.tenantId,
        correlationId: eventId,
        env,
      });

      const remainingBacklog = await getStripeWebhookBacklogCount(env);
      await appendPaymentWormEntry(
        buildStripeWebhookRetriedEntry({
          tenantId: input.tenantId?.trim() || "platform",
          eventId,
          eventType: stripeEvent.type,
          operator,
          correlationId: eventId,
        }),
        env
      );

      return {
        retried: true,
        handled: processed.handled,
        eventId,
        eventType: stripeEvent.type,
        remainingBacklog,
        auditWritten: true,
      };
    },
    catch: toError,
  });
}

export { listFailedStripeWebhookEvents };
