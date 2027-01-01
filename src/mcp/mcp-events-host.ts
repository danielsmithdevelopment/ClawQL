/**
 * Host boot wiring for MCP Events process emitter (used by package producers).
 */

import { onProcessStop } from "clawql-core";
import { Effect, type Layer } from "effect";
import {
  eventsJetStreamRequiredEffect,
  isMcpEventsEnabledSync,
  McpEventsService,
  McpEventsServiceLive,
  setMcpEventsDefaultEventStreamPublisher,
  setMcpEventsProcessEmitter,
  setStreamTopicReleasedHandler,
  type DeliverableEvent,
} from "clawql-mcp-events";
import {
  wireMcpEventsJetStreamPublisherEffect,
  type McpEventsJetStreamConnect,
} from "./mcp-events-jetstream.js";

let hostWired = false;

export type ConfigureMcpEventsHostOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly connect?: McpEventsJetStreamConnect;
};

export function hostMcpEventsServiceLayer(): Layer.Layer<McpEventsService> {
  return McpEventsServiceLive;
}

export function resetMcpEventsHostForTests(): void {
  hostWired = false;
  setMcpEventsDefaultEventStreamPublisher(undefined);
  setMcpEventsProcessEmitter(null);
  setStreamTopicReleasedHandler(null);
}

/**
 * Connect JetStream when NATS_URL is set, then register the process-global emit.
 * Managed / multi-replica mode fail-closes if the publisher cannot be wired.
 */
export function configureMcpEventsProcessEmitterEffect(
  options: ConfigureMcpEventsHostOptions = {}
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const env = options.env ?? process.env;
    if (!isMcpEventsEnabledSync(env)) {
      setMcpEventsProcessEmitter(null);
      setStreamTopicReleasedHandler(null);
      hostWired = true;
      return;
    }
    if (!hostWired) {
      const publisher = yield* wireMcpEventsJetStreamPublisherEffect({
        env,
        connect: options.connect,
      });
      const required = yield* eventsJetStreamRequiredEffect(env);
      if (required && !publisher) {
        return yield* Effect.fail(
          new Error(
            "Managed / multi-replica MCP Events require EventStreamPublisher wired to NATS JetStream " +
              "(set CLAWQL_EVENTS_REQUIRE_JETSTREAM=1 and provide eventStreamPublisher)."
          )
        );
      }
      setMcpEventsDefaultEventStreamPublisher(publisher);
      onProcessStop("flush", "events held back for a subscriber", () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const svc = yield* McpEventsService;
            yield* svc.flushCoalesced({ all: true });
          }).pipe(Effect.provide(hostMcpEventsServiceLayer()))
        )
      );
      hostWired = true;
    }
    setMcpEventsProcessEmitter(async (event: DeliverableEvent) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* McpEventsService;
          return yield* svc.emit(event);
        }).pipe(Effect.provide(hostMcpEventsServiceLayer()))
      )
    );
    setStreamTopicReleasedHandler(async (topic) => {
      try {
        const { clearScheduleProjectionForTopic } =
          await import("clawql-automation/schedule/schedule");
        await clearScheduleProjectionForTopic(topic);
      } catch {
        /* schedule optional */
      }
    });
  });
}

/** Promise façade for HTTP boot. */
export async function configureMcpEventsProcessEmitter(
  options: ConfigureMcpEventsHostOptions = {}
): Promise<void> {
  return Effect.runPromise(configureMcpEventsProcessEmitterEffect(options));
}
