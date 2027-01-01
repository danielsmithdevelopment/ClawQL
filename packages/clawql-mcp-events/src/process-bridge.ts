import { randomUUID } from "node:crypto";
import { finishBeforeProcessStop, getMcpRequestContext } from "clawql-core";
import type { DeliverableEvent, DeliveryOutcome } from "./types.js";
import { Effect } from "effect";

export type McpEventsProcessEmitter = (
  event: DeliverableEvent
) => Promise<readonly DeliveryOutcome[]> | readonly DeliveryOutcome[];

let processEmitter: McpEventsProcessEmitter | null = null;

/** Host registers the live service emit at MCP boot. */
export function setMcpEventsProcessEmitter(emitter: McpEventsProcessEmitter | null): void {
  processEmitter = emitter;
}

export function getMcpEventsProcessEmitter(): McpEventsProcessEmitter | null {
  return processEmitter;
}

function stamp(
  partial: Omit<DeliverableEvent, "eventId" | "timestamp"> &
    Partial<Pick<DeliverableEvent, "eventId" | "timestamp">>
): DeliverableEvent {
  // Every producer runs inside the request or schedule context of the org that caused the event.
  const context = getMcpRequestContext();
  const tenantId =
    partial.tenantId?.trim() || context?.tenantId?.trim() || context?.orgId?.trim() || undefined;
  return {
    eventId: partial.eventId ?? `evt_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    name: partial.name,
    timestamp: partial.timestamp ?? new Date().toISOString(),
    data: partial.data,
    cursor: partial.cursor ?? null,
    ...(tenantId ? { tenantId } : {}),
  };
}

/**
 * Fire-and-forget emit for production producers. No-op when host has not configured
 * the process emitter (e.g. unit tests without MCP HTTP boot).
 */
export function emitMcpEventBestEffort(
  partial: Omit<DeliverableEvent, "eventId" | "timestamp"> &
    Partial<Pick<DeliverableEvent, "eventId" | "timestamp">>
): void {
  const emitter = processEmitter;
  if (!emitter) return;
  const event = stamp(partial);
  void finishBeforeProcessStop(
    Promise.resolve()
      .then(() => emitter(event))
      .catch(() => undefined)
  );
}

/** Awaitable emit for tests / producers that need delivery outcomes. */
async function emitMcpEventImpl(
  partial: Omit<DeliverableEvent, "eventId" | "timestamp"> &
    Partial<Pick<DeliverableEvent, "eventId" | "timestamp">>
): Promise<readonly DeliveryOutcome[]> {
  const emitter = processEmitter;
  if (!emitter) return [];
  return emitter(stamp(partial));
}

export function emitMcpEventEffect(
  partial: Omit<DeliverableEvent, "eventId" | "timestamp"> &
    Partial<Pick<DeliverableEvent, "eventId" | "timestamp">>
): Effect.Effect<readonly DeliveryOutcome[], Error> {
  return Effect.tryPromise({
    try: () => emitMcpEventImpl(partial),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link emitMcpEventEffect} for Effect callers. */
export async function emitMcpEvent(
  partial: Omit<DeliverableEvent, "eventId" | "timestamp"> &
    Partial<Pick<DeliverableEvent, "eventId" | "timestamp">>
): Promise<readonly DeliveryOutcome[]> {
  return Effect.runPromise(emitMcpEventEffect(partial));
}
