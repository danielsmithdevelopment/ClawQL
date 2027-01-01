/**
 * Host NATS JetStream EventStreamPublisher for managed / multi-replica MCP Events.
 * Payloads are already redacted by clawql-mcp-events before publish.
 */

import { Effect } from "effect";
import { buildNatsConnectOptions } from "clawql-automation/nats/client";
import { onProcessStop } from "clawql-core";
import {
  CLAWQL_EVENTS_NATS_ROOT,
  eventsJetStreamRequiredEffect,
  natsEventSubjectEffect,
  natsMsgIdEffect,
  type EventStreamPublisher,
} from "clawql-mcp-events";

export const CLAWQL_EVENTS_JETSTREAM_STREAM = "CLAWQL_EVENTS";

export type McpEventsJetStreamClient = {
  readonly publish: (
    subject: string,
    data: Uint8Array,
    options?: { readonly msgID?: string }
  ) => Promise<unknown>;
};

export type McpEventsJetStreamConnect = (url: string) => Promise<{
  readonly js: McpEventsJetStreamClient;
  readonly close: () => Promise<void>;
}>;

export function resolveMcpEventsNatsUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const natsUrl = env.NATS_URL?.trim();
  if (natsUrl) return natsUrl;
  const clawqlUrl = env.CLAWQL_NATS_URL?.trim();
  return clawqlUrl || undefined;
}

export function mcpEventsJetStreamStreamName(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAWQL_EVENTS_NATS_STREAM?.trim() || CLAWQL_EVENTS_JETSTREAM_STREAM;
}

const encodeJson = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

export function makeNatsJetStreamEventPublisher(
  js: McpEventsJetStreamClient
): EventStreamPublisher {
  return (input) =>
    Effect.gen(function* () {
      const subject = yield* natsEventSubjectEffect(input.event.name, input.tenant);
      const msgId = yield* natsMsgIdEffect(input.event.eventId);
      yield* Effect.tryPromise({
        try: () => js.publish(subject, encodeJson(input.cloudEvent), { msgID: msgId }),
        catch: (cause) =>
          cause instanceof Error ? cause : new Error("JetStream MCP Events publish failed"),
      });
    });
}

function logNatsStatus(connection: {
  status: () => AsyncIterable<{ type: string; data?: unknown }>;
}): void {
  void (async () => {
    for await (const status of connection.status()) {
      if (status.type === "disconnect" || status.type === "reconnecting") {
        console.warn(`MCP Events NATS ${status.type}`);
      } else if (status.type === "reconnect") {
        console.warn("MCP Events NATS reconnect");
      }
    }
  })().catch(() => undefined);
}

export const connectMcpEventsJetStreamEffect = (
  url: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<
  {
    readonly js: McpEventsJetStreamClient;
    readonly close: () => Promise<void>;
  },
  Error
> =>
  Effect.tryPromise({
    try: async () => {
      const nats = await import("nats");
      const nc = await nats.connect({
        ...buildNatsConnectOptions(url),
        timeout: 5_000,
        reconnect: true,
        maxReconnectAttempts: -1,
      });
      logNatsStatus(nc);
      try {
        const jsm = await nc.jetstreamManager();
        const streamName = mcpEventsJetStreamStreamName(env);
        try {
          await jsm.streams.info(streamName);
        } catch {
          await jsm.streams.add({
            name: streamName,
            subjects: [`${CLAWQL_EVENTS_NATS_ROOT}.>`],
            retention: nats.RetentionPolicy.Limits,
            max_age: 7 * 24 * 60 * 60 * 1_000_000_000,
          });
        }
        return {
          js: nc.jetstream(),
          close: async () => {
            await nc.drain().catch(() => undefined);
          },
        };
      } catch (err) {
        await nc.drain().catch(() => undefined);
        throw err;
      }
    },
    catch: (cause) =>
      cause instanceof Error
        ? cause
        : new Error("Failed to connect MCP Events JetStream publisher"),
  });

export const wireMcpEventsJetStreamPublisherEffect = (options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly connect?: McpEventsJetStreamConnect;
}): Effect.Effect<EventStreamPublisher | undefined, Error> =>
  Effect.gen(function* () {
    const env = options?.env ?? process.env;
    const required = yield* eventsJetStreamRequiredEffect(env);
    const url = resolveMcpEventsNatsUrl(env);
    if (!url) {
      if (required) {
        return yield* Effect.fail(
          new Error(
            "Managed / multi-replica MCP Events require NATS_URL (or CLAWQL_NATS_URL) for the JetStream EventStreamPublisher"
          )
        );
      }
      return undefined;
    }
    const connect =
      options?.connect ??
      ((servers) => Effect.runPromise(connectMcpEventsJetStreamEffect(servers, env)));
    const connected = yield* Effect.tryPromise({
      try: () => connect(url),
      catch: (cause) =>
        cause instanceof Error
          ? cause
          : new Error("Failed to connect MCP Events JetStream publisher"),
    }).pipe(
      Effect.catch((err) =>
        required
          ? Effect.fail(
              new Error(
                `Managed / multi-replica MCP Events JetStream publisher could not connect: ${err.message}`
              )
            )
          : Effect.succeed(undefined)
      )
    );
    if (!connected) return undefined;
    onProcessStop("close", "event stream connection", connected.close);
    return makeNatsJetStreamEventPublisher(connected.js);
  });
