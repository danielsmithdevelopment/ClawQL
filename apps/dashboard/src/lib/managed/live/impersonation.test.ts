import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stateDatabaseUrl } from "clawql-core";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  breakAuditLog,
  readAuditLogText,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";
import {
  canImpersonate,
  getActiveImpersonationEffect,
  listDurableImpersonationAuditEffect,
  listSupportAuditRuntimeEffect,
  resetImpersonationForTestsEffect,
  resolveImpersonationAuditJsonlPathEffect,
  startImpersonationEffect,
  stopImpersonationEffect,
} from "./impersonation";

const fixtureEnv: NodeJS.ProcessEnv = {
  ...process.env,
  CLAWQL_MANAGED_DATA_SOURCE: "fixture",
  NODE_ENV: "test",
};

describe("support impersonation", () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Effect.runPromise(resetImpersonationForTestsEffect());
    for (const t of temps.splice(0)) {
      rmSync(t, { recursive: true, force: true });
    }
  });

  it("allows owner/admin roles only", () => {
    expect(canImpersonate("Org admin")).toBe(true);
    expect(canImpersonate("Admin")).toBe(true);
    expect(canImpersonate("Owner")).toBe(true);
    expect(canImpersonate("Member")).toBe(false);
    expect(canImpersonate("Auditor")).toBe(false);
    expect(canImpersonate("Billing admin")).toBe(false);
  });

  it("starts and stops with audit entries", async () => {
    const started = await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: "priya",
        targetEmail: "priya@acme.example",
        targetDisplayName: "Priya Shah",
        reason: "Support ticket ST-1001 — cannot see review queue",
        env: fixtureEnv,
      })
    );
    expect(started.targetEmail).toBe("priya@acme.example");
    expect(started.targetUserId).toBe("priya");

    const active = await Effect.runPromise(
      getActiveImpersonationEffect(MOCK_MANAGED_SESSION.userId)
    );
    expect(active?.id).toBe(started.id);

    const audit = await Effect.runPromise(
      listSupportAuditRuntimeEffect(MOCK_MANAGED_SESSION.orgId)
    );
    expect(audit[0]?.action).toContain("support.impersonation.start");
    expect(audit[0]?.orgId).toBe(MOCK_MANAGED_SESSION.orgId);
    const other = await Effect.runPromise(listSupportAuditRuntimeEffect("org_other"));
    expect(other).toHaveLength(0);

    const stopped = await Effect.runPromise(
      stopImpersonationEffect({
        actorUserId: MOCK_MANAGED_SESSION.userId,
        actorEmail: MOCK_MANAGED_SESSION.email,
        env: fixtureEnv,
      })
    );
    expect(stopped?.ended.endedAt).toBeTruthy();
    expect(stopped?.auditWritten).toBe(true);
    const after = await Effect.runPromise(
      getActiveImpersonationEffect(MOCK_MANAGED_SESSION.userId)
    );
    expect(after).toBeNull();
  });

  it("rejects short reasons and self-impersonation", async () => {
    const short = await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: "priya",
        targetEmail: "priya@acme.example",
        targetDisplayName: "Priya",
        reason: "short",
        env: fixtureEnv,
      }).pipe(Effect.flip)
    );
    expect(short._tag).toBe("BadRequest");

    const self = await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: MOCK_MANAGED_SESSION.userId,
        targetEmail: MOCK_MANAGED_SESSION.email,
        targetDisplayName: MOCK_MANAGED_SESSION.displayName,
        reason: "Long enough reason text here",
        env: fixtureEnv,
      }).pipe(Effect.flip)
    );
    expect(self._tag).toBe("BadRequest");
  });

  it("rejects a target that is not on the session org team roster", async () => {
    const foreign = await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: "victim_org_b",
        targetEmail: "victim@orgb.example",
        targetDisplayName: "Victim",
        reason: "Trying to stamp foreign email into our audit log",
        env: fixtureEnv,
      }).pipe(Effect.flip)
    );
    expect(foreign._tag).toBe("BadRequest");
    expect(foreign.message).toMatch(/not a member of this organization/i);
  });

  it("rejects mismatched target id and email for the same org", async () => {
    const mismatch = await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: "priya",
        targetEmail: "dana@acme.example",
        targetDisplayName: "Spoof",
        reason: "Mismatched id and email should be refused",
        env: fixtureEnv,
      }).pipe(Effect.flip)
    );
    expect(mismatch._tag).toBe("BadRequest");
    expect(mismatch.message).toMatch(/do not match/i);
  });

  it("writes durable JSONL under orgs/<orgId>/ in multi-tenant mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-impersonation-org-"));
    temps.push(home);
    const env: NodeJS.ProcessEnv = {
      ...fixtureEnv,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };

    const expected = await Effect.runPromise(
      resolveImpersonationAuditJsonlPathEffect({
        orgId: MOCK_MANAGED_SESSION.orgId,
        env,
      })
    );
    expect(expected).toBe(
      join(home, "orgs", MOCK_MANAGED_SESSION.orgId, "support-impersonation-audit.jsonl")
    );

    await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: "priya",
        targetEmail: "priya@acme.example",
        targetDisplayName: "Priya Shah",
        reason: "Org-scoped durable audit path check",
        env,
      })
    );

    const raw = await readAuditLogText({ path: expected, orgId: MOCK_MANAGED_SESSION.orgId, env });
    // The shared Postgres log names the event by its action.
    expect(raw).toContain(
      stateDatabaseUrl(env) ? "support.impersonation.start" : "SUPPORT_IMPERSONATION_START"
    );
    expect(raw).toContain(MOCK_MANAGED_SESSION.orgId);
    expect(raw).toContain('"cryptoVersion":"v1"');
    // T35-5: target email is encrypted on disk, not stored in plaintext.
    expect(raw).not.toContain("priya@acme.example");
    const decrypted = await Effect.runPromise(
      listDurableImpersonationAuditEffect({ orgId: MOCK_MANAGED_SESSION.orgId, env })
    );
    expect(decrypted.some((r) => r.targetEmail === "priya@acme.example")).toBe(true);
  });

  it("fails closed when durable audit append fails on start (no active session)", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-impersonation-fail-"));
    temps.push(home);
    const env: NodeJS.ProcessEnv = {
      ...fixtureEnv,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };

    const jsonlPath = await Effect.runPromise(
      resolveImpersonationAuditJsonlPathEffect({
        orgId: MOCK_MANAGED_SESSION.orgId,
        env,
      })
    );
    await breakAuditLog({ path: jsonlPath, orgId: MOCK_MANAGED_SESSION.orgId, env });

    const failed = await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: "priya",
        targetEmail: "priya@acme.example",
        targetDisplayName: "Priya Shah",
        reason: "Must refuse when durable audit cannot be written",
        env,
      }).pipe(Effect.flip)
    );
    expect(failed._tag).toBe("AuditWriteFailed");

    const active = await Effect.runPromise(
      getActiveImpersonationEffect(MOCK_MANAGED_SESSION.userId, {
        orgId: MOCK_MANAGED_SESSION.orgId,
        env,
      })
    );
    expect(active).toBeNull();
  });

  it("still clears the session when durable stop audit fails", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-impersonation-stop-fail-"));
    temps.push(home);
    const env: NodeJS.ProcessEnv = {
      ...fixtureEnv,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };

    await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: "priya",
        targetEmail: "priya@acme.example",
        targetDisplayName: "Priya Shah",
        reason: "Start ok then break the audit path before stop",
        env,
      })
    );

    const jsonlPath = await Effect.runPromise(
      resolveImpersonationAuditJsonlPathEffect({
        orgId: MOCK_MANAGED_SESSION.orgId,
        env,
      })
    );
    await breakAuditLog({ path: jsonlPath, orgId: MOCK_MANAGED_SESSION.orgId, env });

    const stopped = await Effect.runPromise(
      stopImpersonationEffect({
        actorUserId: MOCK_MANAGED_SESSION.userId,
        actorEmail: MOCK_MANAGED_SESSION.email,
        orgId: MOCK_MANAGED_SESSION.orgId,
        env,
      })
    );
    expect(stopped?.ended.endedAt).toBeTruthy();
    expect(stopped?.auditWritten).toBe(false);
    expect(stopped?.auditError).toBeTruthy();

    const active = await Effect.runPromise(
      getActiveImpersonationEffect(MOCK_MANAGED_SESSION.userId, {
        orgId: MOCK_MANAGED_SESSION.orgId,
        env,
      })
    );
    expect(active).toBeNull();
  });

  it("supports orgId/env options on active lookup, stop, and durable audit listing in file mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-impersonation-opts-"));
    temps.push(home);
    const env: NodeJS.ProcessEnv = {
      ...fixtureEnv,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };

    const started = await Effect.runPromise(
      startImpersonationEffect({
        actor: MOCK_MANAGED_SESSION,
        targetUserId: "priya",
        targetEmail: "priya@acme.example",
        targetDisplayName: "Priya Shah",
        reason: "Checking orgId and env option forwarding",
        env,
      })
    );

    const active = await Effect.runPromise(
      getActiveImpersonationEffect(MOCK_MANAGED_SESSION.userId, {
        orgId: MOCK_MANAGED_SESSION.orgId,
        env,
      })
    );
    expect(active?.id).toBe(started.id);

    const stopped = await Effect.runPromise(
      stopImpersonationEffect({
        actorUserId: MOCK_MANAGED_SESSION.userId,
        actorEmail: MOCK_MANAGED_SESSION.email,
        orgId: MOCK_MANAGED_SESSION.orgId,
        env,
      })
    );
    expect(stopped?.ended.id).toBe(started.id);

    const durable = await Effect.runPromise(
      listDurableImpersonationAuditEffect({ orgId: MOCK_MANAGED_SESSION.orgId, env })
    );
    expect(durable.map((row) => row.type)).toEqual([
      "SUPPORT_IMPERSONATION_START",
      "SUPPORT_IMPERSONATION_STOP",
    ]);
  });
});
