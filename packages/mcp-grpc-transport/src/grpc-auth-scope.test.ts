import { describe, expect, it } from "vitest";
import { grpcAuthContextFromAuthorizeResult } from "./server.js";

describe("grpcAuthContextFromAuthorizeResult (T2)", () => {
  it("maps explicit scopes", () => {
    expect(
      grpcAuthContextFromAuthorizeResult({ ok: true, sub: "u", scope: ["search", "memory"] })
        .atrScopeTokens
    ).toEqual(["search", "memory"]);
  });

  it("maps star scope", () => {
    expect(
      grpcAuthContextFromAuthorizeResult({ ok: true, sub: "u", scope: ["*"] }).atrScopeTokens
    ).toEqual(["*"]);
  });

  it("denies empty scope list", () => {
    expect(
      grpcAuthContextFromAuthorizeResult({ ok: true, sub: "u", scope: [] }).atrScopeTokens
    ).toEqual([]);
  });

  it("denies authenticated principal with missing scope (HTTP parity)", () => {
    expect(grpcAuthContextFromAuthorizeResult({ ok: true, sub: "u" }).atrScopeTokens).toEqual([]);
    expect(grpcAuthContextFromAuthorizeResult({ ok: true, tenantId: "t1" }).atrScopeTokens).toEqual(
      []
    );
  });

  it("leaves boolean-true auth unscoped for tests", () => {
    expect(grpcAuthContextFromAuthorizeResult({ ok: true }).atrScopeTokens).toBeUndefined();
  });

  it("propagates sub and tenantId for ALS / D6 G4", () => {
    const ctx = grpcAuthContextFromAuthorizeResult({
      ok: true,
      sub: "agent-s",
      tenantId: "tenant-t",
      scope: ["execute"],
    });
    expect(ctx.sub).toBe("agent-s");
    expect(ctx.agentId).toBe("agent-s");
    expect(ctx.tenantId).toBe("tenant-t");
    expect(ctx.sessionId).toBe("grpc:agent-s");
  });
});
