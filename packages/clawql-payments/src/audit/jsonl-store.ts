import { appendToAuditFile, missingSavedHead, readAuditFile } from "clawql-core";
import { writeFileSync } from "node:fs";
import {
  sealPaymentWormRecord,
  toPaymentWormEntry,
  verifyPaymentAuditChain,
  type PaymentAuditVerifyResult,
  type PaymentWormRecord,
} from "./chain.js";
import type { PaymentWormEntry } from "./events.js";
import { resolvePaymentAuditJsonlPath, resolvePaymentAuditMetaPath } from "../config/paths.js";
import type { PaymentAuditStore } from "./store.js";
import { isPaymentAuditFsyncEnabled } from "./store.js";

export class JsonlPaymentAuditStore implements PaymentAuditStore {
  constructor(
    private readonly jsonlPath: string,
    private readonly metaPath: string,
    private readonly fsync: boolean
  ) {}

  async append(entry: PaymentWormEntry): Promise<PaymentWormRecord> {
    return appendToAuditFile<PaymentWormRecord>({
      path: this.jsonlPath,
      headPath: this.metaPath,
      fsync: this.fsync,
      ownerOnly: true,
      seal: (head) => sealPaymentWormRecord({ entry, seq: head.seq + 1, prev_hash: head.hash }),
    });
  }

  async list(limit = 100): Promise<PaymentWormEntry[]> {
    return (await this.listRecords(limit)).map(toPaymentWormEntry);
  }

  /** Readable entries only. `verify` reports the ones that cannot be read. */
  async listRecords(limit = 100): Promise<PaymentWormRecord[]> {
    if (limit <= 0) return [];
    const { records } = await readAuditFile(this.jsonlPath);
    return (records as readonly PaymentWormRecord[]).slice(-limit);
  }

  async verify(): Promise<PaymentAuditVerifyResult> {
    const { records, unreadable } = await readAuditFile(this.jsonlPath);
    const result = verifyPaymentAuditChain([...(records as readonly PaymentWormRecord[])]);
    const missing = await missingSavedHead(this.metaPath, records);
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
    for (const path of [this.jsonlPath, this.metaPath]) {
      try {
        writeFileSync(path, "", { mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}

export function createJsonlPaymentAuditStore(
  env: NodeJS.ProcessEnv = process.env
): JsonlPaymentAuditStore {
  return new JsonlPaymentAuditStore(
    resolvePaymentAuditJsonlPath(env),
    resolvePaymentAuditMetaPath(env),
    isPaymentAuditFsyncEnabled(env)
  );
}
