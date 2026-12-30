/**
 * Hash-chained WORM store for clawql-web audit events (compliance).
 * Mirrors the payments audit pattern at a smaller surface: memory | jsonl.
 */

import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendToAuditFile, missingSavedHead, readAuditFile } from "clawql-core";
import type { WebAuditEvent } from "../audit-types.js";
import { Effect } from "effect";

export const WEB_AUDIT_GENESIS_HASH =
  "0000000000000000000000000000000000000000000000000000000000000000";

export type WebWormRecord = WebAuditEvent & {
  seq: number;
  prev_hash: string;
  hash: string;
  category: "web";
  action: string;
  summary: string;
};

export type WebAuditVerifyResult = {
  ok: boolean;
  records: number;
  head_hash: string;
  issues: { seq: number; reason: string }[];
};

function canonicalBytes(link: Omit<WebWormRecord, "hash">): Buffer {
  return Buffer.from(
    JSON.stringify({
      seq: link.seq,
      prev_hash: link.prev_hash,
      ts: link.ts,
      category: link.category,
      action: link.action,
      summary: link.summary,
      type: link.type,
      provider: link.provider ?? null,
      query: link.query ?? null,
      url: link.url ?? null,
      reason: link.reason ?? null,
      fallback: link.fallback ?? null,
      correlationId: link.correlationId ?? null,
      ok: link.ok ?? null,
      detail: link.detail ?? null,
    }),
    "utf8"
  );
}

export function hashWebAuditLink(link: Omit<WebWormRecord, "hash">): string {
  return createHash("sha256").update(canonicalBytes(link)).digest("hex");
}

export function sealWebWormRecord(input: {
  event: WebAuditEvent;
  seq: number;
  prev_hash: string;
}): WebWormRecord {
  const link: Omit<WebWormRecord, "hash"> = {
    ...input.event,
    seq: input.seq,
    prev_hash: input.prev_hash,
    category: "web",
    action: input.event.type,
    summary: [
      input.event.type,
      input.event.provider,
      input.event.query ?? input.event.url,
      input.event.reason,
    ]
      .filter(Boolean)
      .join(" · "),
  };
  return { ...link, hash: hashWebAuditLink(link) };
}

export function verifyWebAuditChain(records: WebWormRecord[]): WebAuditVerifyResult {
  const issues: { seq: number; reason: string }[] = [];
  let expectedSeq = 1;
  let prevHash = WEB_AUDIT_GENESIS_HASH;
  for (const record of records) {
    if (record.seq !== expectedSeq) {
      issues.push({ seq: record.seq, reason: `expected seq ${expectedSeq}, got ${record.seq}` });
    }
    if (record.prev_hash !== prevHash) {
      issues.push({ seq: record.seq, reason: `prev_hash mismatch at seq ${record.seq}` });
    }
    const recomputed = hashWebAuditLink(record);
    if (record.hash !== recomputed) {
      issues.push({ seq: record.seq, reason: `hash mismatch at seq ${record.seq}` });
    }
    expectedSeq = record.seq + 1;
    prevHash = record.hash;
  }
  return {
    ok: issues.length === 0,
    records: records.length,
    head_hash: records.length ? records[records.length - 1]!.hash : WEB_AUDIT_GENESIS_HASH,
    issues,
  };
}

export type WebWormStore = {
  append(event: WebAuditEvent): Promise<WebWormRecord>;
  list(limit?: number): Promise<WebWormRecord[]>;
  verify(): Promise<WebAuditVerifyResult>;
  reset(): Promise<void>;
};

export class MemoryWebWormStore implements WebWormStore {
  private records: WebWormRecord[] = [];

  async append(event: WebAuditEvent): Promise<WebWormRecord> {
    const prev_hash =
      this.records.length > 0
        ? this.records[this.records.length - 1]!.hash
        : WEB_AUDIT_GENESIS_HASH;
    const record = sealWebWormRecord({
      event,
      seq: this.records.length + 1,
      prev_hash,
    });
    this.records.push(record);
    return record;
  }

  async list(limit = 100): Promise<WebWormRecord[]> {
    if (limit <= 0) return [];
    return this.records.slice(-limit);
  }

  async verify(): Promise<WebAuditVerifyResult> {
    return verifyWebAuditChain(this.records);
  }

  async reset(): Promise<void> {
    this.records = [];
  }
}

function resolveWebAuditDir(env: NodeJS.ProcessEnv): string {
  const home = env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");
  return join(home, "Web");
}

function resolveWebAuditJsonlPath(env: NodeJS.ProcessEnv): string {
  return join(resolveWebAuditDir(env), "audit.jsonl");
}

function resolveWebAuditMetaPath(env: NodeJS.ProcessEnv): string {
  return join(resolveWebAuditDir(env), "audit.meta.json");
}

export class JsonlWebWormStore implements WebWormStore {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async append(event: WebAuditEvent): Promise<WebWormRecord> {
    return appendToAuditFile<WebWormRecord>({
      path: resolveWebAuditJsonlPath(this.env),
      headPath: resolveWebAuditMetaPath(this.env),
      fsync: true,
      ownerOnly: true,
      seal: (head) => sealWebWormRecord({ event, seq: head.seq + 1, prev_hash: head.hash }),
    });
  }

  /** Readable entries only. `verify` reports the ones that cannot be read. */
  async list(limit = 100): Promise<WebWormRecord[]> {
    if (limit <= 0) return [];
    const { records } = await readAuditFile(resolveWebAuditJsonlPath(this.env));
    return (records as readonly WebWormRecord[]).slice(-limit);
  }

  async verify(): Promise<WebAuditVerifyResult> {
    const { records, unreadable } = await readAuditFile(resolveWebAuditJsonlPath(this.env));
    const result = verifyWebAuditChain([...(records as readonly WebWormRecord[])]);
    const missing = await missingSavedHead(resolveWebAuditMetaPath(this.env), records);
    const issues = [
      ...result.issues,
      ...unreadable.map((position) => ({
        seq: position,
        reason: `entry number ${position} is damaged or was only partly written`,
      })),
      ...(missing
        ? [{ seq: missing.seq, reason: `entry ${missing.seq} was saved but is missing or changed` }]
        : []),
    ];
    return { ...result, ok: issues.length === 0, issues };
  }

  async reset(): Promise<void> {
    const jsonl = resolveWebAuditJsonlPath(this.env);
    const meta = resolveWebAuditMetaPath(this.env);
    if (existsSync(jsonl)) writeFileSync(jsonl, "", { mode: 0o600 });
    if (existsSync(meta)) writeFileSync(meta, "", { mode: 0o600 });
  }
}

export type WebAuditStoreMode = "memory" | "jsonl" | "off";

export function resolveWebAuditStoreMode(env: NodeJS.ProcessEnv = process.env): WebAuditStoreMode {
  const raw = env.CLAWQL_WEB_AUDIT_STORE?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return "off";
  if (raw === "jsonl") return "jsonl";
  if (raw === "memory") return "memory";
  // Default: jsonl when CLAWQL_HOME is set (durable), else memory
  if (env.CLAWQL_HOME?.trim()) return "jsonl";
  return "memory";
}

let defaultStore: WebWormStore | null = null;
let defaultMode: WebAuditStoreMode | null = null;

export function getWebWormStore(env: NodeJS.ProcessEnv = process.env): WebWormStore | null {
  const mode = resolveWebAuditStoreMode(env);
  if (mode === "off") return null;
  if (!defaultStore || defaultMode !== mode) {
    defaultStore = mode === "jsonl" ? new JsonlWebWormStore(env) : new MemoryWebWormStore();
    defaultMode = mode;
  }
  return defaultStore;
}

async function resetWebWormStoreForTestsImpl(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (defaultStore) await defaultStore.reset();
  defaultStore = null;
  defaultMode = null;
  if (resolveWebAuditStoreMode(env) === "memory") {
    defaultStore = new MemoryWebWormStore();
    defaultMode = "memory";
  }
}

export function resetWebWormStoreForTestsEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => resetWebWormStoreForTestsImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link resetWebWormStoreForTestsEffect} for Effect callers. */
export async function resetWebWormStoreForTests(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return Effect.runPromise(resetWebWormStoreForTestsEffect(env));
}

async function appendWebWormEventImpl(
  event: WebAuditEvent,
  env: NodeJS.ProcessEnv = process.env
): Promise<WebWormRecord | null> {
  const store = getWebWormStore(env);
  if (!store) return null;
  return store.append(event);
}

export function appendWebWormEventEffect(
  event: WebAuditEvent,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<WebWormRecord | null, Error> {
  return Effect.tryPromise({
    try: () => appendWebWormEventImpl(event, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link appendWebWormEventEffect} for Effect callers. */
export async function appendWebWormEvent(
  event: WebAuditEvent,
  env: NodeJS.ProcessEnv = process.env
): Promise<WebWormRecord | null> {
  return Effect.runPromise(appendWebWormEventEffect(event, env));
}

async function listWebWormRecordsImpl(
  limit = 100,
  env: NodeJS.ProcessEnv = process.env
): Promise<WebWormRecord[]> {
  const store = getWebWormStore(env);
  if (!store) return [];
  return store.list(limit);
}

export function listWebWormRecordsEffect(
  limit = 100,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<WebWormRecord[], Error> {
  return Effect.tryPromise({
    try: () => listWebWormRecordsImpl(limit, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link listWebWormRecordsEffect} for Effect callers. */
export async function listWebWormRecords(
  limit = 100,
  env: NodeJS.ProcessEnv = process.env
): Promise<WebWormRecord[]> {
  return Effect.runPromise(listWebWormRecordsEffect(limit, env));
}

async function verifyWebWormLogImpl(
  env: NodeJS.ProcessEnv = process.env
): Promise<WebAuditVerifyResult> {
  const store = getWebWormStore(env);
  if (!store) {
    return { ok: true, records: 0, head_hash: WEB_AUDIT_GENESIS_HASH, issues: [] };
  }
  return store.verify();
}

export function verifyWebWormLogEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<WebAuditVerifyResult, Error> {
  return Effect.tryPromise({
    try: () => verifyWebWormLogImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link verifyWebWormLogEffect} for Effect callers. */
export async function verifyWebWormLog(
  env: NodeJS.ProcessEnv = process.env
): Promise<WebAuditVerifyResult> {
  return Effect.runPromise(verifyWebWormLogEffect(env));
}
