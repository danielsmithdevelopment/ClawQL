import { Cause, Context, Deferred, Effect, Layer } from "effect";
import { EventPayloadId, name } from "clawql-gdp";
import { defaultMcpEventsAccessCheck } from "./access-check.js";
import { BUILTIN_MCP_EVENT_CATALOG, findEventDefinition } from "./catalog.js";
import { screenAndRedactForPublishEffect } from "./proofs/payload-redacted.js";
import { assertSafeCallbackUrl, readCallbackUrlPolicy } from "./callback-url.js";
import {
  createVerificationCache,
  sendSignedEvent,
  verifyCallbackChallenge,
  type VerificationCache,
} from "./delivery.js";
import { CallbackEndpointError, InvalidEventError, UnauthorizedEventError } from "./errors.js";
import { defaultFeedbackLoopDetector, FeedbackLoopDetector } from "./feedback-loop.js";
import {
  assertCallbackAllowlisted,
  DeliveryRateLimiter,
  readEnterpriseEventsPolicy,
  type EnterpriseEventsPolicy,
} from "./enterprise.js";
import {
  createCoalesceState,
  dropPendingForSubscription,
  flushReadyPending,
  markDelivered,
  takeOrHoldDelivery,
} from "./coalesce.js";
import { notifyStreamTopicReleased } from "./lifecycle.js";
import { gatewayRedactPayload } from "clawql-api";
import { validateWhsecSecret } from "./secret.js";
import {
  createFileSubscriptionStore,
  createMemorySubscriptionStore,
  type SubscriptionStore,
} from "./store.js";
import { deriveSubscriptionId } from "./subscription-id.js";
import type {
  AccessCheck,
  DeliverableEvent,
  DeliveryOutcome,
  ListEventsParams,
  ListEventsResult,
  McpEventDefinition,
  PublicSubscription,
  StoredSubscription,
  SubscribeParams,
  SubscribeResult,
  UnsubscribeParams,
  WormAppend,
} from "./types.js";
import {
  createEventStreamBuffer,
  type EventStreamBuffer,
  type EventStreamRecord,
} from "./event-stream.js";
import {
  assertEventStreamPublisherForManagedEffect,
  natsEventSubjectEffect,
  natsMsgIdEffect,
  publishEventStreamEffect,
  type EventStreamPublisher,
} from "./nats-subjects.js";
import { eventTenantId, matchesEventFiltersEffect } from "./subscription-match.js";
import { makeWebhookFetch, type WebhookFetch } from "./webhook-fetch.js";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 60_000;
const SECRET_ROTATION_MS = 5 * 60_000;

/** Attempts a caller of `emit` waits for. Later attempts run in the background. */
const DEFAULT_FIRST_ATTEMPTS = 5;
const MAX_RETRY_DELAY_MS = 60_000;
/** Keep retrying a receiver that is down for this long. */
const DEFAULT_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Deliveries one process may hold for receivers that are down. */
const MAX_BACKGROUND_RETRIES = 1_000;

const positiveEnvNumber = (key: string, fallback: number): number => {
  const n = Number(process.env[key] ?? "");
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export type McpEventsConfig = {
  catalog?: readonly McpEventDefinition[];
  store?: SubscriptionStore;
  webhookFetch?: WebhookFetch;
  verificationCache?: VerificationCache;
  feedback?: FeedbackLoopDetector;
  accessCheck?: AccessCheck;
  wormAppend?: WormAppend;
  defaultTtlMs?: number;
  allowNonExpiring?: boolean;
  enterprise?: EnterpriseEventsPolicy;
  rateLimiter?: DeliveryRateLimiter;
  eventStream?: EventStreamBuffer;
  eventStreamPublisher?: EventStreamPublisher;
};

const toPublic = (s: StoredSubscription): PublicSubscription => ({
  id: s.id,
  principal: s.principal,
  name: s.name,
  arguments: s.arguments,
  url: s.url,
  refreshBefore: s.refreshBefore,
  cursor: s.cursor,
  verified: s.verified,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

/** W3: drop client-supplied tenant filters and bind the verified claims tenant instead. */
function bindTenantArgument(
  args: Record<string, unknown>,
  claimsTenant: string | undefined
): Record<string, unknown> {
  const { tenant_id: _tid, tenant: _t, ...safeArgs } = args;
  void _tid;
  void _t;
  return claimsTenant ? { ...safeArgs, tenant_id: claimsTenant } : safeArgs;
}

function topicFromSubscription(sub: StoredSubscription): string | null {
  const t = sub.arguments?.topic;
  return typeof t === "string" && t.trim() ? t.trim() : null;
}

function resolveTtlMs(
  requested: number | null | undefined,
  defaultTtlMs: number,
  allowNonExpiring: boolean
): number | null {
  if (requested === null) {
    return allowNonExpiring ? null : defaultTtlMs;
  }
  if (requested == null) return defaultTtlMs;
  return Math.max(MIN_TTL_MS, Math.min(requested, defaultTtlMs * 7));
}

export class McpEventsService extends Context.Service<
  McpEventsService,
  {
    readonly list: (params: ListEventsParams) => Effect.Effect<ListEventsResult, never>;
    readonly subscribe: (
      params: SubscribeParams
    ) => Effect.Effect<
      SubscribeResult,
      CallbackEndpointError | InvalidEventError | UnauthorizedEventError
    >;
    readonly unsubscribe: (params: UnsubscribeParams) => Effect.Effect<Record<string, never>>;
    readonly emit: (event: DeliverableEvent) => Effect.Effect<readonly DeliveryOutcome[]>;
    /**
     * Flush coalesced stream.changed deliveries that have waited out the min interval.
     * With `all`, also those that have not: the process stops and would lose them.
     */
    readonly flushCoalesced: (options?: {
      readonly all?: boolean;
    }) => Effect.Effect<readonly DeliveryOutcome[]>;
    readonly getSubscription: (id: string) => Effect.Effect<StoredSubscription | undefined>;
    readonly listSubscriptions: (principal: string) => Effect.Effect<readonly PublicSubscription[]>;
    readonly unsubscribeById: (id: string, principal: string) => Effect.Effect<{ ok: boolean }>;
    readonly replayStream: (
      lastSeq: number,
      name?: string
    ) => Effect.Effect<readonly EventStreamRecord[]>;
    readonly subscribeStream: (
      listener: (record: EventStreamRecord) => void
    ) => Effect.Effect<() => void>;
  }
>()("clawql/McpEventsService") {}

export function makeMcpEventsService(
  config: McpEventsConfig = {}
): Context.Service.Shape<typeof McpEventsService> {
  const catalog = config.catalog ?? BUILTIN_MCP_EVENT_CATALOG;
  const store = config.store ?? createMemorySubscriptionStore();
  const webhookFetch = config.webhookFetch ?? makeWebhookFetch();
  const verificationCache = config.verificationCache ?? createVerificationCache();
  const feedback = config.feedback ?? defaultFeedbackLoopDetector;
  // Audit 5.04: default deny — open access only via CLAWQL_MCP_EVENTS_OPEN_ACCESS=1.
  const accessCheck = config.accessCheck ?? defaultMcpEventsAccessCheck;
  const wormAppend = config.wormAppend;
  const defaultTtlMs = config.defaultTtlMs ?? DEFAULT_TTL_MS;
  const allowNonExpiring = config.allowNonExpiring ?? false;
  const enterprise = config.enterprise ?? Effect.runSync(readEnterpriseEventsPolicy());
  const rateLimiter =
    config.rateLimiter ?? new DeliveryRateLimiter(enterprise.maxDeliveriesPerMinutePerPrincipal);
  const coalesce = createCoalesceState(enterprise.coalesceIntervalMs);
  const eventStream = config.eventStream ?? createEventStreamBuffer();
  const eventStreamPublisher = config.eventStreamPublisher;
  Effect.runSync(assertEventStreamPublisherForManagedEffect(eventStreamPublisher));
  let backgroundRetries = 0;

  const audit = (type: string, payload: Record<string, unknown>) =>
    Effect.tryPromise({
      try: async () => {
        if (wormAppend) await wormAppend({ type, payload });
      },
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.void));

  const deliverOne = (
    sub: StoredSubscription,
    screened: DeliverableEvent
  ): Effect.Effect<DeliveryOutcome> =>
    Effect.gen(function* () {
      const looping = yield* feedback.wouldLoop(sub.id, screened.name);
      if (looping) {
        yield* audit("mcp_events.feedback_loop", {
          id: sub.id,
          name: screened.name,
          eventId: screened.eventId,
        });
        return {
          accepted: false,
          status: 0,
          attempts: 0,
          stopped: true,
          reason: "feedback_loop",
        } satisfies DeliveryOutcome;
      }

      const firstAttempts = positiveEnvNumber(
        "CLAWQL_EVENTS_DELIVERY_ATTEMPTS",
        DEFAULT_FIRST_ATTEMPTS
      );
      const retryUntil =
        Date.now() + positiveEnvNumber("CLAWQL_EVENTS_RETRY_WINDOW_MS", DEFAULT_RETRY_WINDOW_MS);
      const answer = yield* Deferred.make<DeliveryOutcome>();
      let inBackground = false;

      // One send for the whole life of the delivery, so every attempt carries the same event.
      const delivery = sendSignedEvent(sub, screened, webhookFetch, {
        maxAttempts: Number.POSITIVE_INFINITY,
        baseDelayMs: positiveEnvNumber("CLAWQL_EVENTS_DELIVERY_BASE_DELAY_MS", 200),
        maxDelayMs: MAX_RETRY_DELAY_MS,
        stopRetrying: ({ attempts, status }) =>
          Effect.gen(function* () {
            if (attempts < firstAttempts) return undefined;
            if (!inBackground) {
              const full = backgroundRetries >= MAX_BACKGROUND_RETRIES;
              const reason = full ? "retries_exhausted" : "retrying";
              const interim = { accepted: false, status, attempts, stopped: false, reason };
              yield* Deferred.succeed(answer, interim);
              yield* recordDelivery(sub, screened, interim);
              if (full) return reason;
              inBackground = true;
              backgroundRetries += 1;
            }
            if (Date.now() >= retryUntil) return "retries_exhausted";
            return (yield* store.get(sub.id)) ? undefined : "no_longer_subscribed";
          }),
      }).pipe(
        Effect.tap((outcome) =>
          Effect.gen(function* () {
            const answered = !(yield* Deferred.succeed(answer, outcome));
            if (answered && !inBackground) return;
            if (inBackground) backgroundRetries -= 1;
            yield* recordDelivery(sub, screened, outcome);
          })
        )
      );
      yield* Effect.forkDetach(delivery);
      return yield* Deferred.await(answer);
    });

  const recordDelivery = (
    sub: StoredSubscription,
    screened: DeliverableEvent,
    outcome: DeliveryOutcome
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* feedback.record({
        subscriptionId: sub.id,
        eventName: screened.name,
        at: Date.now(),
      });
      yield* audit("mcp_events.delivery", {
        id: sub.id,
        eventId: screened.eventId,
        name: screened.name,
        accepted: outcome.accepted,
        status: outcome.status,
        attempts: outcome.attempts,
        reason: outcome.reason,
        coalesced_count: screened.data.coalesced_count,
      });
      if (outcome.reason === "gone") {
        dropPendingForSubscription(coalesce, sub.id);
        yield* store.remove(sub.id);
        const topic = topicFromSubscription(sub);
        if (topic && sub.name === "stream.changed") {
          notifyStreamTopicReleased(topic, "gone");
        }
      }
    });

  const flushCoalescedInternal = (alsoHeld = false): Effect.Effect<readonly DeliveryOutcome[]> =>
    Effect.gen(function* () {
      const ready = flushReadyPending(coalesce, {
        ...(alsoHeld ? { now: Number.POSITIVE_INFINITY } : {}),
        canDeliver: () => true,
      });
      const outcomes: DeliveryOutcome[] = [];
      const all = yield* store.list();
      const byId = new Map(all.map((s) => [s.id, s]));
      for (const item of ready) {
        const sub = byId.get(item.subscriptionId);
        if (!sub) {
          dropPendingForSubscription(coalesce, item.subscriptionId);
          continue;
        }
        if (!rateLimiter.tryConsume(sub.principal)) {
          coalesce.pending.set(item.subscriptionId, {
            event: item.event,
            firstAt: Date.now() - enterprise.coalesceIntervalMs,
            lastAt: Date.now(),
            mergedCount:
              typeof item.event.data.coalesced_count === "number"
                ? item.event.data.coalesced_count
                : 1,
          });
          coalesce.lastDeliveredAt.delete(item.subscriptionId);
          outcomes.push({
            accepted: false,
            status: 429,
            attempts: 0,
            stopped: false,
            reason: "rate_limited_coalesced",
          });
          continue;
        }
        const outcome = yield* deliverOne(sub, item.event);
        if (outcome.accepted) markDelivered(coalesce, item.subscriptionId);
        outcomes.push(outcome);
      }
      return outcomes;
    });

  return McpEventsService.of({
    list: (_params) =>
      Effect.succeed({
        events: [...catalog],
      }),

    subscribe: (params) =>
      Effect.gen(function* () {
        const def = findEventDefinition(params.name, catalog);
        if (!def) {
          return yield* Effect.fail(
            new InvalidEventError({ message: `Unknown event: ${params.name}` })
          );
        }
        if (params.delivery.mode !== "webhook") {
          return yield* Effect.fail(
            new InvalidEventError({ message: "Only webhook delivery is supported" })
          );
        }
        const args = params.arguments ?? {};
        for (const req of def.inputSchema.required ?? []) {
          if (args[req] == null || args[req] === "") {
            return yield* Effect.fail(
              new InvalidEventError({ message: `Missing required argument: ${req}` })
            );
          }
        }

        const allowed = yield* Effect.tryPromise({
          try: async () =>
            Boolean(
              await accessCheck({
                principal: params.principal,
                eventName: params.name,
                arguments: args,
              })
            ),
          catch: (e) => (e instanceof Error ? e : new Error(String(e))),
        }).pipe(Effect.orElseSucceed(() => false));
        if (!allowed) {
          return yield* Effect.fail(
            new UnauthorizedEventError({
              message: "Not authorized for this event subscription",
            })
          );
        }

        const secretRaw = params.delivery.secret;
        if (!secretRaw) {
          return yield* Effect.fail(
            new CallbackEndpointError({
              message: "delivery.secret is required",
              reason: "invalid_secret",
            })
          );
        }
        const secret = yield* validateWhsecSecret(secretRaw);
        const policy = yield* readCallbackUrlPolicy();
        const safeUrl = yield* assertSafeCallbackUrl(params.delivery.url, policy);
        yield* assertCallbackAllowlisted(safeUrl, enterprise.callbackAllowlist);

        const claimsTenant = params.claimsTenant?.trim() || undefined;
        const safeArgs = bindTenantArgument(args, claimsTenant);

        const id = deriveSubscriptionId({
          principal: params.principal,
          url: params.delivery.url,
          name: params.name,
          arguments: safeArgs,
        });

        const existing = yield* store.findByIdentity(id);
        if (!existing) {
          const all = yield* store.list();
          const countForPrincipal = all.filter((s) => s.principal === params.principal).length;
          if (countForPrincipal >= enterprise.maxSubscriptionsPerPrincipal) {
            return yield* Effect.fail(
              new UnauthorizedEventError({
                message: `Subscription cap reached (${enterprise.maxSubscriptionsPerPrincipal} per principal)`,
              })
            );
          }
        }

        const ttl = resolveTtlMs(params.ttlMs, defaultTtlMs, allowNonExpiring);
        const now = new Date();
        const refreshBefore = ttl == null ? null : new Date(now.getTime() + ttl).toISOString();

        let previousSecret: string | undefined;
        let previousSecretExpiresAt: string | undefined;
        if (existing && existing.secret !== secret) {
          previousSecret = existing.secret;
          previousSecretExpiresAt = new Date(now.getTime() + SECRET_ROTATION_MS).toISOString();
        }

        const sub: StoredSubscription = {
          id,
          principal: params.principal,
          name: params.name,
          arguments: safeArgs,
          url: params.delivery.url,
          secret,
          previousSecret,
          previousSecretExpiresAt,
          refreshBefore,
          cursor: params.cursor ?? existing?.cursor ?? null,
          verified: false,
          createdAt: existing?.createdAt ?? now.toISOString(),
          updatedAt: now.toISOString(),
          claimsTenant,
        };

        yield* verifyCallbackChallenge(sub, webhookFetch, verificationCache);
        sub.verified = true;
        yield* store.upsert(sub);
        yield* audit("mcp_events.subscribe", {
          id,
          principal: params.principal,
          name: params.name,
          url: params.delivery.url,
          refreshBefore,
        });

        return {
          id,
          refreshBefore,
          cursor: sub.cursor,
          truncated: false,
        } satisfies SubscribeResult;
      }),

    unsubscribe: (params) =>
      Effect.gen(function* () {
        const id = deriveSubscriptionId({
          principal: params.principal,
          url: params.delivery.url,
          name: params.name,
          arguments: bindTenantArgument(params.arguments ?? {}, params.claimsTenant?.trim()),
        });
        const existing = yield* store.findByIdentity(id);
        if (existing && existing.principal === params.principal) {
          dropPendingForSubscription(coalesce, id);
          yield* store.remove(id);
          yield* audit("mcp_events.unsubscribe", {
            id,
            principal: params.principal,
            name: params.name,
          });
          if (existing.name === "stream.changed") {
            const topic = topicFromSubscription(existing);
            if (topic) notifyStreamTopicReleased(topic, "unsubscribe");
          }
        }
        return {};
      }),

    emit: (event) =>
      name(EventPayloadId(event.eventId), (namedEvent) =>
        Effect.gen(function* () {
          // Mint PayloadRedacted only inside screen+redact (never store the proof).
          const prepared = yield* screenAndRedactForPublishEffect(namedEvent, {
            eventId: event.eventId,
            data: event.data,
            redactPii: enterprise.redactPii,
            redactFn: async (d) => (await gatewayRedactPayload(d)) as Record<string, unknown>,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (!prepared) {
            yield* audit("mcp_events.stream_publish_proof_failed", {
              eventId: event.eventId,
              reason: "PayloadRedacted proof failed (screen/redact)",
            });
            return [] as DeliveryOutcome[];
          }
          const redactedData = prepared.data;
          const tenantId = eventTenantId(event) || undefined;
          const screened: DeliverableEvent = { ...event, data: redactedData, tenantId };
          const streamRecord = yield* eventStream.append(screened);
          if (eventStreamPublisher) {
            // Deleting an org purges its messages by this subject.
            const tenantRaw = tenantId ?? redactedData.topic;
            const tenant =
              typeof tenantRaw === "string" && tenantRaw.trim() ? tenantRaw.trim() : "default";
            const subject = yield* natsEventSubjectEffect(screened.name, tenant);
            const msgId = yield* natsMsgIdEffect(screened.eventId);
            const publisher = eventStreamPublisher;
            const published = yield* Effect.exit(
              publishEventStreamEffect(namedEvent, prepared.proof, publisher, {
                event: screened,
                cloudEvent: streamRecord.cloudEvent,
                tenant,
                seq: streamRecord.seq,
              })
            );
            if (published._tag === "Failure") {
              const squashed = Cause.squash(published.cause);
              const reason =
                squashed instanceof Error ? squashed.message : "JetStream publish failed";
              yield* audit("mcp_events.stream_publish_failed", {
                eventId: screened.eventId,
                subject,
                msgId,
                seq: streamRecord.seq,
                reason,
              });
            } else {
              yield* audit("mcp_events.stream_publish", {
                eventId: screened.eventId,
                subject,
                msgId,
                seq: streamRecord.seq,
              });
            }
          }
          const all = yield* store.list();
          const matches: StoredSubscription[] = [];
          for (const s of all) {
            if (!s.verified || s.name !== screened.name) continue;
            const mayReceive = yield* matchesEventFiltersEffect(
              s.arguments,
              redactedData,
              s.claimsTenant,
              tenantId
            );
            if (mayReceive) matches.push(s);
          }

          const outcomes: DeliveryOutcome[] = [];
          for (const sub of matches) {
            const stillAllowed = yield* Effect.tryPromise({
              try: async () =>
                Boolean(
                  await accessCheck({
                    principal: sub.principal,
                    eventName: sub.name,
                    arguments: sub.arguments,
                  })
                ),
              catch: (e) => (e instanceof Error ? e : new Error(String(e))),
            }).pipe(Effect.orElseSucceed(() => false));
            if (!stillAllowed) {
              dropPendingForSubscription(coalesce, sub.id);
              yield* store.remove(sub.id);
              yield* audit("mcp_events.access_revoked", { id: sub.id });
              if (sub.name === "stream.changed") {
                const topic = topicFromSubscription(sub);
                if (topic) notifyStreamTopicReleased(topic, "access_revoked");
              }
              outcomes.push({
                accepted: false,
                status: 0,
                attempts: 0,
                stopped: true,
                reason: "access_revoked",
              });
              continue;
            }

            const rateOk = rateLimiter.wouldAllow(sub.principal);
            const coalesceable =
              screened.name === "stream.changed" && (enterprise.coalesceIntervalMs > 0 || !rateOk);

            if (coalesceable) {
              const toSend = takeOrHoldDelivery(coalesce, sub.id, screened, {
                rateLimited: !rateOk,
              });
              if (!toSend) {
                yield* audit("mcp_events.coalesced", {
                  id: sub.id,
                  principal: sub.principal,
                  eventId: screened.eventId,
                  rate_limited: !rateOk,
                });
                outcomes.push({
                  accepted: false,
                  status: 0,
                  attempts: 0,
                  stopped: false,
                  reason: rateOk ? "coalesced" : "rate_limited_coalesced",
                });
                continue;
              }
              if (!rateLimiter.tryConsume(sub.principal)) {
                // Race: capacity vanished; hold for later flush
                takeOrHoldDelivery(coalesce, sub.id, toSend, { rateLimited: true });
                outcomes.push({
                  accepted: false,
                  status: 0,
                  attempts: 0,
                  stopped: false,
                  reason: "rate_limited_coalesced",
                });
                continue;
              }
              const outcome = yield* deliverOne(sub, toSend);
              if (outcome.accepted) markDelivered(coalesce, sub.id);
              outcomes.push(outcome);
              continue;
            }

            if (!rateLimiter.tryConsume(sub.principal)) {
              yield* audit("mcp_events.rate_limited", {
                id: sub.id,
                principal: sub.principal,
                eventId: screened.eventId,
              });
              outcomes.push({
                accepted: false,
                status: 429,
                attempts: 0,
                stopped: false,
                reason: "rate_limited",
              });
              continue;
            }

            outcomes.push(yield* deliverOne(sub, screened));
          }

          const flushed = yield* flushCoalescedInternal();
          outcomes.push(...flushed);
          return outcomes;
        })
      ),

    flushCoalesced: (options) => flushCoalescedInternal(options?.all),

    getSubscription: (id) => store.get(id),

    listSubscriptions: (principal) =>
      Effect.gen(function* () {
        const all = yield* store.list();
        return all.filter((s) => s.principal === principal).map(toPublic);
      }),

    unsubscribeById: (id, principal) =>
      Effect.gen(function* () {
        const existing = yield* store.get(id);
        if (!existing || existing.principal !== principal) {
          return { ok: false };
        }
        dropPendingForSubscription(coalesce, id);
        yield* store.remove(id);
        yield* audit("mcp_events.unsubscribe", {
          id,
          principal,
          name: existing.name,
        });
        if (existing.name === "stream.changed") {
          const topic = topicFromSubscription(existing);
          if (topic) notifyStreamTopicReleased(topic, "unsubscribe");
        }
        return { ok: true };
      }),

    replayStream: (lastSeq, name) => eventStream.replayFrom(lastSeq, name),
    subscribeStream: (listener) => eventStream.subscribe(listener),
  });
}

let defaultEventStreamPublisher: EventStreamPublisher | undefined;
let liveService: Context.Service.Shape<typeof McpEventsService> | undefined;

/**
 * Host boot sets the JetStream publisher before the process-wide Live layer is
 * first built. Managed / multi-replica construction still fail-closes when this
 * is unset.
 */
export function setMcpEventsDefaultEventStreamPublisher(
  publisher: EventStreamPublisher | undefined
): void {
  defaultEventStreamPublisher = publisher;
  liveService = undefined;
}

export function getMcpEventsDefaultEventStreamPublisher(): EventStreamPublisher | undefined {
  return defaultEventStreamPublisher;
}

function liveMcpEventsService(): Context.Service.Shape<typeof McpEventsService> {
  if (!liveService) {
    liveService = makeMcpEventsService({
      store: createFileSubscriptionStore(),
      eventStreamPublisher: defaultEventStreamPublisher,
    });
  }
  return liveService;
}

/** Lazy so importing clawql-mcp-events does not construct the service (or fail managed boot) at module load. */
export const McpEventsServiceLive = Layer.sync(McpEventsService, () => liveMcpEventsService());

/** Test helper — drop the cached Live instance so the next build sees current env / publisher. */
export function resetMcpEventsServiceLiveForTests(): void {
  liveService = undefined;
  defaultEventStreamPublisher = undefined;
}

export function McpEventsServiceLayer(config: McpEventsConfig = {}): Layer.Layer<McpEventsService> {
  return Layer.succeed(McpEventsService, makeMcpEventsService(config));
}

export function runMcpEventsEffect<A, E>(
  program: Effect.Effect<A, E, McpEventsService>,
  config?: McpEventsConfig
): Promise<A> {
  return Effect.runPromise(
    program.pipe(Effect.provide(config ? McpEventsServiceLayer(config) : McpEventsServiceLive))
  );
}
