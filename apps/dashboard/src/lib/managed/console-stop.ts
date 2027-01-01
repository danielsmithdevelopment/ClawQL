/**
 * Stops the console on SIGTERM or SIGINT: no new requests, running ones finish within a
 * limit, what waits in memory is saved, and the process exits.
 *
 * Next's own handler waits for open requests without a limit and saves nothing. It steps
 * aside when NEXT_MANUAL_SIG_HANDLE is set, which the image does. Without that setting, as
 * in `next dev` and the desktop app, nothing changes.
 */
import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { processStopLimits, runProcessStopPhaseEffect, takeOverProcessStop } from "clawql-core";
import { Effect } from "effect";

const POLL_MS = 50;
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;
type StopSignal = keyof typeof EXIT_CODES;

type RunningRequest = {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
};
type RequestStart = RunningRequest & { readonly server: Server };

/** Thread updates (`GET`, event stream) stay open until the browser leaves. It reconnects. */
function isOpenStream({ request, response }: RunningRequest): boolean {
  const type = String(response.getHeader("content-type"));
  return request.method === "GET" && type.startsWith("text/event-stream");
}

function refuse(request: IncomingMessage, response: ServerResponse): void {
  const page = request.headers.accept?.includes("text/html");
  response.writeHead(503, {
    "content-type": page ? "text/plain; charset=utf-8" : "application/json",
    "retry-after": "1",
    connection: "close",
  });
  response.end(
    page
      ? "The server is restarting. Reload this page in a moment."
      : JSON.stringify({ error: "Server is stopping. Try again." })
  );
}

const log = (line: string): void => console.error(`[console-stop] ${line}`);

export function installConsoleStop(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.NEXT_MANUAL_SIG_HANDLE) return;
  const limits = processStopLimits(env);
  const running = new Set<RunningRequest>();
  let server: Server | undefined;
  let stopping = false;

  // Next does not hand out its server. Node announces every request with the server it is for.
  subscribe("http.server.request.start", (message) => {
    const { request, response, server: from } = message as RequestStart;
    // Next writes the port it listens on to PORT. Other servers in this process do not count.
    if ((from.address() as AddressInfo | null)?.port !== Number(process.env.PORT)) return;
    server = from;
    const started = { request, response };
    running.add(started);
    response.once("close", () => running.delete(started));
  });

  const finishRequestsEffect = Effect.gen(function* () {
    const until = performance.now() + limits.requestsMs;
    // The port stays open meanwhile, so that probes and browsers get an answer.
    server?.removeAllListeners("request").on("request", refuse);
    while (running.size > 0 && performance.now() < until) {
      for (const each of running) if (isOpenStream(each)) each.response.end();
      yield* Effect.sleep(POLL_MS);
    }
    if (running.size > 0) {
      const seconds = limits.requestsMs / 1_000;
      log(`${running.size} request(s) did not finish in ${seconds} s and are cut off`);
    }
    server?.close();
    server?.closeAllConnections();
  });

  const stopEffect = Effect.gen(function* () {
    const startedAt = performance.now();
    const left = () => limits.totalMs - (performance.now() - startedAt);
    yield* runProcessStopPhaseEffect("begin", 1_000);
    yield* finishRequestsEffect;
    const unsaved = yield* runProcessStopPhaseEffect("flush", left() * 0.6);
    const unclosed = yield* runProcessStopPhaseEffect("close", left() - 250);
    const code = unsaved.length + unclosed.length > 0 ? 1 : 0;
    log(`stopped in ${Math.round(performance.now() - startedAt)} ms, exit ${code}`);
    process.exit(code);
  });

  const onSignal = (signal: StopSignal): void => {
    if (stopping) {
      log(`second signal (${signal}), exiting at once`);
      process.exit(EXIT_CODES[signal]);
    }
    stopping = true;
    log(`${signal}: stopping, ${running.size} request(s) running`);
    setTimeout(() => {
      log(`not stopped after ${limits.totalMs / 1_000} s, exiting`);
      process.exit(1);
    }, limits.totalMs);
    Effect.runPromise(stopEffect).catch((cause: unknown) => {
      console.error("[console-stop] stop failed:", cause);
      process.exit(1);
    });
  };

  takeOverProcessStop();
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
}
