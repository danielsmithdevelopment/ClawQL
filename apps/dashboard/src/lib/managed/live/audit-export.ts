/**
 * Managed console verifiable audit chain export (`GET /org/audit/export`, T35-5).
 *
 * Gates:
 *   - Billing admin (`assertSessionBillingAdminEffect`)
 *   - Fresh sign-in within 5 minutes (`AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS`)
 *   - Rate limit (`route: "audit-export"`) + `Cache-Control: no-store`
 *   - Audited (`action: "org.audit_export"`)
 *   - Parts of 20,000 entries, each at most 50 MiB uncompressed
 *
 * Output bundle (`application/zip` default, or `?format=json`):
 *   - `manifest.json`: export metadata, live chain verification result, limits
 *   - `entries-decrypted.json`: decrypted entries for admins with `noteId`
 *     resolved to current document title or `"Deleted document"`, omitting
 *     details about other users' private items (T43)
 *   - `audit-chain.raw.jsonl`: raw encrypted durable entries with `seq`,
 *     `prev_hash`, `prevHash`, `hash`, `cryptoVersion`, `encryptedDetails`
 *   - `verify-audit-chain.mjs`: standalone zero-dependency Node.js script that
 *     verifies every hash link offline without needing the Vault key
 */
import {
  HASH_CHAIN_GENESIS,
  sanitizeOrgIdEffect,
  verifyHashChain,
} from "clawql-core";
import { Effect } from "effect";
import { strToU8, zipSync } from "fflate";

import { accessTokenAuthTimeSec, recentAuthSatisfied } from "@/lib/managed/approve-webauthn";
import {
  hydrateRawAuditRecord,
  isEncryptedAuditChainRecord,
  loadRawManagedAuditChainRecordsEffect,
  readManagedAuditChainLastSeqEffect,
  readOrgAuditKeyStatusEffect,
  type ManagedAuditChainRawRecord,
  type OrgAuditKeyReadResult,
} from "@/lib/managed/live/audit-chain";
import {
  loadAuditDisplayResolutionContextEffect,
  resolveAuditEntryForDisplay,
} from "@/lib/managed/live/audit-document-resolve";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
import type { ManagedSession } from "@/lib/managed/session";

export {
  AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS,
  AUDIT_EXPORT_MAX_BYTES,
  AUDIT_EXPORT_PART_ENTRIES,
  ORG_DELETE_AUDIT_RETENTION_NOTICE,
} from "./audit-export-copy";

import {
  AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS,
  AUDIT_EXPORT_MAX_BYTES,
  AUDIT_EXPORT_PART_ENTRIES,
} from "./audit-export-copy";

export class AuditExportError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "AuditExportError";
    this.status = status;
    this.code = code;
  }
}

export type AuditExportDecryptedEntry = {
  readonly id: string;
  readonly entryId: string;
  readonly orgId: string;
  readonly timestamp: string;
  readonly time: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly result: "ok" | "warn" | "danger";
  readonly severity: "ok" | "warn" | "danger";
  readonly seq: number;
  readonly prevHash: string;
  readonly hash: string;
  readonly cryptoVersion?: "v1";
  readonly documentTitle?: string;
  readonly privateRedacted?: boolean;
  readonly cryptoShredded?: boolean;
  readonly decryptionFailed?: boolean;
};

export type AuditExportBundlePayload = {
  readonly manifest: {
    readonly version: 1;
    readonly kind: "clawql_org_audit_export";
    readonly exportedAt: string;
    readonly orgId: string;
    readonly orgName: string;
    readonly exportedBy: {
      readonly userId: string;
      readonly email: string;
      readonly role: string;
    };
    readonly entryCount: number;
    /** Which part of the log this is. A log of up to 20,000 entries has one part. */
    readonly part: {
      readonly number: number;
      readonly of: number;
      readonly firstSeq: number;
      readonly lastSeq: number;
      readonly totalEntries: number;
    };
    readonly privateEntriesRedacted: number;
    readonly decryptionFailureCount: number;
    readonly chainVerification: {
      readonly ok: boolean;
      readonly records: number;
      readonly headHash: string;
      readonly fromGenesis: boolean;
      readonly issues: readonly { readonly seq: number; readonly reason: string }[];
    };
    readonly limits: {
      readonly maxEntries: number;
      readonly maxBytes: number;
    };
    readonly notes: readonly string[];
  };
  readonly entries: readonly AuditExportDecryptedEntry[];
  readonly rawChain: readonly ManagedAuditChainRawRecord[];
  readonly verifyScript: string;
};

export type AuditExportZipResult = {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType: "application/zip";
  readonly payload: AuditExportBundlePayload;
};

/**
 * Standalone zero-dependency Node.js verifier included in every audit export.
 * Verifies canonical-JSON SHA-256 hash links over `audit-chain.raw.jsonl`
 * without needing any decryption key.
 */
export const VERIFY_AUDIT_CHAIN_SCRIPT = `#!/usr/bin/env node
/**
 * Standalone ClawQL / Ontologiql audit hash-chain verifier.
 *
 * Usage:
 *   node verify-audit-chain.mjs [path/to/audit-chain.raw.jsonl ...]
 *
 * An export in several parts: give the files of all parts, in order. To check a
 * later part alone, add --later-part. That does not prove that earlier entries exist.
 *
 * Verifies genesis, contiguous sequence numbers, prev_hash linkage, and
 * canonical-JSON SHA-256 hashes over the raw (encrypted) entries. Works
 * offline with zero dependencies and without the organization's Vault key.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const laterPart = process.argv.includes("--later-part");
const GENESIS = ${JSON.stringify(HASH_CHAIN_GENESIS)};

function sortKeys(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    out[key] = sortKeys(value[key]);
  }
  return out;
}

function recomputeHash(record) {
  const { hash: _h, backendAcks: _a, teeSignature: _t, ...content } = record;
  const canonical = JSON.stringify(sortKeys(content));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function verifyChain(records) {
  if (records.length === 0) {
    return { ok: true, records: 0, headHash: GENESIS, fromGenesis: true, issues: [] };
  }
  const issues = [];
  const fromGenesis = records[0].prev_hash === GENESIS;
  if (!fromGenesis && !laterPart) {
    issues.push({ seq: records[0].seq, reason: "chain does not start at genesis" });
  }
  let expectedPrev = records[0].prev_hash;
  let expectedSeq = records[0].seq;
  for (const record of records) {
    if (record.seq !== expectedSeq) {
      issues.push({ seq: record.seq, reason: \`expected seq \${expectedSeq}, got \${record.seq}\` });
    }
    if (record.prev_hash !== expectedPrev) {
      issues.push({ seq: record.seq, reason: \`prev_hash mismatch at seq \${record.seq}\` });
    }
    if (typeof record.prevHash === "string" && record.prevHash !== record.prev_hash) {
      issues.push({ seq: record.seq, reason: \`prevHash/prev_hash mismatch at seq \${record.seq}\` });
    }
    const computed = recomputeHash(record);
    if (record.hash !== computed) {
      issues.push({ seq: record.seq, reason: \`hash mismatch at seq \${record.seq}\` });
    }
    expectedPrev = record.hash;
    expectedSeq = record.seq + 1;
  }
  return {
    ok: issues.length === 0,
    records: records.length,
    headHash: records[records.length - 1].hash,
    fromGenesis,
    issues,
  };
}

const files = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const records = (files.length > 0 ? files : ["audit-chain.raw.jsonl"])
  .map((file) => readFileSync(resolve(file), "utf8"))
  .join("\\n")
  .split("\\n")
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const result = verifyChain(records);
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
`;

const freshSignInOrFail = (
  session: ManagedSession,
  env: NodeJS.ProcessEnv
): Effect.Effect<void, AuditExportError> =>
  Effect.gen(function* () {
    const authTime =
      accessTokenAuthTimeSec(session.accessToken) ??
      (session.mode === "mock" ? Math.floor(Date.now() / 1000) : undefined);
    const maxAgeRaw =
      env.CLAWQL_AUDIT_EXPORT_MAX_AUTH_AGE_SECONDS?.trim() ||
      env.CLAWQL_ORG_EXPORT_MAX_AUTH_AGE_SECONDS?.trim();
    const maxAge =
      maxAgeRaw && Number.isFinite(Number(maxAgeRaw))
        ? Math.floor(Number(maxAgeRaw))
        : AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS;
    if (!recentAuthSatisfied(authTime, maxAge)) {
      yield* appendManagedAuditRuntimeEffect(
        {
          orgId: session.orgId,
          actor: session.displayName || session.email,
          action: "org.audit_export",
          outcome: "Asked to sign in again before exporting the audit chain",
          tone: "warn",
        },
        env
      );
      return yield* Effect.fail(
        new AuditExportError(
          "Sign in again within the last 5 minutes before exporting the audit log.",
          401,
          "reauthentication_required"
        )
      );
    }
  });

export const buildOrgAuditExportEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
  /** Counted from 1. */
  readonly part?: number;
  readonly partEntries?: number;
}): Effect.Effect<AuditExportZipResult, AuditExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;

    const orgId = yield* sanitizeOrgIdEffect(input.session.orgId).pipe(
      Effect.mapError(
        (err) =>
          new AuditExportError(
            err.detail ?? `Invalid org id for audit export (${err.reason})`,
            400,
            "org_invalid"
          )
      )
    );

    // Billing admin gate (enforced beyond console admin role).
    yield* assertSessionBillingAdminEffect({
      orgId,
      session: input.session,
      env,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new AuditExportError(
            cause instanceof Error && cause.message
              ? cause.message
              : "Only a billing admin can export the organization audit log.",
            403,
            "billing_admin_required"
          )
      )
    );

    // Fresh sign-in gate (5 minutes).
    yield* freshSignInOrFail(input.session, env);

    const part = input.part ?? 1;
    const partEntries = input.partEntries ?? AUDIT_EXPORT_PART_ENTRIES;
    const afterSeq = (part - 1) * partEntries;
    const rawRecords = yield* loadRawManagedAuditChainRecordsEffect({
      orgId,
      env,
      afterSeq,
      limit: partEntries,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new AuditExportError(
            cause.message || "Could not load audit chain",
            500,
            "export_read_failed"
          )
      )
    );

    const lastSeq = yield* readManagedAuditChainLastSeqEffect({ orgId, env }).pipe(
      Effect.mapError((cause) => new AuditExportError(cause.message, 500, "export_read_failed"))
    );
    const totalEntries = Math.max(lastSeq, afterSeq + rawRecords.length);
    const parts = Math.max(1, Math.ceil(totalEntries / partEntries));
    if (part > parts) {
      return yield* Effect.fail(
        new AuditExportError(`The audit log has ${parts} parts.`, 404, "export_part_not_found")
      );
    }

    const hasEncrypted = rawRecords.some((row) => isEncryptedAuditChainRecord(row));
    let keyStatus: OrgAuditKeyReadResult = { status: "key_destroyed" };
    if (hasEncrypted) {
      keyStatus = yield* readOrgAuditKeyStatusEffect(orgId, env);
      if (
        keyStatus.status === "vault_unavailable" ||
        keyStatus.status === "key_missing_unexpected"
      ) {
        return yield* Effect.fail(
          new AuditExportError(
            "Audit decryption service is temporarily unavailable. Try again shortly.",
            503,
            "vault_unavailable"
          )
        );
      }
    }

    const resolutionCtx = yield* loadAuditDisplayResolutionContextEffect({ orgId, env });
    let privateEntriesRedacted = 0;
    let decryptionFailureCount = 0;

    const entries: AuditExportDecryptedEntry[] = rawRecords.map((raw) => {
      const hydrated = hydrateRawAuditRecord(raw, keyStatus);
      if (hydrated.decryptionFailed) {
        decryptionFailureCount += 1;
      }
      const resolved = resolveAuditEntryForDisplay(
        hydrated,
        resolutionCtx,
        input.session.userId
      );
      if (resolved.privateRedacted) {
        privateEntriesRedacted += 1;
      }
      return {
        id: hydrated.id,
        entryId: hydrated.entryId,
        orgId: hydrated.orgId,
        timestamp: hydrated.timestamp,
        time: resolved.time,
        actor: resolved.actor,
        action: resolved.action,
        outcome: resolved.outcome,
        result: hydrated.result,
        severity: hydrated.severity,
        seq: hydrated.seq,
        prevHash: hydrated.prevHash,
        hash: hydrated.hash,
        ...(hydrated.cryptoVersion ? { cryptoVersion: hydrated.cryptoVersion } : {}),
        ...(resolved.documentTitle ? { documentTitle: resolved.documentTitle } : {}),
        ...(resolved.privateRedacted ? { privateRedacted: true } : {}),
        ...(hydrated.cryptoShredded ? { cryptoShredded: true } : {}),
        ...(hydrated.decryptionFailed ? { decryptionFailed: true } : {}),
      };
    });

    const verified = verifyHashChain(
      rawRecords as ReadonlyArray<ManagedAuditChainRawRecord & Record<string, unknown>>,
      { requireGenesis: part === 1 }
    );

    const exportedAt = new Date().toISOString();
    const manifest = {
      version: 1 as const,
      kind: "clawql_org_audit_export" as const,
      exportedAt,
      orgId,
      orgName: input.session.orgName,
      exportedBy: {
        userId: input.session.userId,
        email: input.session.email,
        role: input.session.role,
      },
      entryCount: rawRecords.length,
      part: {
        number: part,
        of: parts,
        firstSeq: rawRecords[0]?.seq ?? 0,
        lastSeq: rawRecords.at(-1)?.seq ?? 0,
        totalEntries,
      },
      privateEntriesRedacted,
      decryptionFailureCount,
      chainVerification: {
        ok: verified.ok,
        records: verified.records,
        headHash: verified.head_hash,
        fromGenesis: verified.fromGenesis,
        issues: verified.issues,
      },
      limits: {
        maxEntries: AUDIT_EXPORT_PART_ENTRIES,
        maxBytes: AUDIT_EXPORT_MAX_BYTES,
      },
      notes: [
        "entries-decrypted.json contains decrypted entries with document noteIds resolved to current titles (or \"Deleted document\" when erased).",
        "Details about other people's private notes and private Agent Chat threads are omitted from entries-decrypted.json.",
        "audit-chain.raw.jsonl contains the exact raw sealed entries (including encryptedDetails, seq, prev_hash, prevHash, and hash).",
        "Run `node verify-audit-chain.mjs audit-chain.raw.jsonl` to independently verify every SHA-256 hash link offline without any decryption key.",
        ...(parts > 1
          ? [
              "This is one part of a longer log. To check all of it, run the script with the raw files of all parts, in order.",
            ]
          : []),
      ],
    };

    const manifestBytes = strToU8(`${JSON.stringify(manifest, null, 2)}\n`);
    const decryptedBytes = strToU8(`${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
    const rawJsonlText =
      rawRecords.length > 0 ? `${rawRecords.map((r) => JSON.stringify(r)).join("\n")}\n` : "";
    const rawJsonlBytes = strToU8(rawJsonlText);
    const verifyScriptBytes = strToU8(VERIFY_AUDIT_CHAIN_SCRIPT);

    const totalUncompressed =
      manifestBytes.byteLength +
      decryptedBytes.byteLength +
      rawJsonlBytes.byteLength +
      verifyScriptBytes.byteLength;
    if (totalUncompressed > AUDIT_EXPORT_MAX_BYTES) {
      return yield* Effect.fail(
        new AuditExportError(
          `Audit export exceeds the ${Math.floor(AUDIT_EXPORT_MAX_BYTES / (1024 * 1024))} MiB size limit.`,
          413,
          "export_limit_exceeded"
        )
      );
    }

    const bytes = yield* Effect.try({
      try: () =>
        zipSync(
          {
            "manifest.json": manifestBytes,
            "entries-decrypted.json": decryptedBytes,
            "audit-chain.raw.jsonl": rawJsonlBytes,
            "verify-audit-chain.mjs": verifyScriptBytes,
          },
          { level: 6 }
        ),
      catch: (cause) =>
        new AuditExportError(
          cause instanceof Error ? cause.message : "Failed to zip audit export",
          500,
          "export_zip_failed"
        ),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId,
        actor: input.session.displayName || input.session.email,
        action: "org.audit_export",
        outcome: `Exported verifiable audit chain (${rawRecords.length} entries, ${privateEntriesRedacted} private redacted${parts > 1 ? `, part ${part} of ${parts}` : ""})`,
        tone: "ok",
      },
      env
    );

    const day = exportedAt.slice(0, 10);
    return {
      filename: `clawql-audit-export-${orgId}-${day}${parts > 1 ? `-part-${part}-of-${parts}` : ""}.zip`,
      bytes,
      contentType: "application/zip" as const,
      payload: {
        manifest,
        entries,
        rawChain: rawRecords,
        verifyScript: VERIFY_AUDIT_CHAIN_SCRIPT,
      },
    };
  });
