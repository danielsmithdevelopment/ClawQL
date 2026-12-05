/**
 * P10 seed 50d798f0d — MCP tenant session partition.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runWithMcpRequestContext, tenantScopedSessionId } from "./mcp-request-context.js";

describe("tenantScopedSessionId (S4 / P10 50d798f0d)", () => {
  it("returns undefined without a session", () => {
    expect(tenantScopedSessionId(undefined)).toBeUndefined();
    expect(tenantScopedSessionId({ tenantId: "acme" })).toBeUndefined();
  });

  it("namespaces session id with tenant when both are set", () => {
    expect(tenantScopedSessionId({ sessionId: "s1", tenantId: "acme" })).toBe("acme::s1");
    expect(tenantScopedSessionId({ sessionId: "s1" })).toBe("s1");
  });

  it("is readable from ALS during a request", () => {
    const scoped = runWithMcpRequestContext({ sessionId: "s", tenantId: "t" }, () =>
      tenantScopedSessionId({ sessionId: "s", tenantId: "t" })
    );
    expect(scoped).toBe("t::s");
  });

  it("same sessionId under different tenants never collides", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9_-]{2,16}$/),
        fc.stringMatching(/^[a-z0-9_-]{2,12}$/),
        fc.stringMatching(/^[a-z0-9_-]{2,12}$/),
        (sessionId, tenantA, tenantB) => {
          fc.pre(tenantA !== tenantB);
          const a = tenantScopedSessionId({ sessionId, tenantId: tenantA });
          const b = tenantScopedSessionId({ sessionId, tenantId: tenantB });
          expect(a).toBe(`${tenantA}::${sessionId}`);
          expect(b).toBe(`${tenantB}::${sessionId}`);
          expect(a).not.toBe(b);
        }
      ),
      { numRuns: 40 }
    );
  });
});
