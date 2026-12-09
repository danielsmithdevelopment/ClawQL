import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { PostgresBackend } from "./postgres.js";

type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;

function stubBackend(query: QueryFn): {
  backend: PostgresBackend;
  ensure: () => Effect.Effect<void, { _tag: string; reason: string }>;
} {
  // Avoid constructing a real `pg` Pool; exercise ensureSchema against a stub.
  const backend = Object.create(PostgresBackend.prototype) as PostgresBackend;
  Object.assign(backend, {
    pool: { query },
    schemaReady: false,
    appendOnlyTriggers: "unknown",
  });
  const ensure = (
    backend as unknown as {
      ensureSchema: () => Effect.Effect<void, { _tag: string; reason: string }>;
    }
  ).ensureSchema.bind(backend);
  return { backend, ensure };
}

/** DML-only app role: cannot replace function or create triggers. */
function leastPrivilegeQuery(opts: { triggersPresent: boolean }): {
  query: QueryFn;
  statements: string[];
} {
  const statements: string[] = [];
  const query: QueryFn = async (text) => {
    statements.push(text);
    if (text.includes("CREATE TABLE") || text.includes("CREATE INDEX")) {
      return { rows: [] };
    }
    if (
      text.includes("CREATE OR REPLACE FUNCTION") ||
      text.includes("CREATE OR REPLACE TRIGGER") ||
      text.includes("CREATE TRIGGER") ||
      text.includes("DROP TRIGGER")
    ) {
      throw new Error("must be owner of function worm_entries_append_only");
    }
    if (text.includes("pg_trigger")) {
      return {
        rows: opts.triggersPresent
          ? [{ tgname: "worm_entries_abort_update" }, { tgname: "worm_entries_abort_delete" }]
          : [],
      };
    }
    return { rows: [] };
  };
  return { query, statements };
}

describe("PostgresBackend append-only triggers (soft)", () => {
  const savedTier = process.env.CLAWQL_TIER;

  afterEach(() => {
    if (savedTier === undefined) delete process.env.CLAWQL_TIER;
    else process.env.CLAWQL_TIER = savedTier;
    vi.restoreAllMocks();
  });

  it("warns and continues when triggers cannot be installed outside regulated", async () => {
    delete process.env.CLAWQL_TIER;
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { query } = leastPrivilegeQuery({ triggersPresent: false });

    const { backend, ensure } = stubBackend(query);
    await Effect.runPromise(ensure());
    expect(backend.getAppendOnlyTriggersStatus()).toBe("missing");
    expect(
      warn.mock.calls.some((c) => String(c[0]).includes("append-only triggers are missing"))
    ).toBe(true);
  });

  it("succeeds as a non-owner app role when the owner already installed triggers", async () => {
    delete process.env.CLAWQL_TIER;
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { query, statements } = leastPrivilegeQuery({ triggersPresent: true });

    const { backend, ensure } = stubBackend(query);
    await Effect.runPromise(ensure());
    expect(backend.getAppendOnlyTriggersStatus()).toBe("present");
    expect(statements.some((s) => s.includes("CREATE TABLE"))).toBe(true);
    expect(statements.some((s) => s.includes("CREATE OR REPLACE FUNCTION"))).toBe(true);
    expect(statements.some((s) => s.includes("pg_trigger"))).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("append-only triggers"))).toBe(false);
  });

  it("does not put CREATE OR REPLACE FUNCTION in the hard table DDL", async () => {
    delete process.env.CLAWQL_TIER;
    const { query, statements } = leastPrivilegeQuery({ triggersPresent: true });
    const { ensure } = stubBackend(query);
    await Effect.runPromise(ensure());
    const tableBatch = statements.find((s) =>
      s.includes("CREATE TABLE IF NOT EXISTS worm_entries")
    );
    expect(tableBatch).toBeDefined();
    expect(tableBatch).not.toContain("CREATE OR REPLACE FUNCTION");
  });

  it("fails closed when regulated and triggers are missing", async () => {
    process.env.CLAWQL_TIER = "regulated";
    const { query } = leastPrivilegeQuery({ triggersPresent: false });

    const { backend, ensure } = stubBackend(query);
    await expect(Effect.runPromise(ensure())).rejects.toMatchObject({
      _tag: "AuditError",
      reason: expect.stringMatching(/Postgres schema init failed/),
    });
    expect(backend.getAppendOnlyTriggersStatus()).toBe("missing");
  });

  it("records present when soft install succeeds", async () => {
    delete process.env.CLAWQL_TIER;
    const query: QueryFn = async () => ({ rows: [] });
    const { backend, ensure } = stubBackend(query);
    await Effect.runPromise(ensure());
    expect(backend.getAppendOnlyTriggersStatus()).toBe("present");
  });

  it("ensureSchemaReady is the public eager-boot entry point", async () => {
    delete process.env.CLAWQL_TIER;
    const { query } = leastPrivilegeQuery({ triggersPresent: true });
    const { backend } = stubBackend(query);
    await Effect.runPromise(backend.ensureSchemaReady());
    expect(backend.getAppendOnlyTriggersStatus()).toBe("present");
  });
});
