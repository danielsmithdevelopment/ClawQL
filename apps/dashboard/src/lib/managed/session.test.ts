import { Cause, Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EMPTY_ORG_SESSION } from "./anti-demo-fixture-strings";
import {
  initialsFromName,
  loadManagedAuthConfigEffect,
  ManagedSessionError,
  MOCK_MANAGED_SESSION,
  resolveManagedLayoutSession,
  resolveManagedSession,
  resolveManagedSessionEffect,
  resolveManagedSessionSync,
} from "./session";

function managedFailureReason(
  exit: Exit.Exit<unknown, ManagedSessionError>
): string | undefined {
  if (!Exit.isFailure(exit)) return undefined;
  const opt = Cause.findErrorOption(exit.cause);
  return opt._tag === "Some" ? opt.value.reason : undefined;
}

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

  it("resolves empty-org via fake Supabase + access token (no CLAWQL_ANTI_DEMO_EMPTY_ORG bypass)", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: EMPTY_ORG_SESSION.userId,
          email: EMPTY_ORG_SESSION.email,
          app_metadata: {
            role: EMPTY_ORG_SESSION.role,
            org_id: EMPTY_ORG_SESSION.orgId,
            org_name: EMPTY_ORG_SESSION.orgName,
            plan_label: EMPTY_ORG_SESSION.planLabel,
          },
          user_metadata: { full_name: EMPTY_ORG_SESSION.displayName },
        }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const env = {
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:3099",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "anti-demo-anon",
      };
      // Product bypass must not exist — identity comes from stub + cookie/token only.
      expect(env).not.toHaveProperty("CLAWQL_ANTI_DEMO_EMPTY_ORG");

      const session = await resolveManagedSession({
        accessToken: "anti-demo-empty-org-token",
        env,
      });
      expect(session.mode).toBe("supabase");
      expect(session.orgName).toBe("New Organization");
      expect(session.email).toBe("owner@neworg.test");
      expect(session.email).not.toMatch(/acme/i);
      expect(session.userId).toBe(EMPTY_ORG_SESSION.userId);
      expect(session.orgId).toBe(EMPTY_ORG_SESSION.orgId);
    } finally {
      globalThis.fetch = prevFetch;
    }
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
    expect(Exit.isFailure(exit)).toBe(true);
    expect(managedFailureReason(exit)).toBe("Authentication required");
  });

  it("reserves Supabase-required for token present without config", async () => {
    const exit = await Effect.runPromiseExit(
      resolveManagedSessionEffect({
        accessToken: "tok",
        env: {
          NODE_ENV: "production",
          CLAWQL_CONSOLE_SURFACE: "managed",
          CLAWQL_MANAGED_AUTH_MOCK: "0",
        },
      })
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(managedFailureReason(exit)).toMatch(/Supabase Auth is required/);
  });

  it("layout path: prod managed, no supabase, no cookie → unauthenticated (no throw)", async () => {
    const result = await resolveManagedLayoutSession({
      accessToken: null,
      env: {
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
      },
    });
    expect(result).toEqual({ kind: "unauthenticated" });
    // Sync resolve still dies if called; layout must use the layout helper instead.
    expect(() =>
      resolveManagedSessionSync({
        accessToken: null,
        env: {
          NODE_ENV: "production",
          CLAWQL_CONSOLE_SURFACE: "managed",
        },
      })
    ).toThrow(/Authentication required/);
  });

  it("layout path: access token + Supabase URL uses async fetch (no AsyncFiberError)", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: "user_empty",
          email: "empty@example.com",
          app_metadata: {
            role: "Org admin",
            org_id: "org_empty_anti_demo",
            org_name: "Empty Org",
          },
          user_metadata: { full_name: "Empty Org Admin" },
        }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const result = await resolveManagedLayoutSession({
        accessToken: "anti-demo-tok",
        env: {
          NODE_ENV: "production",
          CLAWQL_CONSOLE_SURFACE: "managed",
          NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:3099",
          NEXT_PUBLIC_SUPABASE_ANON_KEY: "anti-demo-anon",
          CLAWQL_MANAGED_AUTH_MOCK: "0",
        },
      });
      expect(result.kind).toBe("session");
      if (result.kind === "session") {
        expect(result.session.orgId).toBe("org_empty_anti_demo");
        expect(result.session.orgName).toBe("Empty Org");
        expect(result.session.mode).toBe("supabase");
      }
    } finally {
      globalThis.fetch = prevFetch;
    }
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
