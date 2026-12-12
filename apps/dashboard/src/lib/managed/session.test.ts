import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ANTI_DEMO_EMPTY_ORG_SESSION,
  initialsFromName,
  loadManagedAuthConfigEffect,
  MOCK_MANAGED_SESSION,
  resolveManagedSessionEffect,
  resolveManagedSessionSync,
} from "./session";

describe("managed session", () => {
  const keys = [
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_SUPABASE_URL",
    "CLAWQL_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_AUTH_MOCK",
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

  it("allows mock when Supabase is not configured outside production", () => {
    const cfg = Effect.runSync(loadManagedAuthConfigEffect({ NODE_ENV: "development" }));
    expect(cfg.allowMock).toBe(true);
  });

  it("fails closed in production when Supabase is not configured and mock is off", () => {
    const cfg = Effect.runSync(
      loadManagedAuthConfigEffect({ NODE_ENV: "production", CLAWQL_MANAGED_AUTH_MOCK: "0" })
    );
    expect(cfg.allowMock).toBe(false);
  });

  it("refuses CLAWQL_MANAGED_AUTH_MOCK in cloud production (audit 8.01)", () => {
    const cfg = Effect.runSync(
      loadManagedAuthConfigEffect({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_MANAGED_AUTH_MOCK: "1",
      })
    );
    expect(cfg.allowMock).toBe(false);
  });

  it("refuses E2E harness and desktop fixture mock in production managed (V1)", () => {
    const e2e = Effect.runSync(
      loadManagedAuthConfigEffect({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_E2E_HARNESS: "1",
      })
    );
    expect(e2e.allowMock).toBe(false);

    const desk = Effect.runSync(
      loadManagedAuthConfigEffect({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_DESKTOP_MODE: "1",
        CLAWQL_DESKTOP_MANAGED_FIXTURE: "1",
        CLAWQL_MANAGED_AUTH_MOCK: "1",
      })
    );
    expect(desk.allowMock).toBe(false);
  });

  it("allows desktop managed fixture mock outside production managed", () => {
    const cfg = Effect.runSync(
      loadManagedAuthConfigEffect({
        NODE_ENV: "development",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_DESKTOP_MODE: "1",
        CLAWQL_DESKTOP_MANAGED_FIXTURE: "1",
        CLAWQL_MANAGED_AUTH_MOCK: "1",
      })
    );
    expect(cfg.allowMock).toBe(true);
  });

  it("resolves Acme fixture session in mock mode", async () => {
    const session = await Effect.runPromise(
      resolveManagedSessionEffect({ env: { CLAWQL_MANAGED_AUTH_MOCK: "1" } })
    );
    expect(session).toEqual(MOCK_MANAGED_SESSION);
    expect(session.displayName).toBe("Dana Reyes");
  });

  it("resolves empty-org anti-demo session (never Acme) under production managed", async () => {
    const env = {
      NODE_ENV: "production",
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_ANTI_DEMO_EMPTY_ORG: "1",
    };
    const session = await Effect.runPromise(resolveManagedSessionEffect({ env }));
    expect(session).toEqual(ANTI_DEMO_EMPTY_ORG_SESSION);
    expect(session.orgName).toBe("New Organization");
    expect(session.email).not.toMatch(/acme/i);
    expect(resolveManagedSessionSync({ env })).toEqual(ANTI_DEMO_EMPTY_ORG_SESSION);
  });

  it("fails closed when Supabase is configured but no token and mock is off", async () => {
    const exit = await Effect.runPromiseExit(
      resolveManagedSessionEffect({
        env: {
          NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
          NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
          CLAWQL_MANAGED_AUTH_MOCK: "0",
        },
      })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("builds initials from a display name", () => {
    expect(initialsFromName("Dana Reyes")).toBe("DR");
    expect(initialsFromName("Ava")).toBe("AV");
  });

  it("reads role and org from app_metadata only (AA1)", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: "user_1",
          email: "a@example.com",
          app_metadata: { role: "Member", org_id: "org_real", org_name: "Real Org" },
          user_metadata: {
            role: "admin",
            org_id: "org_forged",
            org_name: "Forged",
            full_name: "Ada Lovelace",
          },
        }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const session = await Effect.runPromise(
        resolveManagedSessionEffect({
          accessToken: "tok",
          env: {
            NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
            NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
            CLAWQL_MANAGED_AUTH_MOCK: "0",
          },
        })
      );
      expect(session.role).toBe("Member");
      expect(session.orgId).toBe("org_real");
      expect(session.orgName).toBe("Real Org");
      expect(session.displayName).toBe("Ada Lovelace");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("does not invent an org from CLAWQL_MANAGED_ORG_ID (BB1)", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: "user_stranger",
          email: "stranger@example.com",
          app_metadata: {},
          user_metadata: { full_name: "Stranger" },
        }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const session = await Effect.runPromise(
        resolveManagedSessionEffect({
          accessToken: "tok",
          env: {
            NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
            NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
            CLAWQL_MANAGED_AUTH_MOCK: "0",
            CLAWQL_MANAGED_ORG_ID: "org_deploy",
          },
        })
      );
      expect(session.orgId).toBe("");
      expect(session.role).toBe("Member");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
