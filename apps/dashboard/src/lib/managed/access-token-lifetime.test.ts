import { describe, expect, it } from "vitest";

import { accessTokenLifetimeFromJwt, decodeJwtPayload } from "./access-token-lifetime";

function mintJwt(claims: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${hdr}.${payload}.sig`;
}

describe("access-token-lifetime", () => {
  it("decodes JWT payload", () => {
    const token = mintJwt({ sub: "u1", exp: 1_700_000_000 });
    expect(decodeJwtPayload(token)).toEqual({ sub: "u1", exp: 1_700_000_000 });
  });

  it("caps maxAge at remaining exp (not attacker-supplied)", () => {
    const now = 1_700_000_000;
    const token = mintJwt({ exp: now + 120 });
    const life = accessTokenLifetimeFromJwt(token, now, 3600);
    expect(life).toEqual({ ok: true, exp: now + 120, maxAgeSec: 120 });
  });

  it("rejects expired tokens", () => {
    const now = 1_700_000_000;
    const token = mintJwt({ exp: now - 1 });
    expect(accessTokenLifetimeFromJwt(token, now).ok).toBe(false);
  });

  it("rejects missing exp", () => {
    const token = mintJwt({ sub: "u1" });
    expect(accessTokenLifetimeFromJwt(token).ok).toBe(false);
  });
});
