import { afterEach, describe, expect, it, vi } from "vitest";

import {
  managedGatewayBaseUrl,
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
    expect(
      managedGatewayBaseUrl({ CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/" }),
    ).toBe("https://gw.example.com");
  });

  it("returns explicit 404 when gateway unset (no harness)", async () => {
    delete process.env.CLAWQL_E2E_HARNESS;
    delete process.env.CLAWQL_MANAGED_GATEWAY_URL;
    const res = await proxyToManagedGateway(
      new Request("http://127.0.0.1/v1/chat/completions", { method: "POST" }),
      "/v1/chat/completions",
      {},
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string; hint?: string };
    expect(body.error).toMatch(/not available/i);
    expect(body.hint).toMatch(/CLAWQL_MANAGED_GATEWAY_URL/);
  });

  it("runHarnessOrLive prefers live when harness off", async () => {
    delete process.env.CLAWQL_E2E_HARNESS;
    const live = vi.fn(async () => new Response(JSON.stringify({ ok: true, source: "live" })));
    const harness = vi.fn();
    const res = await runHarnessOrLive(
      new Request("http://127.0.0.1/session/enforce", { method: "POST" }),
      harness as never,
      live,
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
      "/decision",
    );
    expect(harness).not.toHaveBeenCalled();
    expect(res.status).toBe(404);
  });
});
