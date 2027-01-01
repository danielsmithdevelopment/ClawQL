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
import { SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";

import {
  MCP_ACCEPT,
  startGatewayProcess,
  type GatewayProcess,
} from "../test-utils/gateway-process.js";

const DISCOVER = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" });
const LIMIT = 5;

type Answer = {
  status: number;
  retryAfter: string | undefined;
  /** Where an OAuth client learns how to sign in again. */
  signIn: string | undefined;
};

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
          resolve({
            status: res.statusCode!,
            retryAfter: res.headers["retry-after"],
            signIn: res.headers["www-authenticate"],
          })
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

  it("get 401 when they were genuine until they expired, also above the limit", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-expired-token-"));
    const path = join(home, "api-keys.json");
    const store = createIssuedApiKeyStore({ path, env: { CLAWQL_HOME: home } });
    const revoked = await Effect.runPromise(store.issue({ subjectId: "u1", orgId: "org-a" }));
    await Effect.runPromise(store.revoke(revoked.record.id));
    const issuer = "https://gateway.test";
    const sign = (secret: string, expiresIn: number, iss = issuer) =>
      new SignJWT({ atr: { sub: "u1", role: "operator", scope: ["search"] } })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(iss)
        .setExpirationTime(Math.floor(Date.now() / 1_000) + expiresIn)
        .sign(new TextEncoder().encode(secret));
    const secret = "test-signing-secret-0123456789abcdef";
    gateway = await startGatewayProcess({
      env: {
        CLAWQL_HOME: home,
        CLAWQL_AUTH_API_KEY_STORE_PATH: path,
        CLAWQL_AUTH_FAILURE_LIMIT_PER_MIN: String(LIMIT),
        CLAWQL_MCP_OAUTH_SIGNING_SECRET: secret,
        CLAWQL_MCP_OAUTH_ISSUER: issuer,
      },
    });
    const expired = await sign(secret, -60);
    // Expired tokens do not use up the limit.
    for (let i = 0; i < LIMIT * 4; i += 1) {
      expect((await call(gateway, bearer(expired))).status).toBe(401);
    }
    for (let i = 0; i < LIMIT; i += 1) {
      expect((await call(gateway, bearer(`wrong-${i}`))).status).toBe(401);
    }
    expect((await call(gateway, bearer("wrong"))).status).toBe(429);

    const answer = await call(gateway, bearer(expired));
    expect(answer).toMatchObject({ status: 401, retryAfter: undefined });
    expect(answer.signIn).toContain("oauth-protected-resource");
    expect((await call(gateway, bearer(await sign(secret, 60)))).status).toBe(200);
    expect((await call(gateway, bearer(revoked.secret))).status).toBe(401);

    // A key in its own header is judged by itself, whatever token comes with it.
    const withKey = (key: string) => call(gateway!, { ...bearer(expired), "x-api-key": key });
    expect((await withKey(gateway.apiKey)).status).toBe(200);
    expect((await withKey("wrong")).status).toBe(429);

    // Not genuine: another signature, another issuer, or a wrong secret for a revoked key.
    const forged = [
      await sign("another-signing-secret-0123456789", -60),
      await sign(secret, -60, "https://other.test"),
      `${revoked.secret}x`,
    ];
    for (const token of forged) expect((await call(gateway, bearer(token))).status).toBe(429);
  }, 60_000);

  it("count for the visitor that Cloudflare names, whatever else the request says", async () => {
    gateway = await startGatewayProcess({
      env: {
        CLAWQL_AUTH_FAILURE_LIMIT_PER_MIN: String(LIMIT),
        CLAWQL_CLIENT_IP_SOURCE: "cloudflare",
      },
    });
    const [attacker, victim] = ["192.0.2.66", "192.0.2.10"];
    const wrong = (visitor: string, forged: Record<string, string> = {}) =>
      call(gateway!, { ...bearer("wrong"), "cf-connecting-ip": visitor, ...forged });
    const forged = {
      "x-forwarded-for": victim,
      "x-real-ip": victim,
      "true-client-ip": victim,
      forwarded: `for=${victim}`,
    };
    for (let i = 0; i < LIMIT; i += 1) expect((await wrong(attacker, forged)).status).toBe(401);
    expect((await wrong(attacker, forged)).status).toBe(429);
    expect((await wrong(victim)).status).toBe(401);
  }, 60_000);

  it("are refused before the request body is read", async () => {
    gateway = await startGatewayProcess();
    // Not JSON: reading it would answer 400.
    expect((await call(gateway, bearer("wrong"), { body: "{".repeat(100_000) })).status).toBe(401);
    expect((await call(gateway, bearer(gateway.apiKey), { body: "{" })).status).toBe(400);
  }, 60_000);
});
