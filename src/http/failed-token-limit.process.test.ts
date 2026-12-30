/**
 * Failed tokens on a real gateway process: when they get 429, and that valid ones still work.
 */

import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssuedApiKeyStore } from "clawql-auth";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  MCP_ACCEPT,
  startGatewayProcess,
  type GatewayProcess,
} from "../test-utils/gateway-process.js";

const DISCOVER = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" });
const LIMIT = 5;

type Answer = { status: number; retryAfter: string | undefined };

/** A request on its own connection, from the given local address. */
function call(
  gateway: GatewayProcess,
  headers: Record<string, string>,
  { from = "127.0.0.1", body = DISCOVER }: { from?: string; body?: string } = {}
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${gateway.baseUrl}/mcp`,
      {
        method: "POST",
        localAddress: from,
        agent: false,
        headers: { "content-type": "application/json", accept: MCP_ACCEPT, ...headers },
      },
      (res) => {
        res.resume();
        res.on("end", () =>
          resolve({ status: res.statusCode!, retryAfter: res.headers["retry-after"] })
        );
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
let gateway: GatewayProcess | undefined;

afterEach(async () => {
  await gateway?.kill();
  gateway = undefined;
});

describe("failed tokens on a real gateway", () => {
  it("get 429 above the limit, while valid tokens and other addresses go on", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-failed-token-"));
    const path = join(home, "api-keys.json");
    const store = createIssuedApiKeyStore({ path, env: { CLAWQL_HOME: home } });
    const { secret } = await Effect.runPromise(store.issue({ subjectId: "u1", orgId: "org-a" }));
    gateway = await startGatewayProcess({
      env: {
        CLAWQL_HOME: home,
        CLAWQL_AUTH_API_KEY_STORE_PATH: path,
        CLAWQL_AUTH_FAILURE_LIMIT_PER_MIN: String(LIMIT),
        CLAWQL_ENABLE_HTTP_METRICS: "1",
      },
    });

    const statuses: number[] = [];
    for (let i = 0; i < LIMIT; i += 1) {
      statuses.push((await call(gateway, bearer(`${secret}${i}`))).status);
    }
    expect(statuses).toEqual(Array(LIMIT).fill(401));
    const flood = await Promise.all(
      Array.from({ length: 300 }, (_, i) => call(gateway!, bearer(`${secret}x${i}`)))
    );
    expect(new Set(flood.map((answer) => answer.status))).toEqual(new Set([429]));
    expect(Number(flood[0]!.retryAfter)).toBeGreaterThan(0);

    // Valid tokens from the flooding address, one of them never seen before.
    expect((await call(gateway, bearer(secret))).status).toBe(200);
    expect((await call(gateway, { "x-api-key": gateway.apiKey })).status).toBe(200);
    // Without a token, a client still learns that it has to sign in.
    expect((await call(gateway, {})).status).toBe(401);
    expect((await call(gateway, bearer("wrong"), { from: "127.0.0.2" })).status).toBe(401);
    // Nobody can get a new allowance by typing an address.
    expect(
      (await call(gateway, { ...bearer("wrong"), "x-forwarded-for": "192.0.2.1" })).status
    ).toBe(429);

    const metrics = await (await fetch(`${gateway.baseUrl}/metrics`)).text();
    expect(metrics).toContain('clawql_auth_failures_limited_total{limit="client"} 301');

    // Limited tokens have no audit entries of their own.
    const { DatabaseSync } = createRequire(import.meta.url)(
      "node:sqlite"
    ) as typeof import("node:sqlite");
    const db = new DatabaseSync(join(home, "auth-audit.db"), { readOnly: true });
    const entries = db.prepare("SELECT event_json FROM auth_worm_entries").all();
    db.close();
    const invalid = entries.filter((row) => String(row.event_json).includes("API_KEY_INVALID"));
    expect(invalid).toHaveLength(LIMIT);
  }, 60_000);

  it("are refused before the request body is read", async () => {
    gateway = await startGatewayProcess();
    // Not JSON: reading it would answer 400.
    expect((await call(gateway, bearer("wrong"), { body: "{".repeat(100_000) })).status).toBe(401);
    expect((await call(gateway, bearer(gateway.apiKey), { body: "{" })).status).toBe(400);
  }, 60_000);
});
