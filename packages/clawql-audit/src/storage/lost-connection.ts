/**
 * Node ends the process when a broken connection has no `error` listener: the pool reports it for
 * an idle connection, the client for one in use. The query still fails. Only the error code is
 * printed, because the message can contain the address.
 * (`clawql-core` has the same functions. This package does not depend on it.)
 */

export type PgClientEvents = { on(event: "error", listener: (error: Error) => void): unknown };

export type PgPoolEvents = {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "connect", listener: (client: PgClientEvents) => void): unknown;
};

const MESSAGE_EVERY_MS = 10_000;

function reporter(database: string): (error: Error) => void {
  let printedAt = Number.NEGATIVE_INFINITY;
  return (error) => {
    if (Date.now() - printedAt < MESSAGE_EVERY_MS) return;
    printedAt = Date.now();
    const code = (error as { code?: unknown }).code;
    const detail = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
    process.stderr.write(`[clawql-audit] lost a connection to the ${database} database${detail}\n`);
  };
}

/** For a single connection. Call it before `connect`. */
export function surviveLostConnection<C extends PgClientEvents>(client: C, database: string): C {
  client.on("error", reporter(database));
  return client;
}

/** For every connection of the WORM pool. The pool opens a new one for the next query. */
export function surviveLostPoolConnections(pool: PgPoolEvents): void {
  const report = reporter("WORM");
  pool.on("error", report);
  pool.on("connect", (client) => void client.on("error", report));
}
