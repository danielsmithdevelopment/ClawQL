import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assertAuthPostCsrf,
  assertManagedMutatingOrigin,
  isAllowedConsoleOrigin,
  isJsonContentType,
} from "./auth-csrf";

describe("auth-csrf", () => {
  const keys = ["CLAWQL_DASHBOARD_ALLOWED_HOSTS", "CLAWQL_DASHBOARD_PUBLIC_HOST"] as const;
  const prev: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,cloud.ontologiql.com";
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it("accepts application/json content types", () => {
    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("application/json; charset=utf-8")).toBe(true);
    expect(isJsonContentType("text/plain")).toBe(false);
    expect(isJsonContentType(null)).toBe(false);
  });

  it("allowlists console origins only", () => {
    expect(isAllowedConsoleOrigin("https://cloud.ontologiql.com")).toBe(true);
    expect(isAllowedConsoleOrigin("http://localhost:3040")).toBe(true);
    expect(isAllowedConsoleOrigin("https://evil.example")).toBe(false);
    expect(isAllowedConsoleOrigin(null)).toBe(false);
  });

  it("rejects POST without JSON content-type (login CSRF text/plain)", async () => {
    const req = new Request("https://cloud.ontologiql.com/api/auth/session", {
      method: "POST",
      headers: {
        host: "cloud.ontologiql.com",
        origin: "https://cloud.ontologiql.com",
        "content-type": "text/plain",
      },
      body: '{"accessToken":"x"}',
    });
    const denied = assertAuthPostCsrf(req);
    expect(denied).not.toBeNull();
    expect(denied!.status).toBe(415);
  });

  it("rejects POST from foreign Origin", () => {
    const req = new Request("https://cloud.ontologiql.com/api/auth/login", {
      method: "POST",
      headers: {
        host: "cloud.ontologiql.com",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: "{}",
    });
    const denied = assertAuthPostCsrf(req);
    expect(denied).not.toBeNull();
    expect(denied!.status).toBe(403);
  });

  it("allows same-origin JSON POST", () => {
    const req = new Request("https://cloud.ontologiql.com/api/auth/login", {
      method: "POST",
      headers: {
        host: "cloud.ontologiql.com",
        origin: "https://cloud.ontologiql.com",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(assertAuthPostCsrf(req)).toBeNull();
  });

  it("managed mutating cookie POST rejects sibling-subdomain Origin (SEC-03)", () => {
    const req = new Request("https://cloud.ontologiql.com/api/managed/memory", {
      method: "POST",
      headers: {
        host: "cloud.ontologiql.com",
        origin: "https://docs.clawql.com",
        "content-type": "multipart/form-data; boundary=x",
      },
      body: "--x--",
    });
    const denied = assertManagedMutatingOrigin(req);
    expect(denied).not.toBeNull();
    expect(denied!.status).toBe(403);
  });

  it("managed mutating Bearer POST may omit Origin", () => {
    const req = new Request("https://cloud.ontologiql.com/api/managed/team", {
      method: "POST",
      headers: {
        host: "cloud.ontologiql.com",
        authorization: "Bearer cqk_test_token_value",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(assertManagedMutatingOrigin(req)).toBeNull();
  });

  it("managed mutating cookie POST allows console Origin", () => {
    const req = new Request("https://cloud.ontologiql.com/api/managed/connections", {
      method: "POST",
      headers: {
        host: "cloud.ontologiql.com",
        origin: "https://cloud.ontologiql.com",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(assertManagedMutatingOrigin(req)).toBeNull();
  });
});
