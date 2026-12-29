import { createServer } from "node:http";
import { createMcpOAuthForTests, resetMcpOAuthRateLimitBucketsForTests } from "clawql-auth";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMcpHttpApp } from "../server-http.js";

beforeEach(() => {
  resetMcpOAuthRateLimitBucketsForTests();
  vi.stubEnv("CLAWQL_MCP_OAUTH_RATE_LIMIT_PER_MIN", "2");
  // What the hosted chart sets.
  vi.stubEnv("CLAWQL_CLIENT_IP_SOURCE", "cloudflare");
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetMcpOAuthRateLimitBucketsForTests();
});

it("two visitors behind one proxy have separate OAuth limits on the gateway", async () => {
  const mcpOAuthRuntime = await Effect.runPromise(
    createMcpOAuthForTests({
      issuer: "https://auth.clawql.test",
      signingSecret: "test-mcp-oauth-signing-secret-32b!!",
      resourceAudience: "https://mcp.clawql.test/mcp",
    })
  );
  const app = await createMcpHttpApp({
    skipSpecPreload: true,
    skipGraphqlAttach: true,
    mcpOAuthRuntime,
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };

  // Every request comes from the same connecting address, as it does through a proxy.
  // The handler answers 400 only after both limits, the host's and its own, let it in.
  const visit = async (ip: string): Promise<number> => {
    const res = await fetch(`http://127.0.0.1:${port}/oauth/revoke`, {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
      body: new URLSearchParams({}),
    });
    await res.text();
    return res.status;
  };
  const visitTimes = async (ip: string, times: number): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < times; i += 1) out.push(await visit(ip));
    return out;
  };

  try {
    expect(await visitTimes("198.51.100.7", 3)).toEqual([400, 400, 429]);
    expect(await visitTimes("198.51.100.8", 3)).toEqual([400, 400, 429]);
    expect(await visit("198.51.100.7")).toBe(429);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
