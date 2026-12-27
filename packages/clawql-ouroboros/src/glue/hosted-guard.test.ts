import { afterEach, describe, expect, it } from "vitest";
import {
  getOrCreateOuroborosEventStore,
  resetOuroborosEventStoreForTests,
} from "./create-event-store.js";
import {
  assertOuroborosAllowedInHostedMode,
  closeOuroborosPgPool,
  getOuroborosPgPool,
} from "./postgres-pool.js";

describe("clawql-ouroboros hosted multi-tenant guard", () => {
  afterEach(async () => {
    resetOuroborosEventStoreForTests();
    await closeOuroborosPgPool();
  });

  it("refuses Ouroboros Postgres pool and event store in hosted multi-tenant mode", () => {
    const hostedEnv = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_OUROBOROS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
    };

    expect(() => assertOuroborosAllowedInHostedMode(hostedEnv)).toThrow(
      /clawql_ouroboros_events is refused in hosted multi-tenant mode/
    );
    expect(() => getOuroborosPgPool(hostedEnv)).toThrow(
      /clawql_ouroboros_events is refused in hosted multi-tenant mode/
    );
    expect(() => getOrCreateOuroborosEventStore(hostedEnv)).toThrow(
      /clawql_ouroboros_events is refused in hosted multi-tenant mode/
    );
  });

  it("allows in-memory Ouroboros event store in single-tenant mode", () => {
    expect(() => assertOuroborosAllowedInHostedMode({})).not.toThrow();
    expect(getOrCreateOuroborosEventStore({})).toBeDefined();
  });
});
