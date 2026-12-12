import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { managedUiSessionGate } from "./session-gate";

describe("managedUiSessionGate", () => {
  const keys = [
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_SUPABASE_URL",
    "CLAWQL_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_E2E_HARNESS",
    "NODE_ENV",
  ] as const;
  const prev: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it("does not gate self-hosted console", () => {
    const d = managedUiSessionGate({
      pathname: "/profile",
      method: "GET",
      cookieHeader: null,
      env: { NODE_ENV: "production", CLAWQL_CONSOLE_SURFACE: "self-hosted" },
    });
    expect(d).toEqual({ action: "next" });
  });

  it("allows auth public paths without a cookie", () => {
    const d = managedUiSessionGate({
      pathname: "/login",
      method: "GET",
      cookieHeader: null,
      env: {
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
      },
    });
    expect(d).toEqual({ action: "next" });
  });

  it("redirects managed UI to /login when mock is off and no cookie", () => {
    const d = managedUiSessionGate({
      pathname: "/profile",
      method: "GET",
      cookieHeader: null,
      search: "",
      env: {
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
      },
    });
    expect(d).toEqual({ action: "redirect", loginPath: "/login?next=%2Fprofile" });
  });

  it("passes through when access token cookie is present", () => {
    const d = managedUiSessionGate({
      pathname: "/review",
      method: "GET",
      cookieHeader: "clawql-supabase-access-token=eyJhbGciOiJIUzI1NiJ9.e30.sig",
      env: {
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
      },
    });
    expect(d).toEqual({ action: "next" });
  });

  it("skips gate when mock auth is allowed (E2E / local)", () => {
    const d = managedUiSessionGate({
      pathname: "/profile",
      method: "GET",
      cookieHeader: null,
      env: {
        NODE_ENV: "development",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_E2E_HARNESS: "1",
      },
    });
    expect(d).toEqual({ action: "next" });
  });
});
