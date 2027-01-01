/**
 * Bridge {@link AuthEvent} emissions to the hash-chained auth WORM store.
 */

import { Effect, Fiber } from "effect";

import type { AuthEvent, AuthEventSink } from "./auth-events.js";
import { noopAuthEventSink } from "./auth-events.js";
import { AuthWormService, authWormLayerFromEnv, resolveAuthAuditStoreMode } from "./auth-worm.js";

/**
 * How long a sign-in waits for its audit entry. Usually that is under a millisecond. When
 * another process holds the log, the person is let in after this and the entry keeps its
 * place in the queue. If it still cannot be saved, the error is printed.
 */
const SIGN_IN_AUDIT_WAIT = "2 seconds";
/** Requests with a bad token can lose many entries at once, so not every one gets its own line. */
const LOST_ENTRY_MESSAGE_EVERY_MS = 1_000;

let cachedSink: AuthEventSink | null = null;
let cachedSinkKey: string | null = null;

/**
 * Append-only sink backed by the configured auth audit store (SQLite default).
 * Returns {@link noopAuthEventSink} when `CLAWQL_AUTH_AUDIT_STORE=off`.
 *
 * For process-trail dual-write (`CLAWQL_WORM_ENABLED=1`), compose at the host with
 * `createAuthEventWormSink()` from `clawql-audit` via {@link composeAuthEventSinks}.
 *
 * Effect-primary: the returned sink yields an Effect (no Promise domain API).
 */
export function createAuthEventSinkFromEnv(env: NodeJS.ProcessEnv = process.env): AuthEventSink {
  const mode = resolveAuthAuditStoreMode(env);
  const key = `${mode}:${env.CLAWQL_AUTH_AUDIT_PATH ?? ""}:${env.CLAWQL_HOME ?? ""}`;
  if (cachedSink && cachedSinkKey === key) return cachedSink;

  if (mode === "off") {
    cachedSink = noopAuthEventSink;
    cachedSinkKey = key;
    return cachedSink;
  }

  const layer = authWormLayerFromEnv(env);
  let printedAt = Number.NEGATIVE_INFINITY;
  let notPrinted = 0;
  const save = (event: AuthEvent) =>
    Effect.gen(function* () {
      const worm = yield* AuthWormService;
      yield* worm.append(event);
    }).pipe(
      Effect.provide(layer),
      // Hosts let sign-in continue when this fails, so the lost entry must be visible here.
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (Date.now() - printedAt < LOST_ENTRY_MESSAGE_EVERY_MS) {
            notPrinted += 1;
            return;
          }
          const cause = error.cause instanceof Error ? error.cause.message : error.reason;
          const others = notPrinted > 0 ? ` (and ${notPrinted} before it)` : "";
          console.error(`[clawql-auth-audit] ${event.type} entry was not saved: ${cause}${others}`);
          printedAt = Date.now();
          notPrinted = 0;
        })
      )
    );
  const sink: AuthEventSink = (event) =>
    Effect.gen(function* () {
      // On its own fiber: a caller that stops waiting, or goes away, does not cancel the entry.
      const saving = yield* Effect.forkDetach(save(event));
      yield* Fiber.join(saving).pipe(Effect.timeoutOption(SIGN_IN_AUDIT_WAIT));
    });
  cachedSink = sink;
  cachedSinkKey = key;
  return sink;
}

/** Clear cached sink singleton (tests). */
export function resetAuthEventSinkCacheForTests(): void {
  cachedSink = null;
  cachedSinkKey = null;
}
