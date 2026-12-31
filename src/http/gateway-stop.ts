/**
 * Stops the HTTP gateway on SIGTERM or SIGINT: no new requests, running ones finish, what
 * waits in memory is saved, databases close, and the process exits 0.
 *
 * The time comes from `CLAWQL_SHUTDOWN_GRACE_SECONDS`. The chart sets it to the pod's
 * `terminationGracePeriodSeconds`, after which Kubernetes kills the process.
 */

import type { IncomingMessage, RequestListener, Server, ServerResponse } from "node:http";
import { runProcessStopPhaseEffect, takeOverProcessStop } from "clawql-core";
import { Effect } from "effect";

/** The Kubernetes default. */
const DEFAULT_GRACE_SECONDS = 30;
/** The process has exited this long before it would be killed. */
const EXIT_BEFORE_KILL_MS = 5_000;
/** Kept free for saving and closing when requests use all their time. */
const SAVE_AND_CLOSE_MS = 8_000;
const POLL_MS = 50;
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;
type StopSignal = keyof typeof EXIT_CODES;

export type GatewayStopLimits = {
  /** How long running requests may take to finish. */
  readonly requestsMs: number;
  /** The process exits after this, whatever still runs. */
  readonly totalMs: number;
};

export function gatewayStopLimits(env: NodeJS.ProcessEnv = process.env): GatewayStopLimits {
  const parsed = Number(env.CLAWQL_SHUTDOWN_GRACE_SECONDS?.trim() || DEFAULT_GRACE_SECONDS);
  const graceMs = (Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_GRACE_SECONDS) * 1_000;
  const totalMs = Math.max(graceMs - EXIT_BEFORE_KILL_MS, graceMs / 2);
  return { totalMs, requestsMs: Math.max(totalMs - SAVE_AND_CLOSE_MS, totalMs * 0.6) };
}

type RunningRequest = { readonly req: IncomingMessage; readonly res: ServerResponse };

/** A GET that streams events has no end of its own, unlike a call that streams its answer. */
function isOpenStream({ req, res }: RunningRequest): boolean {
  return (
    req.method === "GET" && String(res.getHeader("content-type")).startsWith("text/event-stream")
  );
}

function refuse(res: ServerResponse): void {
  res.writeHead(503, {
    "content-type": "application/json",
    "retry-after": "1",
    connection: "close",
  });
  const message = "Server is stopping. Try again.";
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

export type GatewayStop = {
  /** Counts running requests. While stopping, answers 503 to every new one, `/healthz` included. */
  readonly listener: (app: RequestListener) => RequestListener;
  /** What the signal has to stop. A signal before this only runs the registered stop tasks. */
  readonly attach: (servers: {
    readonly http: Server;
    readonly grpc?: { readonly shutdown: (options: { limitMs: number }) => Promise<void> };
  }) => void;
};

export function installGatewayStop(env: NodeJS.ProcessEnv = process.env): GatewayStop {
  const limits = gatewayStopLimits(env);
  const running = new Set<RunningRequest>();
  let servers: Parameters<GatewayStop["attach"]>[0] | undefined;
  let stopping = false;

  const finishRequestsEffect = Effect.gen(function* () {
    const until = performance.now() + limits.requestsMs;
    while (running.size > 0 && performance.now() < until) {
      for (const request of running) if (isOpenStream(request)) request.res.end();
      yield* Effect.sleep(POLL_MS);
    }
    if (running.size > 0) {
      console.error(
        `[clawql-mcp-http] ${running.size} request(s) did not finish in ${limits.requestsMs / 1_000} s and are cut off`
      );
    }
    // Until here the port stays open, so that probes and clients get an answer.
    servers?.http.close();
    servers?.http.closeAllConnections();
  });

  const stopEffect = Effect.gen(function* () {
    const startedAt = performance.now();
    const left = () => limits.totalMs - (performance.now() - startedAt);
    yield* runProcessStopPhaseEffect("begin", 1_000);
    yield* Effect.all(
      [
        finishRequestsEffect,
        Effect.promise(async () => servers?.grpc?.shutdown({ limitMs: limits.requestsMs })),
      ],
      { concurrency: "unbounded" }
    );
    const unsaved = yield* runProcessStopPhaseEffect("flush", left() * 0.6);
    const unclosed = yield* runProcessStopPhaseEffect("close", left() - 250);
    const code = unsaved.length + unclosed.length > 0 ? 1 : 0;
    console.error(
      `[clawql-mcp-http] stopped in ${Math.round(performance.now() - startedAt)} ms, exit ${code}`
    );
    process.exit(code);
  });

  const onSignal = (signal: StopSignal): void => {
    if (stopping) {
      console.error(`[clawql-mcp-http] second signal (${signal}), exiting at once`);
      process.exit(EXIT_CODES[signal]);
    }
    stopping = true;
    console.error(`[clawql-mcp-http] ${signal}: stopping, ${running.size} request(s) running`);
    setTimeout(() => {
      console.error(`[clawql-mcp-http] not stopped after ${limits.totalMs / 1_000} s, exiting`);
      process.exit(1);
    }, limits.totalMs);
    Effect.runPromise(stopEffect).catch((cause: unknown) => {
      console.error("[clawql-mcp-http] stop failed:", cause);
      process.exit(1);
    });
  };

  takeOverProcessStop();
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  return {
    listener: (app) => (req, res) => {
      if (stopping) {
        refuse(res);
        return;
      }
      const request = { req, res };
      running.add(request);
      res.once("close", () => running.delete(request));
      app(req, res);
    },
    attach: (started) => {
      servers = started;
    },
  };
}
