import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { onRequestError } from "@/instrumentation";

import {
  buildManagedErrorPayload,
  captureManagedServerError,
  dashboardOtelTracingEnabled,
  maybeInitDashboardOtelTracing,
  redactErrorMessage,
  resetDashboardOtelInitFlagForTests,
  safeHeadersForCapture,
} from "./error-capture";

describe("managed error capture", () => {
  afterEach(() => {
    resetDashboardOtelInitFlagForTests();
    vi.restoreAllMocks();
  });

  it("redacts bearer tokens and JWTs from messages", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart";
    const msg = redactErrorMessage(`Authorization Bearer abc.def.ghi failed; jwt=${jwt}`);
    expect(msg).not.toMatch(/Bearer abc/);
    expect(msg).toMatch(/Bearer \[redacted\]/);
    expect(msg).toMatch(/\[redacted-jwt\]/);
  });

  it.each([
    `cqk_0123456789abcdef_${"k".repeat(43)}`,
    `clpair_b3JnX2E.${"p".repeat(43)}`,
    `clrnr_b3JnX2E.rnr_0123456789abcdef.${"r".repeat(43)}`,
    `sk_live_${"s".repeat(24)}`,
    `whsec_${"w".repeat(24)}`,
    `ghp_${"g".repeat(36)}`,
    `github_pat_11AAAA_${"g".repeat(40)}`,
    `xoxb-1234-${"x".repeat(24)}`,
    `hvs.${"v".repeat(24)}`,
  ])("removes every part of the key %s", (secret) => {
    const message = redactErrorMessage(`call with ${secret} failed`);
    expect(message).toBe("call with [redacted-key] failed");
  });

  it("SEC-09: a production request error reaches the trace collector and the on-call hook without tokens or cookies", async () => {
    const received: { path: string; body: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({ path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
        res.setHeader("content-type", "application/json");
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CLAWQL_ENABLE_OTEL_TRACING", "1");
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", base);
    vi.stubEnv("OTEL_BSP_SCHEDULE_DELAY", "20");
    vi.stubEnv("CLAWQL_ONCALL_WEBHOOK_URL", `${base}/oncall`);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const apiKey = `cqk_0123456789abcdef_${"k".repeat(43)}`;
    const session = `session-${"c".repeat(32)}`;
    try {
      await maybeInitDashboardOtelTracing();
      await onRequestError(
        new Error(
          `store unreachable for ${apiKey} (cookie clawql-supabase-access-token=${session})`
        ),
        {
          path: `/api/managed/keys?code=${session}`,
          method: "POST",
          headers: { cookie: `clawql-supabase-access-token=${session}`, authorization: apiKey },
        },
        {
          routerKind: "App Router",
          routePath: "/api/managed/keys",
          routeType: "route",
          renderSource: undefined as never,
          revalidateReason: undefined,
        }
      );
      await vi.waitFor(() => {
        expect(received.map((r) => r.path).sort()).toEqual(["/oncall", "/v1/traces"]);
      });
      for (const { path, body } of received) {
        expect(body, path).toContain("store unreachable for [redacted-key]");
        expect(body, path).toContain("/api/managed/keys");
        expect(body, path).not.toContain("k".repeat(43));
        expect(body, path).not.toContain(session);
      }
      const logs = logged.mock.calls.flat().map(String).join("\n");
      expect(logs).toContain("store unreachable");
      expect(logs).not.toContain("k".repeat(43));
      expect(logs).not.toContain(session);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("builds a structured payload without secrets", () => {
    const payload = buildManagedErrorPayload(new Error("boom Bearer secret-token-value"), {
      route: "/org/delete",
      method: "POST",
      orgId: "org_1",
    });
    expect(payload.source).toBe("clawql-dashboard");
    expect(payload.level).toBe("error");
    expect(payload.route).toBe("/org/delete");
    expect(payload.message).toMatch(/Bearer \[redacted\]/);
    expect(payload.message).not.toContain("secret-token-value");
  });

  it("safeHeadersForCapture drops Authorization and Cookie", () => {
    const safe = safeHeadersForCapture({
      Authorization: "Bearer x",
      Cookie: "sb-access-token=abc",
      "content-type": "application/json",
      "x-request-id": "rid-1",
    });
    expect(safe.authorization).toBeUndefined();
    expect(safe.cookie).toBeUndefined();
    expect(safe["content-type"]).toBe("application/json");
    expect(safe["x-request-id"]).toBe("rid-1");
  });

  it("captureManagedServerError is fail-open and logs JSON", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      captureManagedServerError(new Error("route failed"), {
        route: "/api/managed/team",
        method: "POST",
      })
    ).not.toThrow();
    expect(spy).toHaveBeenCalled();
    const line = String(spy.mock.calls[0]?.[0] ?? "");
    const parsed = JSON.parse(line) as { source: string; route: string };
    expect(parsed.source).toBe("clawql-dashboard");
    expect(parsed.route).toBe("/api/managed/team");
  });

  it("dashboardOtelTracingEnabled follows CLAWQL_ENABLE_OTEL_TRACING", () => {
    expect(dashboardOtelTracingEnabled({})).toBe(false);
    expect(dashboardOtelTracingEnabled({ CLAWQL_ENABLE_OTEL_TRACING: "1" })).toBe(true);
    expect(dashboardOtelTracingEnabled({ CLAWQL_ENABLE_OTEL_TRACING: "0" })).toBe(false);
  });
});
