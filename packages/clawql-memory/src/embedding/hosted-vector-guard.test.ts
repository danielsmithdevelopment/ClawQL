import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  assertHostedMemoryVectorBackendAllowed,
  assertHostedMemoryVectorBackendAllowedEffect,
  effectiveVectorBackend,
} from "./embedding.js";
import { getPostgresVectorPool } from "../vector/pgvector.js";
import { syncMemoryArtifactsToPostgresEffect } from "../db/artifacts.js";
import { runPostgresHybridMemoryMigrationsEffect } from "../db/postgres-migrations.js";
import type { PoolClient } from "pg";

const VARS = [
  "CLAWQL_MANAGED_MULTI_TENANT",
  "CLAWQL_VECTOR_BACKEND",
  "CLAWQL_VECTOR_DATABASE_URL",
  "CLAWQL_MEMORY_PG_URL",
] as const;

describe("clawql-memory hosted multi-tenant Postgres vector/cuckoo/merkle guard", () => {
  const saved: Partial<Record<(typeof VARS)[number], string | undefined>> = {};

  afterEach(() => {
    for (const k of VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function stashAndSet(patch: Partial<Record<(typeof VARS)[number], string | undefined>>): void {
    for (const k of VARS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) process.env[k] = v;
    }
  }

  it("refuses CLAWQL_VECTOR_BACKEND=postgres in hosted multi-tenant mode", async () => {
    const env = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_VECTOR_BACKEND: "postgres",
    };

    expect(() => assertHostedMemoryVectorBackendAllowed(env)).toThrow(
      /CLAWQL_VECTOR_BACKEND=postgres is refused/
    );
    const exit = await Effect.runPromiseExit(assertHostedMemoryVectorBackendAllowedEffect(env));
    expect(exit._tag).toBe("Failure");

    expect(() => effectiveVectorBackend(env)).toThrow(/CLAWQL_VECTOR_BACKEND=postgres is refused/);
    expect(() => getPostgresVectorPool(env)).toThrow(/CLAWQL_VECTOR_BACKEND=postgres is refused/);
  });

  it("refuses CLAWQL_MEMORY_PG_URL and CLAWQL_VECTOR_DATABASE_URL in hosted multi-tenant mode", async () => {
    const withMemoryPgUrl = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MEMORY_PG_URL: "postgres://user:pass@localhost:5432/clawql",
    };
    expect(() => assertHostedMemoryVectorBackendAllowed(withMemoryPgUrl)).toThrow(
      /CLAWQL_MEMORY_PG_URL is refused/
    );
    expect(() => effectiveVectorBackend(withMemoryPgUrl)).toThrow(/CLAWQL_MEMORY_PG_URL/);
    expect(() => getPostgresVectorPool(withMemoryPgUrl)).toThrow(/CLAWQL_MEMORY_PG_URL/);

    const withVectorDbUrl = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_VECTOR_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
    };
    expect(() => assertHostedMemoryVectorBackendAllowed(withVectorDbUrl)).toThrow(
      /CLAWQL_VECTOR_DATABASE_URL is refused/
    );
    expect(() => effectiveVectorBackend(withVectorDbUrl)).toThrow(/CLAWQL_VECTOR_DATABASE_URL/);
    expect(() => getPostgresVectorPool(withVectorDbUrl)).toThrow(/CLAWQL_VECTOR_DATABASE_URL/);

    stashAndSet(withVectorDbUrl);
    const artifactExit = await Effect.runPromiseExit(
      syncMemoryArtifactsToPostgresEffect(new Uint8Array([1, 2, 3]), {
        rootHex: "abc",
        leafCount: 1,
        treeHeight: 1,
      })
    );
    expect(artifactExit._tag).toBe("Failure");

    const fakeClient = {
      query: async () => {
        throw new Error("should not run DDL");
      },
    } as unknown as PoolClient;
    const migExit = await Effect.runPromiseExit(
      runPostgresHybridMemoryMigrationsEffect(fakeClient)
    );
    expect(migExit._tag).toBe("Failure");
  });

  it("allows hosted multi-tenant mode with SQLite per-org vectors and no Postgres URL", () => {
    const env = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_VECTOR_BACKEND: "sqlite",
    };
    expect(() => assertHostedMemoryVectorBackendAllowed(env)).not.toThrow();
    expect(effectiveVectorBackend(env)).toBe("sqlite");
    expect(getPostgresVectorPool(env)).toBeNull();
  });

  it("allows single-tenant mode with CLAWQL_VECTOR_BACKEND=postgres", () => {
    const env = {
      CLAWQL_VECTOR_BACKEND: "postgres",
    };
    expect(() => assertHostedMemoryVectorBackendAllowed(env)).not.toThrow();
    // Without URL, single-tenant still falls back to sqlite as before.
    expect(effectiveVectorBackend(env)).toBe("sqlite");
  });
});
