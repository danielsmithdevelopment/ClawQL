import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  readState,
  seedState,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { DEVICE_SESSION_COOKIE } from "./console-sessions";
import {
  assertConsoleDeviceSessionNotRevokedEffect,
  endOtherConsoleSessionsEffect,
  endSingleConsoleSessionEffect,
  enforceConsoleSessionsEffect,
  loadOrInitConsoleSessionsEffect,
} from "./console-sessions";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

function mintJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

function supabaseSession(overrides: Partial<ManagedSession> = {}): ManagedSession {
  return {
    mode: "supabase",
    userId: "user_test",
    email: "dana@example.com",
    displayName: "Dana Reyes",
    role: "Org admin",
    initials: "DR",
    orgId: "org_test",
    orgName: "Test Org",
    planLabel: "Pro",
    accessToken: mintJwt({
      sub: "user_test",
      session_id: "sb_sess_current",
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
    ...overrides,
  };
}

describe("console device sessions + revocation", () => {
  let home: string;
  const prevHome = process.env.CLAWQL_HOME;
  const prevHarness = process.env.CLAWQL_E2E_HARNESS;
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-console-sessions-"));
    process.env.CLAWQL_HOME = home;
    delete process.env.CLAWQL_E2E_HARNESS;
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 204 })
    ) as unknown as typeof fetch;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevHarness === undefined) delete process.env.CLAWQL_E2E_HARNESS;
    else process.env.CLAWQL_E2E_HARNESS = prevHarness;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    await rm(home, { recursive: true, force: true });
  });

  it("tracks distinct devices via cookie and lists lastActiveAt", async () => {
    const session = supabaseSession();
    const first = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({
        session,
        req: new Request("http://127.0.0.1/session", {
          headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/120" },
        }),
        env: process.env,
      })
    );

    const secondToken = mintJwt({
      sub: "user_test",
      session_id: "sb_sess_other",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const second = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({
        session: { ...session, accessToken: secondToken },
        req: new Request("http://127.0.0.1/session", {
          headers: {
            "user-agent": "Mozilla/5.0 (iPhone)",
            cookie: `${DEVICE_SESSION_COOKIE}=fresh-other`,
          },
        }),
        env: process.env,
      })
    );

    expect(second.currentId).not.toBe(first.currentId);
    expect(second.store.sessions.filter((s) => !s.ended).length).toBeGreaterThanOrEqual(2);
    expect(second.store.sessions.every((s) => Boolean(s.lastActiveAt))).toBe(true);
  });

  it("end-others marks remotes ended, calls Supabase scope=others, and 401s the ended device", async () => {
    const session = supabaseSession();
    const a = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({
        session,
        req: new Request("http://127.0.0.1/session", {
          headers: { "user-agent": "Mozilla/5.0 (Macintosh)" },
        }),
        env: process.env,
      })
    );

    const otherToken = mintJwt({
      sub: "user_test",
      session_id: "sb_sess_other",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const b = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({
        session: { ...session, accessToken: otherToken },
        req: new Request("http://127.0.0.1/session", {
          headers: {
            "user-agent": "Mozilla/5.0 (Windows)",
            // No matching cookie → new row keyed by supabase session_id
          },
        }),
        env: process.env,
      })
    );
    expect(b.currentId).not.toBe(a.currentId);

    const end = await Effect.runPromise(
      endOtherConsoleSessionsEffect({
        session,
        req: new Request("http://127.0.0.1/session/end-others", {
          headers: {
            "user-agent": "Mozilla/5.0 (Macintosh)",
            cookie: `${DEVICE_SESSION_COOKIE}=${a.currentId}`,
          },
        }),
        env: process.env,
      })
    );
    expect(end.ended).toBeGreaterThanOrEqual(1);
    expect(end.sessions.some((s) => s.id === b.currentId && s.ended)).toBe(true);

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://proj.supabase.co/auth/v1/logout?scope=others",
      expect.objectContaining({ method: "POST" })
    );

    const revoked = await Effect.runPromiseExit(
      assertConsoleDeviceSessionNotRevokedEffect({
        session: { ...session, accessToken: otherToken },
        req: new Request("http://127.0.0.1/api/managed/settings", {
          headers: { cookie: `${DEVICE_SESSION_COOKIE}=${b.currentId}` },
        }),
        env: process.env,
      })
    );
    expect(revoked._tag).toBe("Failure");
  });

  it("does not 401 the current JWT when an older ended row shares its session_id", async () => {
    const session = supabaseSession();
    const first = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({
        session,
        req: new Request("http://127.0.0.1/session"),
        env: process.env,
      })
    );
    const storePath = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId: "org_test",
        segments: ["Dashboard", "console-sessions", "user_test.json"],
        env: process.env,
      })
    );
    const raw = await readState<{
      sessions: Array<{ id: string; ended: boolean; supabaseSessionId?: string }>;
    }>(storePath);
    raw.sessions.unshift({
      ...raw.sessions[0],
      id: "sess_ended_sibling",
      ended: true,
    });
    await seedState(storePath, raw);

    const stillOk = await Effect.runPromiseExit(
      assertConsoleDeviceSessionNotRevokedEffect({
        session,
        req: new Request("http://127.0.0.1/api/managed/settings"),
        env: process.env,
      })
    );
    expect(stillOk._tag).toBe("Success");
    expect(first.currentId).toBeTruthy();
  });

  it("end-one ends the target (and other remotes) and audits", async () => {
    const session = supabaseSession();
    const a = await Effect.runPromise(
      enforceConsoleSessionsEffect({
        session,
        req: new Request("http://127.0.0.1/session/enforce", {
          headers: { "user-agent": "Mozilla/5.0 (Macintosh)" },
        }),
        env: process.env,
      })
    );

    const otherToken = mintJwt({
      sub: "user_test",
      session_id: "sb_sess_phone",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const phone = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({
        session: { ...session, accessToken: otherToken },
        req: new Request("http://127.0.0.1/session", {
          headers: { "user-agent": "Mozilla/5.0 (iPhone)" },
        }),
        env: process.env,
      })
    );

    const result = await Effect.runPromise(
      endSingleConsoleSessionEffect({
        session,
        sessionId: phone.currentId,
        req: new Request("http://127.0.0.1/session/end", {
          method: "POST",
          headers: {
            "user-agent": "Mozilla/5.0 (Macintosh)",
            cookie: `${DEVICE_SESSION_COOKIE}=${a.currentId}`,
          },
        }),
        env: process.env,
      })
    );
    expect(result.ended).toBe(true);
    expect(result.sessions.find((s) => s.id === phone.currentId)?.ended).toBe(true);

    const gate = await Effect.runPromiseExit(
      assertConsoleDeviceSessionNotRevokedEffect({
        session: { ...session, accessToken: otherToken },
        req: new Request("http://127.0.0.1/api/managed/team", {
          headers: { cookie: `${DEVICE_SESSION_COOKIE}=${phone.currentId}` },
        }),
        env: process.env,
      })
    );
    expect(gate._tag).toBe("Failure");
  });
});
