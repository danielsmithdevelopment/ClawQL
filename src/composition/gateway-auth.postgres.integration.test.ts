/**
 * Gateway issued-key checks against Postgres after old files are deleted.
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createIssuedApiKeyStore,
  GATEWAY_AUTH_UNAVAILABLE_MESSAGE,
  resetIssuedApiKeyStoreReadCountForTests,
  issuedApiKeyStoreReadCountForTests,
} from "clawql-auth";
import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { getClawqlGatewayAuth, resetClawqlGatewayAuthForTests } from "./gateway-auth.js";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("gateway auth issued keys on Postgres", () => {
  const saved = new Map<string, string | undefined>();
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_AUTH_MODE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "CLAWQL_AUTH_API_KEY_STORE_PATH",
    "CLAWQL_API_KEYS_PATH",
    "CLAWQL_API_KEY",
  ] as const;

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    resetClawqlGatewayAuthForTests();
    await resetStatePostgresPoolForTests();
    for (const key of envKeys) {
      const previous = saved.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    saved.clear();
  });

  it("accepts a new org key and refuses a revoked key after the old files are deleted", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    const home = await mkdtemp(join(tmpdir(), "clawql-gw-keys-pg-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    delete process.env.CLAWQL_API_KEYS_PATH;
    delete process.env.CLAWQL_API_KEY;
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    resetClawqlGatewayAuthForTests();

    const path = join(home, "orgs", "org-pg", "Auth", "api-keys.json");
    await mkdir(join(home, "orgs", "org-pg", "Auth"), { recursive: true });
    const store = createIssuedApiKeyStore({ path });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "user-pg",
        orgId: "org-pg",
        role: "operator",
        scope: ["execute", "search", "memory"],
      })
    );

    await rm(join(home, "orgs"), { recursive: true, force: true });

    const accepted = await getClawqlGatewayAuth().resolveClaims({
      authorization: `Bearer ${issued.secret}`,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.claims.orgId).toBe("org-pg");

    await Effect.runPromise(store.revoke(issued.record.id));
    const refused = await getClawqlGatewayAuth().resolveClaims({
      authorization: `Bearer ${issued.secret}`,
    });
    expect(refused.ok).toBe(false);

    await rm(home, { recursive: true, force: true });
  });

  it("accepts an older Postgres key after a newer key is issued first", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    const home = await mkdtemp(join(tmpdir(), "clawql-gw-keys-upgrade-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    delete process.env.CLAWQL_API_KEYS_PATH;
    delete process.env.CLAWQL_API_KEY;
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    resetClawqlGatewayAuthForTests();

    const olderPath = join(home, "orgs", "org-old-pg", "Auth", "api-keys.json");
    const newerPath = join(home, "orgs", "org-new-pg", "Auth", "api-keys.json");
    await mkdir(join(home, "orgs", "org-old-pg", "Auth"), { recursive: true });
    await mkdir(join(home, "orgs", "org-new-pg", "Auth"), { recursive: true });
    const older = await Effect.runPromise(
      createIssuedApiKeyStore({ path: olderPath }).issue({
        subjectId: "user-old",
        orgId: "org-old-pg",
        role: "operator",
        scope: ["execute", "search", "memory"],
      })
    );
    await Effect.runPromise(
      createIssuedApiKeyStore({ path: newerPath }).issue({
        subjectId: "user-new",
        orgId: "org-new-pg",
        role: "operator",
        scope: ["execute", "search", "memory"],
      })
    );
    const accepted = await getClawqlGatewayAuth().resolveClaims({
      authorization: `Bearer ${older.secret}`,
    });
    expect(accepted.ok).toBe(true);
    await rm(home, { recursive: true, force: true });
  });

  it("one good or bad issued key reads one org store across 200 orgs", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    const home = await mkdtemp(join(tmpdir(), "clawql-gw-keys-200-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    delete process.env.CLAWQL_API_KEYS_PATH;
    delete process.env.CLAWQL_API_KEY;
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    resetClawqlGatewayAuthForTests();

    let targetSecret = "";
    let targetId = "";
    for (let i = 0; i < 200; i += 1) {
      const orgId = `org-${i.toString().padStart(3, "0")}`;
      const path = join(home, "orgs", orgId, "Auth", "api-keys.json");
      await mkdir(join(home, "orgs", orgId, "Auth"), { recursive: true });
      const store = createIssuedApiKeyStore({ path });
      const issued = await Effect.runPromise(
        store.issue({
          subjectId: `user-${orgId}`,
          orgId,
          role: "operator",
          scope: ["execute", "search", "memory"],
        })
      );
      if (i === 137) {
        targetSecret = issued.secret;
        targetId = issued.record.id;
      }
    }

    resetIssuedApiKeyStoreReadCountForTests();
    const accepted = await getClawqlGatewayAuth().resolveClaims({
      authorization: `Bearer ${targetSecret}`,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.claims.orgId).toBe("org-137");
    expect(issuedApiKeyStoreReadCountForTests()).toBe(1);

    resetIssuedApiKeyStoreReadCountForTests();
    const refused = await getClawqlGatewayAuth().resolveClaims({
      authorization: `Bearer cqk_${targetId.slice(4)}_not-the-real-secret`,
    });
    expect(refused.ok).toBe(false);
    expect(issuedApiKeyStoreReadCountForTests()).toBe(1);

    await rm(home, { recursive: true, force: true });
  }, 120_000);

  it("database outage returns 503 with a fixed body and no database URL", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    const home = await mkdtemp(join(tmpdir(), "clawql-gw-keys-down-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    delete process.env.CLAWQL_API_KEYS_PATH;
    delete process.env.CLAWQL_API_KEY;
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    resetClawqlGatewayAuthForTests();

    const path = join(home, "orgs", "org-down", "Auth", "api-keys.json");
    await mkdir(join(home, "orgs", "org-down", "Auth"), { recursive: true });
    const store = createIssuedApiKeyStore({ path });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "user-down",
        orgId: "org-down",
        role: "operator",
        scope: ["execute", "search", "memory"],
      })
    );

    const deadUrl = "postgres://clawql_state_app:clawql_state_app@127.0.0.1:1/clawql_state";
    const deadSystem =
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:1/clawql_state";
    process.env.CLAWQL_STATE_DATABASE_URL = deadUrl;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = deadSystem;
    await resetStatePostgresPoolForTests();
    resetClawqlGatewayAuthForTests();

    const { writeGatewayAuthHttpFailure } = await import("../http/gateway-auth-failure.js");
    const server: Server = createServer((req, res) => {
      void (async () => {
        const resolved = await getClawqlGatewayAuth().resolveClaims({
          authorization: req.headers.authorization,
        });
        if (!resolved.ok) {
          writeGatewayAuthHttpFailure(res, resolved);
          return;
        }
        res.statusCode = 200;
        res.end("ok");
      })();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      const text = await res.text();
      expect(res.status).toBe(503);
      expect(text).toContain(GATEWAY_AUTH_UNAVAILABLE_MESSAGE);
      expect(text).not.toContain("127.0.0.1:1");
      expect(text).not.toContain("clawql_state_app");
      expect(text).not.toContain(deadUrl);
      expect(text).not.toContain("postgres://");
    } finally {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);
});
