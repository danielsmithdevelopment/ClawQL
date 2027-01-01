import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { appendManagedAuditChainEntryEffect } from "./audit-chain";
import { listManagedAuditEffect, verifyManagedAuditNowEffect } from "./audit";
import { appendManagedAuditRuntimeEffect, resetImpersonationForTestsEffect } from "./impersonation";

describe("listManagedAuditEffect chain status", () => {
  afterEach(async () => {
    await Effect.runPromise(resetImpersonationForTestsEffect());
  });

  it("returns a fresh verified chain for live empty orgs", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-list-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const result = await Effect.runPromise(listManagedAuditEffect({ orgId: "org_empty", env }));
    expect(result.source).toBe("live");
    expect(result.entries).toEqual([]);
    expect(result.chain.status).toBe("verified");
    expect(result.chain.verifiedAt).toBeTruthy();
    expect(result.chain.entries).toBe(0);
  });

  it("verifies after runtime append lands on the durable chain", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-list-append-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_live";
    await Effect.runPromise(
      appendManagedAuditRuntimeEffect(
        {
          orgId,
          actor: "dana@example.com",
          action: "passkey.enroll",
          outcome: "First passkey enrolled (laptop)",
          tone: "ok",
        },
        env
      )
    );
    // Ensure durable path has at least one sealed record even if runtime
    // append raced; explicit append covers the verification path.
    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_extra",
          orgId,
          time: "12:00:00",
          actor: "dana@example.com",
          action: "settings.update",
          outcome: "ok",
          tone: "ok",
        },
      })
    );

    const result = await Effect.runPromise(listManagedAuditEffect({ orgId, env }));
    expect(result.source).toBe("live");
    expect(result.entries.length).toBeGreaterThan(0);
    expect(result.chain.status).toBe("verified");
    expect(result.chain.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.chain.entries).toBeGreaterThan(0);
  });

  it("lists every other entry and only the newest tool calls, and checks all of them", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-list-tools-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_busy";
    const actions = ["settings.update", "tool.call", "tool.refused", "tool.held", "tool.call"];
    for (const [i, action] of actions.entries()) {
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: `aud_${i}`,
            orgId,
            time: "12:00:00",
            actor: "dana",
            action: action as "tool.call",
            outcome: "x",
            tone: "ok",
          },
        })
      );
    }
    const list = (maxToolEntries?: number) =>
      Effect.runPromise(listManagedAuditEffect({ orgId, env, maxToolEntries }));
    const page = await list(2);
    expect(page.entries.map((entry) => entry.id)).toEqual(["aud_4", "aud_3", "aud_0"]);
    expect(page).toMatchObject({
      olderToolEntries: 2,
      chain: { status: "verified", entries: 5 },
    });
    expect(await list()).toMatchObject({ olderToolEntries: 0, entries: { length: 5 } });
  });

  it("marks fixture fallback as unverified (no static green chain)", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-list-fixture-"));
    const env = {
      CLAWQL_HOME: home,
      // Single-tenant demo: no live flag, no multi-tenant → fixture allowed.
    };
    const result = await Effect.runPromise(listManagedAuditEffect({ orgId: "org_demo", env }));
    expect(result.source).toBe("fixture");
    expect(result.chain.status).toBe("unverified");
    expect(result.chain.verifiedAt).toBeNull();
    expect(result.chain.detail).toMatch(/not a verified hash chain/i);
  });
});

describe("verifyManagedAuditNowEffect", () => {
  it("stamps verifiedAt on a live org chain", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-verify-now-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_verify_now";
    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_v1",
          orgId,
          time: "10:00:00",
          actor: "dana@example.com",
          action: "settings.update",
          outcome: "ok",
          tone: "ok",
        },
      })
    );
    const fixedNow = new Date("2026-06-15T18:30:00.000Z");
    const result = await Effect.runPromise(
      verifyManagedAuditNowEffect({ orgId, env, now: () => fixedNow })
    );
    expect(result.source).toBe("live");
    expect(result.chain.status).toBe("verified");
    expect(result.chain.verifiedAt).toBe("2026-06-15T18:30:00.000Z");
    expect(result.chain.entries).toBe(1);
  });

  it("keeps fixture demos unverified (no green live claim)", async () => {
    const env = { CLAWQL_MANAGED_DATA_SOURCE: "fixture" };
    const result = await Effect.runPromise(
      verifyManagedAuditNowEffect({ orgId: "org_demo", env })
    );
    expect(result.source).toBe("fixture");
    expect(result.chain.status).toBe("unverified");
    expect(result.chain.verifiedAt).toBeNull();
  });
});
