import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildManagedErrorPayload,
  captureManagedServerError,
  dashboardOtelTracingEnabled,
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
