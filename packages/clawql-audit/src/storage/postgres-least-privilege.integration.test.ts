/**
 * Real Postgres least-privilege boot for worm_entries.
 * Skips unless CLAWQL_WORM_POSTGRES_URL is set (CI job provides it).
 *
 * Owner runs schema setup, then the app connects as a role with only
 * SELECT/INSERT on the tables and no CREATE on the schema.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { Effect } from "effect";
import { PostgresBackend } from "./postgres.js";

const ownerUrl = process.env.CLAWQL_WORM_POSTGRES_URL?.trim();

type PgPool = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  end: () => Promise<void>;
};

function loadPool(connectionString: string): PgPool {
  const req = createRequire(import.meta.url);
  const pg = req("pg") as { Pool: new (c: { connectionString: string; max?: number }) => PgPool };
  return new pg.Pool({ connectionString, max: 2 });
}

function withRole(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}

describe.skipIf(!ownerUrl)("PostgresBackend least-privilege app role (real Postgres)", () => {
  const appUser = "clawql_worm_app";
  const appPass = "clawql_worm_app_pw";
  let owner: PgPool;
  let appBackend: PostgresBackend | undefined;

  beforeAll(async () => {
    owner = loadPool(ownerUrl!);
    // Best-effort teardown from a previous failed run (role may still hold grants).
    await owner
      .query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1`, [appUser])
      .catch(() => undefined);
    await owner
      .query(`REVOKE ALL ON TABLE worm_entries, worm_outbox, worm_merkle_roots FROM ${appUser}`)
      .catch(() => undefined);
    await owner.query(`DROP ROLE IF EXISTS ${appUser}`);
    await owner.query(`CREATE ROLE ${appUser} LOGIN PASSWORD '${appPass}'`);
    // PG15+: PUBLIC no longer has CREATE on public; be explicit anyway.
    await owner.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    await owner.query(`REVOKE CREATE ON SCHEMA public FROM ${appUser}`);
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${appUser}`);

    const ownerBackend = new PostgresBackend({ connectionString: ownerUrl! });
    await Effect.runPromise(ownerBackend.ensureSchemaReady());
    expect(ownerBackend.getAppendOnlyTriggersStatus()).toBe("present");
    await Effect.runPromise(ownerBackend.close().pipe(Effect.catch(() => Effect.void)));

    await owner.query(
      `GRANT SELECT, INSERT ON worm_entries, worm_outbox, worm_merkle_roots TO ${appUser}`
    );
    // Sequence privileges not used (text PKs); no UPDATE/DELETE grants.
  }, 60_000);

  afterAll(async () => {
    if (appBackend) {
      await Effect.runPromise(appBackend.close().pipe(Effect.catch(() => Effect.void)));
    }
    try {
      await owner.query(
        `REVOKE ALL ON TABLE worm_entries, worm_outbox, worm_merkle_roots FROM ${appUser}`
      );
      await owner.query(`DROP ROLE IF EXISTS ${appUser}`);
    } catch {
      /* best-effort cleanup */
    }
    await owner.end();
  });

  it("boots as SELECT/INSERT-only role with triggers present and UPDATE and DELETE refused", async () => {
    delete process.env.CLAWQL_TIER;
    const appUrl = withRole(ownerUrl!, appUser, appPass);
    appBackend = new PostgresBackend({ connectionString: appUrl });

    await Effect.runPromise(appBackend.ensureSchemaReady());
    expect(appBackend.getAppendOnlyTriggersStatus()).toBe("present");

    // INSERT as app role (needs a row for UPDATE probe).
    const app = loadPool(appUrl);
    try {
      await app.query(
        `INSERT INTO worm_entries (id, chain_index, hash, prev_hash, written_at, entry_json)
         VALUES ('lp-1', 0, 'h0', 'genesis', NOW(), '{"type":"SESSION_START"}'::jsonb)
         ON CONFLICT (id) DO NOTHING`
      );
      // DML-only role has no UPDATE privilege — ACL denies before the trigger runs.
      await expect(
        app.query(`UPDATE worm_entries SET hash = 'tampered' WHERE id = 'lp-1'`)
      ).rejects.toThrow(/permission denied/i);
      await expect(app.query(`DELETE FROM worm_entries WHERE id = 'lp-1'`)).rejects.toThrow(
        /permission denied/i
      );
      await expect(app.query(`TRUNCATE worm_entries`)).rejects.toThrow(/permission denied/i);
    } finally {
      await app.end();
    }

    // Owner has UPDATE; trigger must still refuse mutations.
    await expect(
      owner.query(`UPDATE worm_entries SET hash = 'tampered' WHERE id = 'lp-1'`)
    ).rejects.toThrow(/append-only/i);
    await expect(owner.query(`DELETE FROM worm_entries WHERE id = 'lp-1'`)).rejects.toThrow(
      /append-only/i
    );
    const { rows } = await owner.query(`SELECT hash FROM worm_entries WHERE id = 'lp-1'`);
    expect(rows).toEqual([{ hash: "h0" }]);
  }, 60_000);
});

describe.skipIf(!ownerUrl)("PostgresBackend on an empty database (real Postgres)", () => {
  it("lets several servers start at the same moment", async () => {
    const admin = loadPool(ownerUrl!);
    for (let round = 0; round < 5; round += 1) {
      const schema = `worm_first_start_${round}`;
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.query(`CREATE SCHEMA ${schema}`);
      const url = new URL(ownerUrl!);
      url.searchParams.set("options", `-c search_path=${schema}`);
      const servers = Array.from(
        { length: 6 },
        () => new PostgresBackend({ connectionString: url.href })
      );
      try {
        await Promise.all(servers.map((s) => Effect.runPromise(s.ensureSchemaReady())));
        expect(servers.map((s) => s.getAppendOnlyTriggersStatus())).toEqual(
          servers.map(() => "present")
        );
        const outbox = () => Effect.runPromise(servers[0]!.outboxStats());
        expect(await outbox()).toEqual({ waiting: 0, oldestAt: null });
        await admin.query(
          `INSERT INTO ${schema}.worm_outbox (id, entry_json, enqueued_at)
           VALUES ('a', '{}', '2026-12-30T10:00:00Z'), ('b', '{}', '2026-12-30T09:00:00Z')`
        );
        expect(await outbox()).toEqual({ waiting: 2, oldestAt: "2026-12-30T09:00:00.000Z" });
      } finally {
        for (const server of servers) await Effect.runPromise(server.close());
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    }
    await admin.end();
  }, 60_000);
});
