/**
 * Failed tokens with the shared Postgres state: two gateways count together, a flood
 * causes few transactions, and a revoked key is refused at once in the middle of one.
 */

import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssuedApiKeyStore } from "clawql-auth";
import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { Effect } from "effect";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { resetClawqlGatewayAuthForTests } from "../composition/gateway-auth.js";
import { createMcpHttpApp } from "./mcp-http-server.js";

const madeUpKey = (i: number) => `cqk_${i.toString(16).padStart(16, "0")}_made-up`;

describe.skipIf(!stateDatabaseUrl())("failed tokens with shared Postgres state", () => {
  const closers: (() => Promise<void>)[] = [];

  beforeAll(() => acquireStatePostgresTestLock(), 90_000);
  afterAll(() => releaseStatePostgresTestLock());

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-failed-token-pg-"));
    vi.stubEnv("CLAWQL_HOME", home);
    vi.stubEnv("CLAWQL_STATE_HOME", `failed-token-${Date.now()}`);
    vi.stubEnv("CLAWQL_AUTH_MODE", "apiKey");
    vi.stubEnv("CLAWQL_AUTH_AUDIT_STORE", "off");
    vi.stubEnv("CLAWQL_RATE_LIMIT_HMAC_SECRET", "0123456789abcdef0123456789abcdef");
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    resetClawqlGatewayAuthForTests();
  });

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    vi.unstubAllEnvs();
    resetClawqlGatewayAuthForTests();
    await resetStatePostgresPoolForTests();
  });

  async function startGateway() {
    const app = await createMcpHttpApp({
      host: "127.0.0.1",
      skipSpecPreload: true,
      skipGraphqlAttach: true,
      skipMcpOAuth: true,
    });
    const server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    closers.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address() as AddressInfo;
    return async (token: string): Promise<number> => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
      });
      await res.text();
      return res.status;
    };
  }

  const issueKey = async () => {
    const path = join(process.env.CLAWQL_HOME!, "orgs", "org-a", "Auth", "api-keys.json");
    const store = createIssuedApiKeyStore({ path });
    const issued = await Effect.runPromise(store.issue({ subjectId: "u1", orgId: "org-a" }));
    return { store, ...issued };
  };

  it("lets two gateways share one limit", async () => {
    vi.stubEnv("CLAWQL_AUTH_FAILURE_LIMIT_PER_MIN", "10");
    const { secret } = await issueKey();
    const [first, second] = [await startGateway(), await startGateway()];
    for (let i = 0; i < 10; i += 1) expect(await first(madeUpKey(i))).toBe(401);
    expect(await first(madeUpKey(10))).toBe(429);

    // The second gateway learns the count when it first exchanges its own.
    expect(await second(madeUpKey(11))).toBe(401);
    await vi.waitFor(async () => expect(await second(madeUpKey(12))).toBe(429), {
      timeout: 5_000,
      interval: 250,
    });
    expect(await second(secret)).toBe(200);
  }, 60_000);

  it("reads the key stores a few times for many tokens, and still sees a revocation at once", async () => {
    const { store, record, secret } = await issueKey();
    const call = await startGateway();
    expect(await call(secret)).toBe(200);

    const client = new pg.Client({ connectionString: process.env.CLAWQL_STATE_DATABASE_URL });
    await client.connect();
    closers.push(() => client.end());
    const transactions = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const { rows } = await client.query<{ count: string }>(
        "SELECT xact_commit AS count FROM pg_stat_database WHERE datname = current_database()"
      );
      return Number(rows[0]!.count);
    };
    const before = await transactions();
    const flood = await Promise.all(Array.from({ length: 1_000 }, (_, i) => call(madeUpKey(i))));
    expect(flood.filter((status) => status === 401)).toHaveLength(120);
    expect(flood.filter((status) => status === 429)).toHaveLength(880);
    // Before, 1,000 tokens took more than 2,000 transactions.
    expect((await transactions()) - before).toBeLessThan(500);

    let flooding = true;
    const more = (async () => {
      while (flooding) await Promise.all(Array.from({ length: 50 }, (_, i) => call(madeUpKey(i))));
    })();
    expect(await call(secret)).toBe(200);
    await Effect.runPromise(store.revoke(record.id));
    expect(await call(secret)).not.toBe(200);
    flooding = false;
    await more;
  }, 60_000);
});
