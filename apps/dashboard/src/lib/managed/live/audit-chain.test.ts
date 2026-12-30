import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readPostgresAuditChainTipEffect, stateDatabaseUrl } from "clawql-core";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  holdAuditAppendLock,
  readAuditLogText,
  rewriteAuditLog,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  appendManagedAuditChainEntryEffect,
  holdManagedAuditChainAppendForTests,
  setManagedAuditChainAppendDelayForTests,
  loadManagedAuditChainRecordsEffect,
  readLastJsonlLine,
  readManagedAuditChainTipEffect,
  resolveManagedAuditChainPathEffect,
  resetManagedAuditChainAppendGatesForTests,
  verifyManagedAuditChainEffect,
} from "./audit-chain";

describe("managed audit hash chain", () => {
  it("appends sealed records and verifies with a stamped timestamp", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-chain-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_verify";
    const fixedNow = new Date("2026-05-01T15:00:00.000Z");

    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_1",
          orgId,
          time: "15:00:00",
          actor: "dana@example.com",
          action: "passkey.enroll",
          outcome: "First passkey enrolled",
          tone: "ok",
        },
      })
    );
    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_2",
          orgId,
          time: "15:01:00",
          actor: "dana@example.com",
          action: "support.impersonation.start",
          outcome: "ticket-1234",
          tone: "warn",
        },
      })
    );

    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(records).toHaveLength(2);
    expect(records[1]!.prev_hash).toBe(records[0]!.hash);

    const chain = await Effect.runPromise(
      verifyManagedAuditChainEffect({
        orgId,
        env,
        now: () => fixedNow,
      })
    );
    expect(chain.status).toBe("verified");
    expect(chain.verifiedAt).toBe("2026-05-01T15:00:00.000Z");
    expect(chain.entries).toBe(2);
    expect(chain.latestRoot).toBeTruthy();
  });

  it("reports failed when a durable record is tampered", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-chain-fail-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_fail";

    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_ok",
          orgId,
          time: "10:00:00",
          actor: "a@example.com",
          action: "key.issue",
          outcome: "ok",
          tone: "ok",
        },
      })
    );

    const path = await Effect.runPromise(resolveManagedAuditChainPathEffect({ orgId, env }));
    const raw = await readAuditLogText({ path, orgId, env });
    const line = JSON.parse(raw.trim()) as Record<string, unknown>;
    line.encryptedDetails = {
      ...(line.encryptedDetails as Record<string, unknown>),
      ciphertext: "dGFtcGVyZWQ=",
    };
    await rewriteAuditLog({ path, orgId, env }, `${JSON.stringify(line)}\n`);

    const chain = await Effect.runPromise(
      verifyManagedAuditChainEffect({
        orgId,
        env,
        now: () => new Date("2026-05-02T00:00:00.000Z"),
      })
    );
    expect(chain.status).toBe("failed");
    expect(chain.verifiedAt).toBe("2026-05-02T00:00:00.000Z");
    expect(chain.detail).toMatch(/hash mismatch/i);
  });

  it("empty trail verifies as genesis without pretending prior work ran", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-chain-empty-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const chain = await Effect.runPromise(
      verifyManagedAuditChainEffect({
        orgId: "org_new",
        env,
        now: () => new Date("2026-05-03T00:00:00.000Z"),
      })
    );
    expect(chain.status).toBe("verified");
    expect(chain.entries).toBe(0);
    expect(chain.verifiedAt).toBe("2026-05-03T00:00:00.000Z");
  });

  it("serializes parallel appends into a linear verified chain (no fork)", async () => {
    resetManagedAuditChainAppendGatesForTests();
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-chain-race-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_race";

    const parallel = 12;
    await Promise.all(
      Array.from({ length: parallel }, (_, i) =>
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: `aud_race_${i}`,
              orgId,
              time: `12:${String(i).padStart(2, "0")}:00`,
              actor: "race@example.com",
              action: "audit.append",
              outcome: `parallel-${i}`,
              tone: "ok",
            },
          })
        )
      )
    );

    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(records).toHaveLength(parallel);
    const seqs = records.map((r) => r.seq);
    expect(new Set(seqs).size).toBe(parallel);
    expect([...seqs].sort((a, b) => a - b)).toEqual(
      Array.from({ length: parallel }, (_, i) => i + 1)
    );
    for (let i = 1; i < records.length; i++) {
      expect(records[i]!.prev_hash).toBe(records[i - 1]!.hash);
      expect(records[i]!.seq).toBe(records[i - 1]!.seq + 1);
    }

    const chain = await Effect.runPromise(
      verifyManagedAuditChainEffect({
        orgId,
        env,
        now: () => new Date("2026-05-04T00:00:00.000Z"),
      })
    );
    expect(chain.status).toBe("verified");
    expect(chain.entries).toBe(parallel);
  });

  it("reads only the last JSONL line for the append tip", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-chain-tip-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_tip";

    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_tip_1",
          orgId,
          time: "09:00:00",
          actor: "a@example.com",
          action: "audit.append",
          outcome: "one",
          tone: "ok",
        },
      })
    );
    const second = await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_tip_2",
          orgId,
          time: "09:01:00",
          actor: "a@example.com",
          action: "audit.append",
          outcome: "two",
          tone: "ok",
        },
      })
    );

    const path = await Effect.runPromise(resolveManagedAuditChainPathEffect({ orgId, env }));
    const lastLine = stateDatabaseUrl(env)
      ? (await readAuditLogText({ path, orgId, env })).trimEnd().split("\n").at(-1)
      : await readLastJsonlLine(path);
    expect(lastLine).toBeTruthy();
    expect(JSON.parse(lastLine!).id).toBe("aud_tip_2");

    const tip = await Effect.runPromise(
      stateDatabaseUrl(env)
        ? readPostgresAuditChainTipEffect({ orgId, env })
        : readManagedAuditChainTipEffect({ path })
    );
    expect(tip.seq).toBe(second.seq);
    expect(tip.hash).toBe(second.hash);
  });

  it("returns the existing record when the same id is appended again", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-chain-id-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_same_id";
    const entry = {
      id: "aud_same",
      orgId,
      time: "11:00:00",
      actor: "dana@example.com",
      action: "audit.append",
      outcome: "once",
      tone: "ok" as const,
    };

    const first = await Effect.runPromise(appendManagedAuditChainEntryEffect({ env, entry }));
    const second = await Effect.runPromise(
      appendManagedAuditChainEntryEffect({ env, entry, retry: true })
    );
    expect(second.id).toBe(first.id);
    expect(second.hash).toBe(first.hash);

    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(records).toHaveLength(1);
  });

  it("saves 50 records started 1 ms apart while each write takes 5 ms", async () => {
    resetManagedAuditChainAppendGatesForTests();
    setManagedAuditChainAppendDelayForTests(5);
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-chain-stagger-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_stagger";
    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < 50; i += 1) {
      pending.push(
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: `aud_stagger_${i}`,
              orgId,
              time: "12:00:00",
              actor: "stagger@example.com",
              action: "audit.append",
              outcome: `stagger-${i}`,
              tone: "ok",
            },
          })
        )
      );
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const results = await Promise.allSettled(pending);
    expect(results.filter((row) => row.status === "rejected")).toEqual([]);
    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(records).toHaveLength(50);
    expect(new Set(records.map((row) => row.id)).size).toBe(50);
    const chain = await Effect.runPromise(verifyManagedAuditChainEffect({ orgId, env }));
    expect(chain.status).toBe("verified");
    expect(chain.entries).toBe(50);
    setManagedAuditChainAppendDelayForTests(0);
  });

  it("does not reuse a seq while a timed-out write is still pending", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-chain-pending-"));
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const orgId = "org_pending_write";
    const inPostgres = Boolean(stateDatabaseUrl(env));
    const release = inPostgres
      ? await holdAuditAppendLock({ path: "", orgId, env })
      : holdManagedAuditChainAppendForTests();
    const first = Effect.runPromiseExit(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_slow",
          orgId,
          time: "12:00:00",
          actor: "dana@example.com",
          action: "audit.append",
          outcome: "slow",
          tone: "ok",
        },
      }).pipe(Effect.timeout("10 seconds"))
    );
    await new Promise((resolve) => setTimeout(resolve, 10_500));
    expect((await first)._tag).toBe("Failure");

    const started = Date.now();
    const next = Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_next",
          orgId,
          time: "12:00:01",
          actor: "dana@example.com",
          action: "audit.append",
          outcome: "next",
          tone: "ok",
        },
      })
    );
    if (inPostgres) {
      // The database makes the second write wait its turn instead of refusing it.
      const waited = new Promise((resolve) => setTimeout(resolve, 500, "still waiting"));
      expect(await Promise.race([next, waited])).toBe("still waiting");
    } else {
      await expect(next).rejects.toThrow(/still pending/);
      expect(Date.now() - started).toBeLessThan(1000);
    }

    await release();
    if (inPostgres) await next;
    await new Promise((resolve) => setTimeout(resolve, 200));

    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        retry: true,
        entry: {
          id: "aud_next",
          orgId,
          time: "12:00:01",
          actor: "dana@example.com",
          action: "audit.append",
          outcome: "next",
          tone: "ok",
        },
      })
    );

    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    // A file write cannot be taken back once started. The database one is cancelled.
    expect(records.filter((row) => row.id === "aud_slow")).toHaveLength(inPostgres ? 0 : 1);
    expect(records.filter((row) => row.id === "aud_next")).toHaveLength(1);
    expect(new Set(records.map((row) => row.seq)).size).toBe(records.length);
    const verified = await Effect.runPromise(verifyManagedAuditChainEffect({ orgId, env }));
    expect(verified.status).toBe("verified");
  }, 30_000);
});
