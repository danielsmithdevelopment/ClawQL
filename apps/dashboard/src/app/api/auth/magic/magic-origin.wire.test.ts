/**
 * Magic-link redirects must use CLAWQL_CONSOLE_ORIGIN, not the request URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("POST /api/auth/magic origin", () => {
  const keys = [
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
    "NODE_ENV",
    "CLAWQL_RATE_LIMIT_HMAC_SECRET",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.NODE_ENV = "production";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    process.env.CLAWQL_CONSOLE_ORIGIN = "https://console.example.test";
    process.env.CLAWQL_RATE_LIMIT_HMAC_SECRET = "0123456789abcdef".repeat(4);
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,evil.example";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    vi.restoreAllMocks();
  });

  it("sends the magic-link redirect from CLAWQL_CONSOLE_ORIGIN when the request host is forged", async () => {
    const bodies: unknown[] = [];
    const urls: URL[] = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      urls.push(new URL(String(url)));
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const { POST } = await import("./route");
    const res = await POST(
      new Request("https://evil.example/api/auth/magic", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "evil.example",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ email: "member@example.com", next: "/memory" }),
      })
    );
    expect(res.status).toBe(200);
    expect(bodies).toHaveLength(1);
    // Supabase Auth reads the return address from the query string, not the body.
    expect(urls[0]?.searchParams.get("redirect_to")).toBe(
      "https://console.example.test/auth/callback?next=%2Fmemory"
    );
    expect(bodies[0]).toMatchObject({
      email: "member@example.com",
      options: {
        email_redirect_to: "https://console.example.test/auth/callback?next=%2Fmemory",
      },
    });
  });
});
