/**
 * AUTH-09: without a session, every /api/managed route answers 401 and sends nothing back
 * but the refusal. Walks the folder, so a new route is covered the day it is added.
 */
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  applyManagedEnv,
  makeClawqlHome,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const ORIGIN = "https://cloud.ontologiql.com";
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** Answer without a console session on purpose. */
const OPEN: Readonly<Record<string, string>> = {
  "agent-chat/guest": "the guest link's own token is the credential",
  "auth/sign-out": "clears the caller's cookies, and must work when the session is over",
};

const routes = readdirSync(ROOT, { recursive: true, encoding: "utf8" })
  .filter((file) => /(^|[\\/])route\.ts$/.test(file))
  .map((file) =>
    relative(ROOT, join(ROOT, file))
      .replace(/\\/g, "/")
      .replace(/\/route\.ts$/, "")
  )
  .sort();

describe("AUTH-09: signed-out calls to /api/managed", () => {
  const savedEnv = { ...process.env };
  let stub: SupabaseStub;

  beforeAll(async () => {
    stub = await startSupabaseStub();
    applyManagedEnv({
      home: await makeClawqlHome("clawql-signed-out-"),
      stub,
      extra: {
        NODE_ENV: "production",
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: ORIGIN,
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_RATE_LIMIT_HMAC_SECRET: "signed-out-hmac-secret-0123456789abcdef",
        CLAWQL_DASHBOARD_ALLOWED_HOSTS: "cloud.ontologiql.com",
      },
    });
  });

  afterAll(async () => {
    process.env = savedEnv;
    await stub.close();
  });

  it("finds the routes, and every exception still exists", () => {
    expect(routes.length).toBeGreaterThanOrEqual(30);
    for (const route of Object.keys(OPEN)) expect(routes).toContain(route);
  });

  it.each(routes.filter((route) => !(route in OPEN)))(
    "%s",
    async (route) => {
      const { middleware } = await import("@/middleware");
      const handlers = (await import(join(ROOT, route, "route.ts"))) as Record<string, unknown>;
      const methods = METHODS.filter((method) => typeof handlers[method] === "function");
      expect(methods.length).toBeGreaterThan(0);
      for (const method of methods) {
        const call = (token?: string) =>
          new NextRequest(`${ORIGIN}/api/managed/${route}`, {
            method,
            headers: {
              host: "cloud.ontologiql.com",
              origin: ORIGIN,
              "content-type": "application/json",
              ...(token ? { cookie: `clawql-supabase-access-token=${token}` } : {}),
            },
            ...(method === "GET" ? {} : { body: "{}" }),
          });
        const handler = handlers[method] as (req: Request) => Promise<Response>;
        resetManagedRateLimitBucketsForTests();
        const answers = {
          "at the door": await middleware(call()),
          "in the route itself": await handler(call()),
          "with a session that is not real": await handler(call("not-a-session")),
        };
        for (const [where, res] of Object.entries(answers)) {
          expect(res.status, `${method} ${where}`).toBe(401);
          const body = (await res.json()) as Record<string, unknown>;
          expect(Object.keys(body), `${method} ${where}`).toEqual(["error"]);
        }
      }
    },
    30_000
  );
});
