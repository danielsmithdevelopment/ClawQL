/**
 * A Postgres connection that breaks is an `error` event, on the pool while the connection is
 * idle and on the client while it is in use. Node ends the process when nobody listens.
 */

type PgClientEvents = { on(event: "error", listener: (error: Error) => void): unknown };

type PgPoolEvents = {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "connect", listener: (client: PgClientEvents) => void): unknown;
};

const MESSAGE_EVERY_MS = 10_000;

/**
 * Keep the process running when a connection of this pool breaks. The query that used it still
 * fails, and the pool opens a new connection for the next one.
 *
 * Only the error code is printed. The message can contain the address or the user.
 */
export function surviveLostPgConnections<P extends object>(pool: P, database: string): P {
  let printedAt = Number.NEGATIVE_INFINITY;
  const report = (error: Error): void => {
    if (Date.now() - printedAt < MESSAGE_EVERY_MS) return;
    printedAt = Date.now();
    const code = (error as { code?: unknown }).code;
    const detail = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
    console.error(`[clawql] lost a connection to the ${database} database${detail}`);
  };
  const events = pool as unknown as PgPoolEvents;
  events.on("error", report);
  events.on("connect", (client) => void client.on("error", report));
  return pool;
}
