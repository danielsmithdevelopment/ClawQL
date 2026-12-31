/**
 * Company audit chain entries for tool calls (Postgres).
 *
 * Each append locks the company's chain. With many sessions of one company that would use up the
 * connection pool, so one process writes one batch per company at a time.
 */

import {
  appendPostgresAuditChainRecords,
  getOrCreateOrgAuditKeyEffect,
  sealEncryptedAuditChainRecord,
  type AuditActionName,
} from "clawql-core";
import { Effect } from "effect";

/** Vault is asked for a company's key at most this often. */
const KEY_REUSE_MS = 30_000;
const BATCH_MAX = 100;

export type ToolCallChainEntry = {
  readonly id: string;
  readonly action: AuditActionName;
  readonly tone: "ok" | "warn";
  readonly actor: string;
  readonly outcome: string;
  readonly writtenAt: string;
  readonly details: Readonly<Record<string, unknown>>;
};

type Waiting = {
  readonly entry: ToolCallChainEntry;
  readonly done: () => void;
  readonly failed: (cause: unknown) => void;
};

const queues = new Map<string, Waiting[]>();

async function writeBatch(orgId: string, batch: readonly Waiting[]): Promise<void> {
  const env = process.env;
  const key = await Effect.runPromise(
    getOrCreateOrgAuditKeyEffect(orgId, env, { reuseKeyMs: KEY_REUSE_MS })
  );
  await appendPostgresAuditChainRecords({
    orgId,
    env,
    records: batch.map(({ entry }) => ({
      recordId: entry.id,
      seal: (tip) =>
        sealEncryptedAuditChainRecord({
          ...entry,
          details: Object.fromEntries(
            Object.entries(entry.details).filter(([, value]) => value !== undefined)
          ),
          orgId,
          time: entry.writtenAt.slice(11, 19),
          seq: tip.seq + 1,
          prevHash: tip.hash,
          key,
        }),
    })),
  });
}

async function writeQueue(orgId: string, queue: Waiting[]): Promise<void> {
  while (queue.length > 0) {
    const batch = queue.splice(0, BATCH_MAX);
    try {
      await writeBatch(orgId, batch);
      for (const waiting of batch) waiting.done();
    } catch (cause) {
      for (const waiting of batch) waiting.failed(cause);
    }
  }
  queues.delete(orgId);
}

/** Resolves once the entry is committed. Entries keep the order in which they were added. */
export const appendToolCallToCompanyChain = (
  orgIdRaw: string,
  entry: ToolCallChainEntry
): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: () =>
      new Promise<void>((done, failed) => {
        const orgId = orgIdRaw.trim().toLowerCase();
        const running = queues.get(orgId);
        const queue = running ?? [];
        queue.push({ entry, done, failed });
        if (running) return;
        queues.set(orgId, queue);
        void writeQueue(orgId, queue);
      }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
