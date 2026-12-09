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
    const query: QueryFn = async (text) => {
      if (text.includes("CREATE OR REPLACE TRIGGER") || text.includes("CREATE TRIGGER")) {
        throw new Error("permission denied to create trigger");
      }
      if (text.includes("pg_trigger")) return { rows: [] };
      return { rows: [] };
    };

    const { backend, ensure } = stubBackend(query);
    await Effect.runPromise(ensure());
    expect(backend.getAppendOnlyTriggersStatus()).toBe("missing");
    expect(
      warn.mock.calls.some((c) => String(c[0]).includes("append-only triggers are missing"))
    ).toBe(true);
  });

  it("fails closed when regulated and triggers are missing", async () => {
    process.env.CLAWQL_TIER = "regulated";
    const query: QueryFn = async (text) => {
      if (text.includes("CREATE OR REPLACE TRIGGER") || text.includes("CREATE TRIGGER")) {
        throw new Error("permission denied");
      }
      if (text.includes("pg_trigger")) return { rows: [] };
      return { rows: [] };
    };

    const { backend, ensure } = stubBackend(query);
    await expect(Effect.runPromise(ensure())).rejects.toMatchObject({
      _tag: "AuditError",
      reason: expect.stringMatching(/Postgres schema init failed/),
    });
    expect(backend.getAppendOnlyTriggersStatus()).toBe("missing");
  });

  it("records present when CREATE OR REPLACE TRIGGER succeeds", async () => {
    delete process.env.CLAWQL_TIER;
    const query: QueryFn = async () => ({ rows: [] });
    const { backend, ensure } = stubBackend(query);
    await Effect.runPromise(ensure());
    expect(backend.getAppendOnlyTriggersStatus()).toBe("present");
  });
});
