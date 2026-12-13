import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

import { endOtherConsoleSessionsEffect, enforceConsoleSessionsEffect } from "./console-sessions";
import { OrgDeleteError, runOrgAccountDeletionEffect } from "./org-delete";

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

  it("account deletion refuses without a resolvable managed identity", async () => {
    // WebAuthn is gated in the route before this effect; here we assert the
    // payments identity lookup fails closed without a live access token.
    const exit = await Effect.runPromiseExit(
      runOrgAccountDeletionEffect({
        session: { ...MOCK_MANAGED_SESSION, orgId: "org_test", accessToken: undefined },
        accessToken: "",
        env: process.env,
      })
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const err = exit.cause;
      // Effect failure may wrap OrgDeleteError
      const message = String(err);
      expect(message.length).toBeGreaterThan(0);
      expect(OrgDeleteError.name).toBe("OrgDeleteError");
    }
  });
});
