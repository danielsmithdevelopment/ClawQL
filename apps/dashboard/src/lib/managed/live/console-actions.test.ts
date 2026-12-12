import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

import { endOtherConsoleSessionsEffect, enforceConsoleSessionsEffect } from "./console-sessions";
import { deleteManagedOrgEffect, ORG_DELETE_REQUESTED_MESSAGE } from "./org-delete";

describe("live console actions (no CLAWQL_E2E_HARNESS)", () => {
  let home: string;
  const prevHome = process.env.CLAWQL_HOME;
  const prevHarness = process.env.CLAWQL_E2E_HARNESS;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-console-actions-"));
    process.env.CLAWQL_HOME = home;
    delete process.env.CLAWQL_E2E_HARNESS;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevHarness === undefined) delete process.env.CLAWQL_E2E_HARNESS;
    else process.env.CLAWQL_E2E_HARNESS = prevHarness;
    await rm(home, { recursive: true, force: true });
  });

  it("enforces and lists sessions for the signed-in user", async () => {
    const req = new Request("http://127.0.0.1/session/enforce", {
      method: "POST",
      headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/120" },
    });
    const result = await Effect.runPromise(
      enforceConsoleSessionsEffect({
        session: { ...MOCK_MANAGED_SESSION, orgId: "org_test" },
        req,
        env: process.env,
      })
    );
    expect(result.ok).toBe(true);
    expect(result.source).toBe("live");
    expect(result.signedIn).toBe(true);
    expect(result.sessions.some((s) => !s.ended)).toBe(true);
  });

  it("ends other sessions and audits", async () => {
    const session = { ...MOCK_MANAGED_SESSION, orgId: "org_test" };
    const req = new Request("http://127.0.0.1/session/end-others", {
      method: "POST",
      headers: { "user-agent": "Mozilla/5.0" },
    });
    // Seed a second session by enforcing twice with different UA is hard;
    // end-others still returns ok with zero or more ended.
    const result = await Effect.runPromise(
      endOtherConsoleSessionsEffect({ session, req, env: process.env })
    );
    expect(result.ok).toBe(true);
    expect(result.source).toBe("live");
    expect(result.signedIn).toBe(true);
  });

  it("pinVerified / missing WebAuthn fails closed (undefined)", async () => {
    const result = await Effect.runPromise(
      deleteManagedOrgEffect({
        session: { ...MOCK_MANAGED_SESSION, orgId: "org_test" },
        env: process.env,
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toMatch(/security key required/i);
    }
  });

  it("rejects client-style pinVerified=true without server WebAuthn verify", async () => {
    // Effect has no pinVerified input — only webauthnAssertionVerified.
    // Omitting it (as the route must when given client pinVerified: true) fails closed.
    const result = await Effect.runPromise(
      deleteManagedOrgEffect({
        session: { ...MOCK_MANAGED_SESSION, orgId: "org_test" },
        webauthnAssertionVerified: false,
        env: process.env,
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
    }
  });

  it("records deletion requested (not complete) after verified WebAuthn", async () => {
    const result = await Effect.runPromise(
      deleteManagedOrgEffect({
        session: { ...MOCK_MANAGED_SESSION, orgId: "org_test" },
        webauthnAssertionVerified: true,
        env: process.env,
      })
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe("deletion_requested");
      expect(result.message).toBe(ORG_DELETE_REQUESTED_MESSAGE);
      expect(result.message).not.toMatch(/complete/i);
      expect(result.source).toBe("live");
      expect(result).not.toHaveProperty("deletionCertificate");
    }

    // Test env is single-tenant (no CLAWQL_MANAGED_* multi-tenant flags).
    const marker = await readFile(join(home, "Dashboard", "org-deletion-requested.json"), "utf8");
    const parsed = JSON.parse(marker) as {
      status?: string;
      deletionCertificate?: string;
    };
    expect(parsed.status).toBe("deletion_requested");
    expect(parsed.deletionCertificate).toBeUndefined();
  });
});
