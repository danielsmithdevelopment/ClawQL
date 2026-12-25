import { describe, expect, it } from "vitest";

import { originFromRequest, refuseHostedPasskeyHost, rpIdFromRequest } from "./approve-webauthn";

function req(host: string, proto = "https"): Request {
  return new Request(`https://${host}/api/managed/security-keys`, {
    headers: { host, "x-forwarded-proto": proto },
  });
}

describe("passkey host binding", () => {
  const hosted = {
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
    CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
  };

  it("takes rpId and origin from settings on the right host", () => {
    const request = req("cloud.ontologiql.com");
    expect(refuseHostedPasskeyHost(request, hosted)).toBeNull();
    expect(rpIdFromRequest(request, hosted)).toBe("cloud.ontologiql.com");
    expect(originFromRequest(request, hosted)).toBe("https://cloud.ontologiql.com");
  });

  it("refuses a passkey request with a forged Host header", () => {
    const request = req("evil.example");
    const refused = refuseHostedPasskeyHost(request, hosted);
    expect(refused).not.toBeNull();
    expect(refused?.status).toBe(403);
    expect(rpIdFromRequest(request, hosted)).toBe("cloud.ontologiql.com");
    expect(originFromRequest(request, hosted)).toBe("https://cloud.ontologiql.com");
  });

  it("keeps single-tenant Host behavior", () => {
    const request = req("localhost:3040", "http");
    expect(refuseHostedPasskeyHost(request, {})).toBeNull();
    expect(rpIdFromRequest(request, {})).toBe("localhost");
    expect(originFromRequest(request, {})).toBe("http://localhost:3040");
  });
});
