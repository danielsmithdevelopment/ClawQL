/**
 * T36 — every dashboard route.ts must refuse a caller it cannot identify.
 *
 * The middleware only checks that some token is present, so it is not a sign-in
 * check. This suite calls each exported handler directly, as a hosted production
 * console, with no credential and again with a credential that is present but
 * invalid. A handler passes only by answering 401 or 403 both times.
 *
 * Adding a route without a sign-in check fails here. If it is meant to be open, add
 * it to a list below with the reason. Not covered: a handler that checks sign-in for
 * most actions but skips one named action.
 */
import { createServer, type Server } from "node:http";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  applyManagedEnv,
  makeClawqlHome,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const APP_ROOT = fileURLToPath(new URL("./app", import.meta.url));
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
const BOGUS = "present-but-not-a-valid-token";
const CONSOLE_ORIGIN = "https://console.example.test";

/** Reachable by anyone. Each entry needs a reason a reviewer can check. */
const PUBLIC: Readonly<Record<string, string>> = {
  "api/healthz": "Liveness probe. Returns a constant and does no work.",
  "api/status": "Status page. Returns up/down booleans only, no addresses, paths, or errors.",
  "api/auth/login": "Signs a person in, so it runs before a session exists. Rate limited.",
  "api/auth/magic": "Sends a sign-in link. Same answer whether the account exists. Rate limited.",
  "api/auth/reset": "Sends a reset link. Same answer whether the account exists. Rate limited.",
  "api/auth/session": "Turns a sign-in callback token into cookies after Supabase verifies it.",
  "api/auth/sso": "Starts single sign-on by redirecting to the identity provider.",
  "auth/callback": "Return address from the identity provider. Exchanges a one-time code.",
  "api/auth/logout": "Clears the caller's own cookies. Must work with an expired session.",
  "api/managed/auth/sign-out":
    "Clears the caller's own cookies. Must work with an expired session.",
  logout: "Clears the caller's own cookies. Must work with an expired session.",
  "api/managed/agent-chat/guest":
    "Guest link. The unguessable link token is the credential; writes are always refused.",
};

/** Answers 404 on a hosted console, before doing any work. */
const NOT_SERVED_WHEN_HOSTED: Readonly<Record<string, string>> = {
  "api/k8s/health": "Self-hosted diagnostic. Runs kubectl.",
  "api/runtime/dashboard": "Self-hosted and desktop settings. Names server folders.",
  "api/agent/chat": "Desktop chat. Uses one folder with no company separation.",
  "api/agent/chat/stream": "Desktop chat. Uses one folder with no company separation.",
  "api/agent/chats": "Desktop chat. Uses one folder with no company separation.",
  "api/agent/chats/[threadId]": "Desktop chat. Uses one folder with no company separation.",
  "api/agent/config": "Desktop chat. Names server folders.",
};

/** Test harness, off unless CLAWQL_E2E_HARNESS=1, which production refuses to start with. */
const HARNESS_PREFIX = "api/e2e/";

/**
 * The console makes no decision here. It forwards the caller's own Authorization or
 * Stripe-Signature header to the gateway, which checks it. The test proves the
 * console adds no credential of its own.
 */
const GATEWAY_DECIDES: Readonly<Record<string, string>> = {
  "billing/card": "Gateway checks the API key.",
  "billing/checkout": "Gateway checks the API key.",
  "billing/credits": "Gateway checks the API key.",
  "billing/entitlements": "Gateway checks the API key.",
  "billing/store/verify": "Gateway checks the API key.",
  "billing/usage": "Gateway checks the API key.",
  decision: "Gateway checks the API key.",
  events: "Gateway checks the API key.",
  "events/inbound/stripe": "Gateway checks the Stripe signature.",
  "gateway/restart": "Gateway checks the API key.",
  "mcp/tools/call": "Gateway checks the API key.",
  "mcp/tools/list": "Gateway checks the API key.",
  "sync/directory": "Gateway checks the API key.",
  "sync/scim": "Gateway checks the API key.",
  "v1/chat/completions": "Gateway checks the API key.",
};

const WRONG_SITE = 598;
const THREW = 599;

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;
type Probe = { readonly method: string; readonly caller: string; readonly status: number };

function listRoutes(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listRoutes(full);
    return /^route\.(ts|tsx|js|jsx|mjs)$/.test(entry.name) ? [full] : [];
  });
}

async function probe(route: string, mod: Record<string, unknown>): Promise<Probe[]> {
  const params: Record<string, string> = {};
  const path = route.replace(/\[(?:\.\.\.)?([^\]]+)\]/g, (_m, name: string) => {
    params[name] = "probe-id";
    return "probe-id";
  });
  const out: Probe[] = [];
  for (const method of METHODS) {
    const handler = mod[method];
    if (typeof handler !== "function") continue;
    for (const caller of ["anonymous", "invalid token"]) {
      const headers = new Headers({
        host: "127.0.0.1:3040",
        origin: CONSOLE_ORIGIN,
        "content-type": "application/json",
      });
      if (caller === "invalid token") {
        headers.set("authorization", `Bearer ${BOGUS}`);
        headers.set("cookie", `sb-access-token=${BOGUS}; clawql-desktop-api-token=${BOGUS}`);
      }
      const hasBody = method !== "GET" && method !== "HEAD";
      resetManagedRateLimitBucketsForTests();
      let status: number;
      try {
        const res = (await (handler as Handler)(
          new Request(`http://127.0.0.1:3040/${path}`, {
            method,
            headers,
            ...(hasBody ? { body: "{}" } : {}),
          }),
          { params: Promise.resolve(params) }
        )) as Response;
        // Being refused for the wrong site or host says nothing about who is asking.
        const wrongSite = /Forbidden (origin|host)/.test(await res.clone().text());
        status = wrongSite ? WRONG_SITE : res.status;
      } catch {
        status = THREW;
      }
      out.push({ method, caller, status });
    }
  }
  return out;
}

const refusesUnknownCallers = (probes: readonly Probe[]): boolean =>
  probes.length > 0 && probes.every((p) => p.status === 401 || p.status === 403);

const describeProbes = (route: string, probes: readonly Probe[]): string =>
  `${route}: ${probes.map((p) => `${p.method} (${p.caller}) -> ${p.status}`).join(", ")}`;

describe("T36 — every route has a sign-in check or a stated reason", { timeout: 180_000 }, () => {
  const savedEnv = { ...process.env };
  const results = new Map<string, Probe[]>();
  const gatewaySeen: Array<{ url: string; headers: Record<string, unknown> }> = [];
  let stub: SupabaseStub;
  let gateway: Server;

  beforeAll(async () => {
    stub = await startSupabaseStub();
    gateway = createServer((req, res) => {
      gatewaySeen.push({ url: req.url ?? "", headers: { ...req.headers } });
      res.writeHead(418).end();
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const { port } = gateway.address() as { port: number };
    applyManagedEnv({
      home: await makeClawqlHome("clawql-route-inventory-"),
      stub,
      extra: {
        NODE_ENV: "production",
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: CONSOLE_ORIGIN,
        CLAWQL_RATE_LIMIT_HMAC_SECRET: "route-inventory-hmac-secret-0123456789abcdef",
        CLAWQL_MANAGED_GATEWAY_URL: `http://127.0.0.1:${port}`,
        CLAWQL_DASHBOARD_ALLOWED_HOSTS: "127.0.0.1,console.example.test",
        CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET: "route-inventory-github-secret",
        // Switched on so the token check is what refuses, not the feature flag.
        CLAWQL_DASHBOARD_ALLOW_K8S_SYNC: "1",
        CLAWQL_DASHBOARD_SYNC_TOKEN: "route-inventory-sync-token",
        CLAWQL_METRICS_TOKEN: "route-inventory-metrics-token",
      },
    });
    for (const file of listRoutes(APP_ROOT)) {
      const route = relative(APP_ROOT, file)
        .replace(/\\/g, "/")
        .replace(/\/route\.\w+$/, "");
      results.set(route, await probe(route, (await import(file)) as Record<string, unknown>));
    }
  }, 180_000);

  afterAll(async () => {
    process.env = savedEnv;
    await stub.close();
    await new Promise((resolve) => gateway.close(resolve));
  });

  it("finds the routes", () => {
    expect(results.size).toBeGreaterThanOrEqual(100);
    for (const [route, probes] of results) {
      expect(probes.length, `${route} exports no HTTP handler`).toBeGreaterThan(0);
    }
  });

  it("refuses unknown callers on every route that is not listed", () => {
    const listed = { ...PUBLIC, ...NOT_SERVED_WHEN_HOSTED, ...GATEWAY_DECIDES };
    const open = [...results]
      .filter(([route]) => !(route in listed) && !route.startsWith(HARNESS_PREFIX))
      .filter(([, probes]) => !refusesUnknownCallers(probes))
      .map(([route, probes]) => describeProbes(route, probes));
    expect(open).toEqual([]);
  });

  it("answers 404 for self-hosted-only and test harness routes", () => {
    const served = [...results]
      .filter(([route]) => route in NOT_SERVED_WHEN_HOSTED || route.startsWith(HARNESS_PREFIX))
      .filter(([, probes]) => probes.some((p) => p.status !== 404))
      .map(([route, probes]) => describeProbes(route, probes));
    expect(served).toEqual([]);
  });

  it("adds no console credential when it forwards to the gateway", () => {
    for (const route of Object.keys(GATEWAY_DECIDES)) {
      const probes = results.get(route) ?? [];
      expect(
        probes.every((p) => p.status === 418),
        describeProbes(route, probes)
      ).toBe(true);
      const seen = gatewaySeen.filter((r) => r.url === `/${route}`);
      expect(seen).toHaveLength(probes.length);
      expect(new Set(seen.map((r) => r.headers.authorization))).toEqual(
        new Set([undefined, `Bearer ${BOGUS}`])
      );
      for (const { headers } of seen) {
        expect(headers.cookie).toBeUndefined();
        expect(headers["x-api-key"]).toBeUndefined();
      }
    }
  });

  it("keeps the lists short: every entry exists, has a reason, and is needed", () => {
    for (const list of [PUBLIC, NOT_SERVED_WHEN_HOSTED, GATEWAY_DECIDES]) {
      for (const [route, reason] of Object.entries(list)) {
        const probes = results.get(route);
        expect(probes, `${route} is listed but does not exist`).toBeDefined();
        expect(reason.trim().length, `${route} needs a reason`).toBeGreaterThan(10);
        expect(
          refusesUnknownCallers(probes!),
          `${route} already refuses unknown callers; remove it from the list`
        ).toBe(false);
      }
    }
  });

  it("reaches each handler's own check, not the origin or host guard", () => {
    const early = [...results]
      .filter(([, probes]) => probes.some((p) => p.status === WRONG_SITE || p.status === THREW))
      .map(([route, probes]) => describeProbes(route, probes));
    expect(early).toEqual([]);
  });

  it("would catch a new route that only checks that a token is present", async () => {
    const presenceOnly = await probe("api/new-route", {
      GET: (req: Request) =>
        req.headers.get("authorization")
          ? Response.json({ leaked: true })
          : Response.json({}, { status: 401 }),
    });
    expect(refusesUnknownCallers(presenceOnly)).toBe(false);
    const originOnly = await probe("api/new-route", {
      POST: () => Response.json({ error: "Forbidden origin" }, { status: 403 }),
    });
    expect(refusesUnknownCallers(originOnly)).toBe(false);
    const noCheck = await probe("api/new-route", { POST: () => new Response(null) });
    expect(refusesUnknownCallers(noCheck)).toBe(false);
  });
});
