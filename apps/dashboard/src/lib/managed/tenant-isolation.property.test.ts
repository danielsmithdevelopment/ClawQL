/**
 * P10 — Tenant isolation (seeds ac6ad7178 / 4ed253e7d / 50d798f0d).
 *
 * Two orgs, random ops through real managed stores (keys, evidence, devices,
 * memory erase, review park/approve, connections). Under each org's credentials:
 * - Lists for A never contain ids owned by B (and vice versa).
 * - Writes as A never change B's durable tree.
 * - Cross-org by-id mutate returns not-found style errors (not forbidden /
 *   org_mismatch), so foreign ids are not confirmed.
 *
 * Adjacent partitions (named seeds): IFC session labels stay per-key
 * (4ed253e7d); MCP tenantScopedSessionId lives in src/mcp (50d798f0d).
 */
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  accumulateSessionLabelsSync,
  clearAllSessionLabelsSync,
  getSessionLabelsSync,
  parkMandateExecute,
  resetPendingSqliteCacheForTests,
  resolveSessionLabelKey,
  writeCustomSourcesFile,
} from "clawql-api";
import { Effect } from "effect";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { resolveTrustedOrgIdEffect } from "@/lib/managed/org-scope";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import { listManagedAuditEffect } from "@/lib/managed/live/audit";
import {
  addManagedEvidenceEffect,
  listManagedEvidenceEffect,
  removeManagedEvidenceEffect,
} from "@/lib/managed/live/evidence";
import {
  clearManagedPushDevicesEffect,
  listManagedPushDevicesEffect,
  registerManagedPushDeviceEffect,
} from "@/lib/managed/live/devices-push";
import {
  appendManagedAuditRuntimeEffect,
  resetImpersonationForTestsEffect,
} from "@/lib/managed/live/impersonation";
import {
  issueManagedKeyEffect,
  listManagedKeysEffect,
  revokeManagedKeyEffect,
} from "@/lib/managed/live/keys";
import {
  eraseManagedMemorySubjectEffect,
  listManagedMemoryUploadsEffect,
} from "@/lib/managed/live/memory";
import { decideManagedReviewEffect, listManagedReviewEffect } from "@/lib/managed/live/review";
import { listManagedConnectionsEffect } from "@/lib/managed/live/connections";

const ORG_A = "org_a";
const ORG_B = "org_b";

afterEach(async () => {
  clearAllSessionLabelsSync();
  await Effect.runPromise(resetImpersonationForTestsEffect());
});

type Actor = typeof ORG_A | typeof ORG_B;

type Op =
  | { readonly kind: "issue_key"; readonly actor: Actor; readonly name: string }
  | { readonly kind: "list_keys"; readonly actor: Actor }
  | { readonly kind: "revoke_key"; readonly actor: Actor; readonly target: Actor }
  | {
      readonly kind: "add_evidence";
      readonly actor: Actor;
      readonly reviewId: string;
      readonly attachmentId: string;
    }
  | { readonly kind: "list_evidence"; readonly actor: Actor; readonly reviewId: string }
  | {
      readonly kind: "remove_evidence";
      readonly actor: Actor;
      readonly target: Actor;
      readonly reviewId: string;
    }
  | {
      readonly kind: "register_device";
      readonly actor: Actor;
      readonly token: string;
    }
  | { readonly kind: "list_devices"; readonly actor: Actor }
  | { readonly kind: "clear_devices"; readonly actor: Actor }
  | { readonly kind: "erase_memory"; readonly actor: Actor; readonly subject: string }
  | { readonly kind: "list_memory"; readonly actor: Actor }
  | { readonly kind: "park_review"; readonly actor: Actor; readonly opId: string }
  | { readonly kind: "list_review"; readonly actor: Actor }
  | {
      readonly kind: "approve_review";
      readonly actor: Actor;
      readonly target: Actor;
    }
  | { readonly kind: "write_connection"; readonly actor: Actor; readonly sourceId: string }
  | { readonly kind: "list_connections"; readonly actor: Actor }
  | {
      readonly kind: "append_audit";
      readonly actor: Actor;
      readonly action: string;
    }
  | { readonly kind: "list_audit"; readonly actor: Actor };

function assertNotFoundStyle(reason: string): void {
  const lower = reason.toLowerCase();
  expect(lower).not.toMatch(/\bforbidden\b|\borg_mismatch\b|\bunauthorized\b|\baccess denied\b/);
  expect(lower).toMatch(/unknown|not_found|not found|attachment_not_found/);
}

type DatabaseSyncInstance = {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
  exec(sql: string): void;
  close(): void;
};

type DatabaseSyncCtor = new (path: string) => DatabaseSyncInstance;

function loadDatabaseSync(): DatabaseSyncCtor {
  const req = createRequire(import.meta.url);
  try {
    return (req("node:sqlite") as { DatabaseSync: DatabaseSyncCtor }).DatabaseSync;
  } catch {
    return (req("sqlite") as { DatabaseSync: DatabaseSyncCtor }).DatabaseSync;
  }
}

function isSqliteDbName(name: string): boolean {
  return name.endsWith(".sqlite") || name.endsWith(".sqlite3") || name.endsWith(".db");
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/**
 * Logical SQLite content for tenant hashing. Raw `.sqlite` bytes flake under WAL
 * checkpoints; row dumps stay stable while still catching cross-org writes into
 * `pending-executions.sqlite` (and other org DBs).
 */
function dumpSqliteSortedRows(absPath: string): string {
  const DatabaseSync = loadDatabaseSync();
  const db = new DatabaseSync(absPath);
  try {
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
      )
      .all() as Array<{ name: string }>;
    const parts: string[] = [];
    for (const { name } of tables) {
      // Always quote — do not skip odd table names (spaces / punctuation).
      const cols = db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all() as Array<{
        name: string;
        cid: number;
      }>;
      cols.sort((a, b) => a.cid - b.cid);
      const colNames = cols.map((c) => c.name);
      if (colNames.length === 0) {
        parts.push(`T:${name}:empty-schema`);
        continue;
      }
      const orderBy = colNames.map(quoteIdent).join(", ");
      const rows = db
        .prepare(`SELECT * FROM ${quoteIdent(name)} ORDER BY ${orderBy}`)
        .all() as Array<Record<string, unknown>>;
      parts.push(`T:${name}:${colNames.join(",")}`);
      for (const row of rows) {
        parts.push(JSON.stringify(colNames.map((c) => row[c] ?? null)));
      }
    }
    return parts.join("\n");
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

async function hashOrgTree(root: string): Promise<string> {
  const h = createHash("sha256");
  async function walk(dir: string, rel = ""): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw e;
    }
    entries.sort();
    for (const name of entries) {
      // Skip WAL/SHM sidecars — logical rows are read from the main DB (WAL-visible).
      if (name.endsWith("-wal") || name.endsWith("-shm")) {
        continue;
      }
      const abs = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      let st;
      try {
        st = await stat(abs);
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        throw e;
      }
      if (st.isDirectory()) {
        h.update(`D:${r}\n`);
        await walk(abs, r);
      } else if (isSqliteDbName(name)) {
        let dump: string;
        try {
          dump = dumpSqliteSortedRows(abs);
        } catch (e: unknown) {
          // Empty / mid-create files: still bind path + error so presence matters.
          const msg = e instanceof Error ? e.message : String(e);
          dump = `UNREADABLE:${msg}`;
        }
        h.update(`S:${r}:${createHash("sha256").update(dump).digest("hex")}\n`);
      } else {
        let body: Buffer;
        try {
          body = await readFile(abs);
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code === "ENOENT") continue;
          throw e;
        }
        h.update(`F:${r}:${body.toString("hex")}\n`);
      }
    }
  }
  await walk(root);
  return h.digest("hex");
}
const actorArb = fc.constantFrom(ORG_A, ORG_B);
const other = (a: Actor): Actor => (a === ORG_A ? ORG_B : ORG_A);

const slugArb = fc
  .stringMatching(/^[a-z][a-z0-9_-]{0,11}$/)
  .filter((s) => s.length >= 1 && !s.includes(".."));

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant("issue_key" as const),
    actor: actorArb,
    name: slugArb,
  }),
  fc.record({ kind: fc.constant("list_keys" as const), actor: actorArb }),
  fc.record({
    kind: fc.constant("revoke_key" as const),
    actor: actorArb,
    target: actorArb,
  }),
  fc.record({
    kind: fc.constant("add_evidence" as const),
    actor: actorArb,
    reviewId: slugArb.map((s) => `rev_${s}`),
    attachmentId: slugArb.map((s) => `att_${s}`),
  }),
  fc.record({
    kind: fc.constant("list_evidence" as const),
    actor: actorArb,
    reviewId: slugArb.map((s) => `rev_${s}`),
  }),
  fc.record({
    kind: fc.constant("remove_evidence" as const),
    actor: actorArb,
    target: actorArb,
    reviewId: slugArb.map((s) => `rev_${s}`),
  }),
  fc.record({
    kind: fc.constant("register_device" as const),
    actor: actorArb,
    token: slugArb.map((s) => `tok_${s}`),
  }),
  fc.record({ kind: fc.constant("list_devices" as const), actor: actorArb }),
  fc.record({ kind: fc.constant("clear_devices" as const), actor: actorArb }),
  fc.record({
    kind: fc.constant("erase_memory" as const),
    actor: actorArb,
    subject: slugArb.map((s) => `Subject ${s}`),
  }),
  fc.record({ kind: fc.constant("list_memory" as const), actor: actorArb }),
  fc.record({
    kind: fc.constant("park_review" as const),
    actor: actorArb,
    opId: slugArb.map((s) => `op.${s}`),
  }),
  fc.record({ kind: fc.constant("list_review" as const), actor: actorArb }),
  fc.record({
    kind: fc.constant("approve_review" as const),
    actor: actorArb,
    target: actorArb,
  }),
  fc.record({
    kind: fc.constant("write_connection" as const),
    actor: actorArb,
    // Source ids: lowercase letters, digits, hyphens only (assertSafeSourceId).
    sourceId: fc
      .stringMatching(/^[a-z][a-z0-9-]{0,11}$/)
      .filter((s) => s !== "public" && !s.startsWith("clawql")),
  }),
  fc.record({ kind: fc.constant("list_connections" as const), actor: actorArb }),
  fc.record({
    kind: fc.constant("append_audit" as const),
    actor: actorArb,
    action: fc.constantFrom("settings.update", "audit.append", "key.issue"),
  }),
  fc.record({ kind: fc.constant("list_audit" as const), actor: actorArb })
);

describe("P10 tenant isolation (ac6ad7178 / 4ed253e7d / 50d798f0d)", () => {
  it("two orgs: random ops never cross partitions; cross-id is not-found", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 14 }), async (ops) => {
        // Runtime audit Ref is process-global — clear between fc runs or leftover
        // actions collide with a later run's owned[] sets (false cross-tenant fail).
        await Effect.runPromise(resetImpersonationForTestsEffect());
        const homeRoot = await mkdtemp(join(tmpdir(), "clawql-p10-"));
        const env: NodeJS.ProcessEnv = {
          CLAWQL_HOME: homeRoot,
          CLAWQL_MANAGED_MULTI_TENANT: "1",
          CLAWQL_MANAGED_DATA_SOURCE: "live",
        };

        const owned = {
          [ORG_A]: {
            keys: new Set<string>(),
            evidence: new Map<string, Set<string>>(), // reviewId → attachment ids
            devices: new Set<string>(),
            subjects: new Set<string>(),
            reviews: new Set<string>(),
            connections: new Set<string>(),
            auditIds: new Set<string>(),
          },
          [ORG_B]: {
            keys: new Set<string>(),
            evidence: new Map<string, Set<string>>(),
            devices: new Set<string>(),
            subjects: new Set<string>(),
            reviews: new Set<string>(),
            connections: new Set<string>(),
            auditIds: new Set<string>(),
          },
        };

        const homeOf = async (org: Actor) =>
          Effect.runPromise(resolveDashboardManagedHomeEffect({ orgId: org, env }));

        const snapshotOther = async (actor: Actor) => hashOrgTree(await homeOf(other(actor)));

        /** Ensure foreign victims exist *before* the actor-write snapshot window. */
        async function ensureKey(org: Actor): Promise<string> {
          const existing = [...owned[org].keys][0];
          if (existing) return existing;
          const issued = await Effect.runPromise(
            issueManagedKeyEffect({
              name: `seed_${org}`,
              subjectId: `user_${org}`,
              orgId: org,
              env,
            })
          );
          owned[org].keys.add(issued.key.id);
          return issued.key.id;
        }

        async function ensureEvidence(
          org: Actor
        ): Promise<{ reviewId: string; attachmentId: string }> {
          for (const [reviewId, ids] of owned[org].evidence) {
            const attachmentId = [...ids][0];
            if (attachmentId) return { reviewId, attachmentId };
          }
          const reviewId = `rev_seed_${org}`;
          const attachmentId = `att_seed_${org}`;
          await Effect.runPromise(
            addManagedEvidenceEffect({
              orgId: org,
              env,
              attachment: {
                id: attachmentId,
                reviewId,
                uri: `clawql://evidence/${attachmentId}`,
                fileName: `${attachmentId}.jpg`,
                mimeType: "image/jpeg",
                source: "library",
                capturedAtMs: Date.now(),
              },
            })
          );
          owned[org].evidence.set(reviewId, new Set([attachmentId]));
          return { reviewId, attachmentId };
        }

        async function ensureReview(org: Actor): Promise<string> {
          const existing = [...owned[org].reviews][0];
          if (existing) return existing;
          const home = await homeOf(org);
          const parked = await parkMandateExecute({
            operationId: `op.seed_${org}`,
            args: { n: 2 },
            risk: {
              level: "MEDIUM",
              policy: "mandate",
              source: "spec-default",
              reason: "HTTP POST",
            },
            home,
          });
          owned[org].reviews.add(parked.executionId);
          return parked.executionId;
        }

        for (const op of ops) {
          // Pre-seed any org home this op needs so actor writes never create foreign rows.
          let revokeVictim: string | undefined;
          let evidenceVictim: { reviewId: string; attachmentId: string } | undefined;
          let reviewVictim: string | undefined;
          if (op.kind === "revoke_key") {
            revokeVictim = await ensureKey(op.target);
          }
          if (op.kind === "remove_evidence") {
            evidenceVictim = await ensureEvidence(op.target);
          }
          if (op.kind === "approve_review") {
            reviewVictim = await ensureReview(op.target);
          }

          const beforeOther = await snapshotOther(op.actor);

          switch (op.kind) {
            case "issue_key": {
              const issued = await Effect.runPromise(
                issueManagedKeyEffect({
                  name: op.name,
                  subjectId: `user_${op.actor}`,
                  orgId: op.actor,
                  scope: ["execute", "search"],
                  env,
                })
              );
              owned[op.actor].keys.add(issued.key.id);
              break;
            }
            case "list_keys": {
              const listed = await Effect.runPromise(
                listManagedKeysEffect({ orgId: op.actor, env })
              );
              for (const k of listed.keys) {
                expect(owned[other(op.actor)].keys.has(k.id)).toBe(false);
              }
              break;
            }
            case "revoke_key": {
              const victim = revokeVictim!;
              if (op.actor === op.target) {
                await Effect.runPromise(
                  revokeManagedKeyEffect({ keyId: victim, orgId: op.actor, env })
                );
                owned[op.actor].keys.delete(victim);
              } else {
                const err = await Effect.runPromise(
                  revokeManagedKeyEffect({ keyId: victim, orgId: op.actor, env }).pipe(Effect.flip)
                );
                assertNotFoundStyle(err.reason);
                expect(owned[op.target].keys.has(victim)).toBe(true);
              }
              break;
            }
            case "add_evidence": {
              await Effect.runPromise(
                addManagedEvidenceEffect({
                  orgId: op.actor,
                  env,
                  attachment: {
                    id: op.attachmentId,
                    reviewId: op.reviewId,
                    uri: `clawql://evidence/${op.attachmentId}`,
                    fileName: `${op.attachmentId}.jpg`,
                    mimeType: "image/jpeg",
                    source: "camera",
                    capturedAtMs: Date.now(),
                  },
                })
              );
              const set = owned[op.actor].evidence.get(op.reviewId) ?? new Set();
              set.add(op.attachmentId);
              owned[op.actor].evidence.set(op.reviewId, set);
              break;
            }
            case "list_evidence": {
              const listed = await Effect.runPromise(
                listManagedEvidenceEffect({
                  reviewId: op.reviewId,
                  orgId: op.actor,
                  env,
                })
              );
              const foreign = owned[other(op.actor)].evidence.get(op.reviewId) ?? new Set();
              for (const a of listed.attachments) {
                expect(foreign.has(a.id)).toBe(false);
              }
              break;
            }
            case "remove_evidence": {
              const { reviewId, attachmentId: attId } = evidenceVictim!;
              if (op.actor === op.target) {
                await Effect.runPromise(
                  removeManagedEvidenceEffect({
                    reviewId,
                    attachmentId: attId,
                    orgId: op.actor,
                    env,
                  })
                );
                owned[op.actor].evidence.get(reviewId)?.delete(attId);
              } else {
                const err = await Effect.runPromise(
                  removeManagedEvidenceEffect({
                    reviewId,
                    attachmentId: attId,
                    orgId: op.actor,
                    env,
                  }).pipe(Effect.flip)
                );
                assertNotFoundStyle(err instanceof Error ? err.message : String(err));
                expect(owned[op.target].evidence.get(reviewId)?.has(attId)).toBe(true);
              }
              break;
            }
            case "register_device": {
              const scopedToken = `${op.actor}_${op.token}`;
              const reg = await Effect.runPromise(
                registerManagedPushDeviceEffect({
                  token: scopedToken,
                  platform: "ios",
                  label: op.actor,
                  orgId: op.actor,
                  env,
                })
              );
              owned[op.actor].devices.add(reg.device.id);
              break;
            }
            case "list_devices": {
              const listed = await Effect.runPromise(
                listManagedPushDevicesEffect({ orgId: op.actor, env })
              );
              for (const d of listed.devices) {
                expect(owned[other(op.actor)].devices.has(d.id)).toBe(false);
                expect(d.label).toBe(op.actor);
              }
              break;
            }
            case "clear_devices": {
              await Effect.runPromise(clearManagedPushDevicesEffect({ orgId: op.actor, env }));
              owned[op.actor].devices.clear();
              break;
            }
            case "erase_memory": {
              const scopedSubject = `${op.actor}:${op.subject}`;
              await Effect.runPromise(
                eraseManagedMemorySubjectEffect({
                  subject: scopedSubject,
                  acceptIrreversible: true,
                  acceptAuditKept: true,
                  orgId: op.actor,
                  env,
                })
              );
              owned[op.actor].subjects.add(scopedSubject);
              break;
            }
            case "list_memory": {
              const listed = await Effect.runPromise(
                listManagedMemoryUploadsEffect({ orgId: op.actor, env })
              );
              for (const s of listed.erasedSubjects) {
                expect(owned[other(op.actor)].subjects.has(s)).toBe(false);
              }
              break;
            }
            case "park_review": {
              const home = await homeOf(op.actor);
              const parked = await parkMandateExecute({
                operationId: op.opId,
                args: { n: 1 },
                risk: {
                  level: "MEDIUM",
                  policy: "mandate",
                  source: "spec-default",
                  reason: "HTTP POST",
                },
                home,
              });
              owned[op.actor].reviews.add(parked.executionId);
              break;
            }
            case "list_review": {
              const listed = await Effect.runPromise(
                listManagedReviewEffect({ orgId: op.actor, env })
              );
              for (const item of listed.items) {
                expect(owned[other(op.actor)].reviews.has(item.id)).toBe(false);
              }
              break;
            }
            case "approve_review": {
              const execId = reviewVictim!;
              if (op.actor === op.target) {
                await Effect.runPromise(
                  decideManagedReviewEffect({
                    id: execId,
                    kind: "change",
                    decision: "approve",
                    operatorId: `op_${op.actor}`,
                    orgId: op.actor,
                    env,
                  })
                );
                owned[op.actor].reviews.delete(execId);
              } else {
                const err = await Effect.runPromise(
                  decideManagedReviewEffect({
                    id: execId,
                    kind: "change",
                    decision: "approve",
                    operatorId: `op_${op.actor}`,
                    orgId: op.actor,
                    env,
                  }).pipe(Effect.flip)
                );
                assertNotFoundStyle(err.reason);
                expect(owned[op.target].reviews.has(execId)).toBe(true);
              }
              break;
            }
            case "write_connection": {
              const home = await homeOf(op.actor);
              const scopedSourceId = `${op.actor.replace(/_/g, "-")}-${op.sourceId}`;
              await writeCustomSourcesFile(
                {
                  version: 1,
                  sources: [
                    {
                      id: scopedSourceId,
                      name: scopedSourceId,
                      kind: "openapi",
                      addedAt: new Date().toISOString(),
                      url: "https://example.com/openapi.json",
                    },
                  ],
                },
                home
              );
              owned[op.actor].connections.add(scopedSourceId);
              break;
            }
            case "list_connections": {
              const listed = await Effect.runPromise(
                listManagedConnectionsEffect({ orgId: op.actor, env })
              );
              for (const c of listed.connections) {
                expect(owned[other(op.actor)].connections.has(c.id)).toBe(false);
              }
              break;
            }
            case "append_audit": {
              const id = await Effect.runPromise(
                appendManagedAuditRuntimeEffect(
                  {
                    orgId: op.actor,
                    actor: `user@${op.actor}.example`,
                    action: op.action,
                    outcome: `ok:${op.actor}`,
                    tone: "ok",
                  },
                  env
                )
              );
              if (id) owned[op.actor].auditIds.add(id);
              break;
            }
            case "list_audit": {
              const listed = await Effect.runPromise(
                listManagedAuditEffect({ orgId: op.actor, env })
              );
              expect(listed.source).toBe("live");
              expect(listed.incident).toBeNull();
              for (const e of listed.entries) {
                expect(owned[other(op.actor)].auditIds.has(e.id)).toBe(false);
                expect(e.actor).not.toContain(other(op.actor));
                expect(e.outcome).not.toContain(other(op.actor));
              }
              break;
            }
            default: {
              const _exhaustive: never = op;
              void _exhaustive;
            }
          }

          const afterOther = await snapshotOther(op.actor);
          expect(afterOther).toBe(beforeOther);
        }

        // Final list isolation check across all surfaces.
        for (const org of [ORG_A, ORG_B] as const) {
          const keys = await Effect.runPromise(listManagedKeysEffect({ orgId: org, env }));
          for (const k of keys.keys) {
            expect(owned[other(org)].keys.has(k.id)).toBe(false);
          }
          const devices = await Effect.runPromise(
            listManagedPushDevicesEffect({ orgId: org, env })
          );
          for (const d of devices.devices) {
            expect(owned[other(org)].devices.has(d.id)).toBe(false);
          }
          const mem = await Effect.runPromise(listManagedMemoryUploadsEffect({ orgId: org, env }));
          for (const s of mem.erasedSubjects) {
            expect(owned[other(org)].subjects.has(s)).toBe(false);
          }
          const reviews = await Effect.runPromise(listManagedReviewEffect({ orgId: org, env }));
          for (const item of reviews.items) {
            expect(owned[other(org)].reviews.has(item.id)).toBe(false);
          }
          const conns = await Effect.runPromise(listManagedConnectionsEffect({ orgId: org, env }));
          for (const c of conns.connections) {
            expect(owned[other(org)].connections.has(c.id)).toBe(false);
          }
          const audits = await Effect.runPromise(listManagedAuditEffect({ orgId: org, env }));
          expect(audits.source).toBe("live");
          expect(audits.incident).toBeNull();
          for (const e of audits.entries) {
            expect(owned[other(org)].auditIds.has(e.id)).toBe(false);
            expect(e.actor).not.toContain(other(org));
            expect(e.outcome).not.toContain(other(org));
          }
        }
      }),
      {
        numRuns: 100,
        ...(process.env.FC_SEED ? { seed: Number(process.env.FC_SEED) } : {}),
      }
    );
  }, 120_000);

  it("audit runtime feed does not leak across orgs (and live MT has no fixture)", async () => {
    const homeRoot = await mkdtemp(join(tmpdir(), "clawql-p10-audit-feed-"));
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: homeRoot,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    await Effect.runPromise(resetImpersonationForTestsEffect());
    await Effect.runPromise(
      appendManagedAuditRuntimeEffect(
        {
          orgId: ORG_A,
          actor: "a@example.com",
          action: "support.impersonation.start",
          outcome: "target=victim; reason=ticket",
          tone: "warn",
        },
        env
      )
    );
    const a = await Effect.runPromise(listManagedAuditEffect({ orgId: ORG_A, env }));
    const b = await Effect.runPromise(listManagedAuditEffect({ orgId: ORG_B, env }));
    expect(a.source).toBe("live");
    expect(a.incident).toBeNull();
    expect(a.entries.some((e) => e.action.includes("impersonation"))).toBe(true);
    expect(b.source).toBe("live");
    expect(b.incident).toBeNull();
    expect(b.entries).toEqual([]);
  });

  it("same allowlisted action written by both orgs stays isolated by entry id, actor, and decrypted outcome", async () => {
    const homeRoot = await mkdtemp(join(tmpdir(), "clawql-p10-same-action-"));
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: homeRoot,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    await Effect.runPromise(resetImpersonationForTestsEffect());
    const idA = await Effect.runPromise(
      appendManagedAuditRuntimeEffect(
        {
          orgId: ORG_A,
          actor: `user@${ORG_A}.example`,
          action: "key.issue",
          outcome: `ok:${ORG_A}`,
          tone: "ok",
        },
        env
      )
    );
    const idB = await Effect.runPromise(
      appendManagedAuditRuntimeEffect(
        {
          orgId: ORG_B,
          actor: `user@${ORG_B}.example`,
          action: "key.issue",
          outcome: `ok:${ORG_B}`,
          tone: "ok",
        },
        env
      )
    );
    const a = await Effect.runPromise(listManagedAuditEffect({ orgId: ORG_A, env }));
    const b = await Effect.runPromise(listManagedAuditEffect({ orgId: ORG_B, env }));
    expect(a.entries.map((e) => e.id)).toContain(idA);
    expect(a.entries.map((e) => e.id)).not.toContain(idB);
    expect(a.entries.every((e) => !e.actor.includes(ORG_B) && !e.outcome.includes(ORG_B))).toBe(true);
    expect(b.entries.map((e) => e.id)).toContain(idB);
    expect(b.entries.map((e) => e.id)).not.toContain(idA);
    expect(b.entries.every((e) => !e.actor.includes(ORG_A) && !e.outcome.includes(ORG_A))).toBe(true);
  });

  it("hashOrgTree notices pending-executions.sqlite row writes (logical dump)", async () => {
    const homeRoot = await mkdtemp(join(tmpdir(), "clawql-p10-sqlite-hash-"));
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: homeRoot,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const homeB = await Effect.runPromise(resolveDashboardManagedHomeEffect({ orgId: ORG_B, env }));
    resetPendingSqliteCacheForTests();
    await parkMandateExecute({
      operationId: "op.seed_b_hash",
      args: { n: 1 },
      risk: {
        level: "MEDIUM",
        policy: "mandate",
        source: "spec-default",
        reason: "HTTP POST",
      },
      home: homeB,
    });
    resetPendingSqliteCacheForTests();

    const before = await hashOrgTree(homeB);
    // Checkpoint rewrites raw bytes; logical dump must stay stable.
    {
      const db = new (loadDatabaseSync())(join(homeB, "pending-executions.sqlite"));
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        db.close();
      }
    }
    expect(await hashOrgTree(homeB)).toBe(before);

    {
      const db = new (loadDatabaseSync())(join(homeB, "pending-executions.sqlite"));
      try {
        db.prepare(
          `INSERT INTO pending_executions (
            execution_id, payload_json, status, args_hash, expires_at_ms,
            consumed_at, consumed_by, last_error, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`
        ).run(
          "exec_cross_org_plant",
          JSON.stringify({ planted: true }),
          "pending",
          "deadbeef",
          Date.now() + 60_000,
          new Date().toISOString()
        );
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        db.close();
      }
    }

    expect(await hashOrgTree(homeB)).not.toBe(before);
  });

  it("hashOrgTree includes oddly named SQLite tables via quoteIdent", async () => {
    const homeRoot = await mkdtemp(join(tmpdir(), "clawql-p10-sqlite-odd-"));
    const dbPath = join(homeRoot, "odd.sqlite");
    {
      const db = new (loadDatabaseSync())(dbPath);
      try {
        db.exec(`CREATE TABLE "odd-name table" (id TEXT PRIMARY KEY, v TEXT);`);
        db.prepare(`INSERT INTO "odd-name table" (id, v) VALUES (?, ?)`).run("1", "a");
      } finally {
        db.close();
      }
    }
    const before = await hashOrgTree(homeRoot);
    {
      const db = new (loadDatabaseSync())(dbPath);
      try {
        db.prepare(`INSERT INTO "odd-name table" (id, v) VALUES (?, ?)`).run("2", "b");
      } finally {
        db.close();
      }
    }
    expect(await hashOrgTree(homeRoot)).not.toBe(before);
  });

  it("client org spoof is rejected (resolveTrustedOrgId)", async () => {
    const exit = await Effect.runPromiseExit(
      resolveTrustedOrgIdEffect({
        sessionOrgId: ORG_A,
        clientOrgId: ORG_B,
      })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("IFC session labels do not cross partition keys (4ed253e7d)", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.uuid(),
        fc.array(fc.stringMatching(/^source:[a-z][a-z0-9_-]{0,8}$/), {
          minLength: 1,
          maxLength: 4,
        }),
        (sessA, sessB, labels) => {
          fc.pre(sessA !== sessB);
          clearAllSessionLabelsSync();
          const keyA = resolveSessionLabelKey(sessA, {});
          const keyB = resolveSessionLabelKey(sessB, {});
          expect(keyA).not.toBe(keyB);
          accumulateSessionLabelsSync(keyA, labels);
          const gotB = getSessionLabelsSync(keyB);
          for (const lbl of labels) {
            expect(gotB.has(lbl)).toBe(false);
          }
          const gotA = getSessionLabelsSync(keyA);
          for (const lbl of labels) {
            expect(gotA.has(lbl)).toBe(true);
          }
        }
      ),
      { numRuns: 40 }
    );
  });

  it("regression seeds: cross-org revoke is Unknown key under multi-tenant", async () => {
    const homeRoot = await mkdtemp(join(tmpdir(), "clawql-p10-seed-"));
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: homeRoot,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const issued = await Effect.runPromise(
      issueManagedKeyEffect({
        name: "victim",
        subjectId: "user_a",
        orgId: ORG_A,
        env,
      })
    );
    const err = await Effect.runPromise(
      revokeManagedKeyEffect({
        keyId: issued.key.id,
        orgId: ORG_B,
        env,
      }).pipe(Effect.flip)
    );
    assertNotFoundStyle(err.reason);
    const still = await Effect.runPromise(listManagedKeysEffect({ orgId: ORG_A, env }));
    expect(still.keys.some((k) => k.id === issued.key.id)).toBe(true);
  });
});
