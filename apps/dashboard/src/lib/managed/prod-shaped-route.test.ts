import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GATEWAY_PROXY_REQUEST_HEADER_ALLOWLIST,
  GATEWAY_PROXY_RESPONSE_HEADER_ALLOWLIST,
  managedGatewayBaseUrl,
  pickAllowlistedHeaders,
  proxyToManagedGateway,
  runHarnessOrGatewayProxy,
  runHarnessOrLive,
} from "./prod-shaped-route";

describe("prod-shaped-route", () => {
  const prevHarness = process.env.CLAWQL_E2E_HARNESS;
  const prevGw = process.env.CLAWQL_MANAGED_GATEWAY_URL;

  afterEach(() => {
    if (prevHarness === undefined) delete process.env.CLAWQL_E2E_HARNESS;
    else process.env.CLAWQL_E2E_HARNESS = prevHarness;
    if (prevGw === undefined) delete process.env.CLAWQL_MANAGED_GATEWAY_URL;
    else process.env.CLAWQL_MANAGED_GATEWAY_URL = prevGw;
    vi.unstubAllGlobals();
  });

  it("reads gateway base from env", () => {
    expect(managedGatewayBaseUrl({ CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/" })).toBe(
      "https://gw.example.com"
    );
  });

  it("returns explicit 404 when gateway unset (no harness)", async () => {
    delete process.env.CLAWQL_E2E_HARNESS;
    delete process.env.CLAWQL_MANAGED_GATEWAY_URL;
    const res = await proxyToManagedGateway(
      new Request("http://127.0.0.1/v1/chat/completions", { method: "POST" }),
      "/v1/chat/completions",
      {}
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string; hint?: string };
    expect(body.error).toMatch(/not available/i);
    expect(body.hint).toMatch(/CLAWQL_MANAGED_GATEWAY_URL/);
  });

  it("request header allowlist drops Cookie and X-Forwarded-*", () => {
    const incoming = new Headers({
      authorization: "Bearer t",
      "content-type": "application/json",
      accept: "application/json",
      "mcp-session-id": "sess-1",
      "mcp-protocol-version": "2024-11-05",
      "last-event-id": "42",
      "stripe-signature": "t=1,v1=abc",
      cookie: "session=secret",
      "x-forwarded-for": "1.2.3.4",
      "x-forwarded-host": "evil.example",
      "x-request-id": "internal",
      host: "console.example",
    });
    const picked = pickAllowlistedHeaders(incoming, GATEWAY_PROXY_REQUEST_HEADER_ALLOWLIST);
    expect([...picked.keys()].sort()).toEqual([...GATEWAY_PROXY_REQUEST_HEADER_ALLOWLIST].sort());
    expect(picked.get("authorization")).toBe("Bearer t");
    expect(picked.get("mcp-protocol-version")).toBe("2024-11-05");
    expect(picked.get("stripe-signature")).toBe("t=1,v1=abc");
    expect(picked.get("cookie")).toBeNull();
    expect(picked.get("x-forwarded-for")).toBeNull();
    expect(picked.get("x-forwarded-host")).toBeNull();
    expect(picked.get("x-request-id")).toBeNull();
    expect(picked.get("host")).toBeNull();
  });

  it("response header allowlist is case-insensitive and drops Set-Cookie", () => {
    const upstream = new Headers();
    upstream.set("Content-Type", "text/event-stream");
    upstream.set("MCP-Session-Id", "sess-9");
    upstream.set("WWW-Authenticate", 'Bearer realm="gw"');
    upstream.set("Retry-After", "3");
    upstream.set("Set-Cookie", "sid=nope");
    upstream.set("X-Powered-By", "gateway");
    const picked = pickAllowlistedHeaders(upstream, GATEWAY_PROXY_RESPONSE_HEADER_ALLOWLIST);
    expect(picked.get("content-type")).toBe("text/event-stream");
    expect(picked.get("mcp-session-id")).toBe("sess-9");
    expect(picked.get("www-authenticate")).toBe('Bearer realm="gw"');
    expect(picked.get("retry-after")).toBe("3");
    expect(picked.get("set-cookie")).toBeNull();
    expect(picked.get("x-powered-by")).toBeNull();
  });

  it("proxyToManagedGateway forwards only allowlisted request/response headers", async () => {
    delete process.env.CLAWQL_E2E_HARNESS;
    const fetchMock = vi.fn(async () => {
      const headers = new Headers({
        "content-type": "application/json",
        "mcp-session-id": "up-1",
        "set-cookie": "leak=1",
        "x-internal": "nope",
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await proxyToManagedGateway(
      new Request("http://127.0.0.1/decision", {
        method: "POST",
        headers: {
          authorization: "Bearer abc",
          "content-type": "application/json",
          cookie: "a=b",
          "x-forwarded-for": "9.9.9.9",
          accept: "application/json",
          "mcp-protocol-version": "2024-11-05",
        },
        body: "{}",
      }),
      "/decision",
      { CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com" }
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sent = new Headers(init.headers);
    expect(sent.get("authorization")).toBe("Bearer abc");
    expect(sent.get("content-type")).toBe("application/json");
    expect(sent.get("accept")).toBe("application/json");
    expect(sent.get("mcp-protocol-version")).toBe("2024-11-05");
    expect(sent.get("cookie")).toBeNull();
    expect(sent.get("x-forwarded-for")).toBeNull();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("mcp-session-id")).toBe("up-1");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-internal")).toBeNull();
  });

  it("runHarnessOrLive prefers live when harness off", async () => {
    delete process.env.CLAWQL_E2E_HARNESS;
    const live = vi.fn(async () => new Response(JSON.stringify({ ok: true, source: "live" })));
    const harness = vi.fn();
    const res = await runHarnessOrLive(
      new Request("http://127.0.0.1/session/enforce", { method: "POST" }),
      harness as never,
      live
    );
    expect(live).toHaveBeenCalledOnce();
    expect(harness).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, source: "live" });
  });

  it("runHarnessOrGatewayProxy 404s without gateway when harness off", async () => {
    delete process.env.CLAWQL_E2E_HARNESS;
    delete process.env.CLAWQL_MANAGED_GATEWAY_URL;
    const harness = vi.fn();
    const res = await runHarnessOrGatewayProxy(
      new Request("http://127.0.0.1/decision", { method: "POST" }),
      harness as never,
      "/decision"
    );
    expect(harness).not.toHaveBeenCalled();
    expect(res.status).toBe(404);
  });
});
