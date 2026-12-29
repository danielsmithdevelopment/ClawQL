/**
 * T35-1 — Managed console org & member data export.
 *
 * - Single source of truth: uses `COMPANY_DATA_REGISTRY` (`allow` + `allow_cleaned`)
 *   as the ONLY allow-list. Anything not exportable in `COMPANY_DATA_REGISTRY` on
 *   disk or in `clawql_state` is omitted and recorded by category/redacted pattern
 *   in `export-report.json`.
 * - Fail-closed reads: any error reading `agent-chat-private-threads.json`,
 *   `listPostgresJsonStatePathsForOrg`, `readDocumentJobsEffect`, `getOrg`, or
 *   any allow-listed store FAILS the export instead of silently dropping data.
 * - Unreadable/undecryptable threads are omitted completely and recorded by opaque
 *   thread ID under `skippedUnreadable` in `export-report.json`.
 * - Streams one thread at a time to `threads/<id>.json` (no duplicate
 *   `threads/agent-sessions.json` and no holding all threads in memory).
 * - Encrypts the streamed zip directly to disk using chunked authenticated
 *   AES-256-GCM (`.exports/<exportId>.zip.enc`) and stream-decrypts on download.
 * - Tracks `lastHeartbeatAt` while running, marks stuck running jobs (>=10 min
 *   without heartbeat) as failed, sweeps expired (>24h) archives & leftover
 *   `*.tmp-*` files across all companies hourly (`ensureOrgExportCleanupSweeperStarted`).
 */
import { recordCrossOrgRefusalMetric } from "clawql-api";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";

import {
  COMPANY_DATA_REGISTRY,
  CONNECTION_SECRETS_ENC_PREFIX,
  decryptAgentSessionThread,
  deleteJsonObjectFile,
  findCompanyDataStoreForStatePath,
  isCompanyDataExportablePolicy,
  isSafeAgentSessionId,
  listPostgresDocumentJobRecords,
  listPostgresJsonObjectsByPrefix,
  listPostgresJsonStatePaths,
  listPostgresJsonStatePathsForOrg,
  OrgIdPathError,
  readJsonObjectFile,
  resolveContainedOrgHomeEffect,
  resolveConnectionSecretsKeyMaterial,
  sanitizeOrgIdEffect,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
  updateJsonObject,
  writeJsonObjectFileAtomic,
  type CompanyDataStoreEntry,
} from "clawql-core";
import { canReadNoteMarkdown } from "clawql-memory/visibility/can-read-note";
import {
  isSharedCatalogPath,
  redactCatalogMarkdownForRequester,
} from "clawql-memory/visibility/catalog-redact";
import { PRIVATE_THREAD_FILE } from "clawql-memory/visibility/private-thread";
import { getOrg, type OrgRecord } from "clawql-payments";
import { Effect } from "effect";
import { strToU8, Zip, ZipDeflate, ZipPassThrough, type ZipInputFile } from "fflate";

import { sessionIsAdmin } from "@/lib/api-auth";
import { accessTokenAuthTimeSec, recentAuthSatisfied } from "@/lib/managed/approve-webauthn";
import { listManagedAuditEffect } from "@/lib/managed/live/audit";
import {
  isValidJob,
  readDocumentJobsEffect,
  sanitizeDocumentJobForApi,
  type DocumentConversionJob,
  type PublicDocumentConversionJob,
} from "@/lib/managed/live/document-jobs";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import type { ManagedSession } from "@/lib/managed/session";

/** Match org-delete / KEY-09 default (5 minutes). */
export const ORG_EXPORT_FRESH_SIGN_IN_SECONDS = 300;

/** Download links and stored encrypted export archives expire after 24 hours. */
export const ORG_EXPORT_EXPIRY_MS = 24 * 60 * 60 * 1000;

/** Periodic cleanup sweep across all orgs (1 hour). */
export const ORG_EXPORT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Heartbeat update interval while an export job is running (30 seconds). */
export const ORG_EXPORT_HEARTBEAT_INTERVAL_MS = 30_000;

/** A running export job with no heartbeat for 10 minutes is marked failed and its temp file removed. */
export const ORG_EXPORT_STUCK_RUNNING_MS = 10 * 60 * 1000;

/** Orphan temp files older than 10 minutes are deleted during cleanup. */
export const ORG_EXPORT_TEMP_MAX_AGE_MS = 10 * 60 * 1000;

/** Keep expired job tombstones for 7 days so expired links return 410 Gone instead of 404. */
const ORG_EXPORT_TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const SAFE_EXPORT_ID_RE = /^exp_[a-z0-9_-]{8,96}$/i;
const SAFE_ORIGINAL_REL_RE = /^Documents\/([a-f0-9]{64})\.([a-z0-9]{1,12})$/i;
const SAFE_PAGE_IMAGE_REL_RE = /^Documents\/pages\/([a-f0-9]{64})\/page-(\d+)\.png$/i;
const AGENT_SESSION_THREAD_REL_RE = /^Dashboard\/agent-sessions\/([^/]+)\.json$/;
const LEGACY_CHAT_THREAD_META_REL_RE = /^Dashboard\/chats\/threads\/([^/]+)\/meta\.json$/;
const SOURCE_SPEC_REL_RE = /^sources\/([^/]+)\/(spec|introspection|openapi)\.json$/;
const TEMP_ARTIFACT_RE = /^(exp_[a-z0-9_-]{8,96})\.zip(?:\.enc)?\.tmp-/i;
const ALREADY_COMPRESSED_EXT_RE =
  /\.(pdf|png|jpe?g|gif|webp|avif|zip|gz|bz2|xz|7z|docx|xlsx|pptx|mp4|mov|webm|mp3|ogg|woff2?)$/i;

/** Chunked authenticated AES-256-GCM at-rest container magic (`CQEX1`). */
export const ORG_EXPORT_ENC_MAGIC = Buffer.from("CQEX1", "ascii");
const ORG_EXPORT_ENC_HEADER_BYTES = ORG_EXPORT_ENC_MAGIC.length + 16 + 8; // 5 + 16 salt + 8 noncePrefix = 29
const ORG_EXPORT_ENC_CHUNK_BYTES = 64 * 1024;
const ORG_EXPORT_ENC_TAG_BYTES = 16;

export type OrgExportScope = "org" | "self";

export type OrgExportRegistryScope = "shared_and_self" | "org_admin_only";

/**
 * Explicit mapping from every exportable `COMPANY_DATA_REGISTRY` entry ID
 * (`exportPolicy: "allow" | "allow_cleaned"`) to its export access scope.
 * `COMPANY_DATA_REGISTRY` is the SINGLE source of truth for what may be exported.
 */
export const EXPORT_SCOPE_BY_REGISTRY_ID: Readonly<Record<string, OrgExportRegistryScope>> = {
  "state.org.agent_sessions": "shared_and_self",
  "state.org.legacy_chats": "shared_and_self",
  "state.org.memory_uploads": "shared_and_self",
  "pg.clawql_document_jobs": "shared_and_self",
  "fs.document_jobs_disk": "shared_and_self",
  "fs.memory_notes": "shared_and_self",
  "fs.documents_originals": "shared_and_self",
  "fs.documents_page_images": "shared_and_self",
  "state.org.dashboard_settings_and_policy": "org_admin_only",
  "state.org.connections_metadata": "org_admin_only",
  "state.org.review_evidence": "org_admin_only",
  "state.org.sources_specs": "org_admin_only",
  "state.org.gateway_network_sandbox_config": "org_admin_only",
  "state.org.org_credits": "org_admin_only",
  "state.org.api_keys": "org_admin_only",
  "state.org.runners": "org_admin_only",
};

export const EXPORTED_COMPANY_DATA_REGISTRY_IDS: readonly string[] = Object.keys(
  EXPORT_SCOPE_BY_REGISTRY_ID
).sort();

export type OrgExportOmittedCategory =
  | "secrets"
  | "push_devices"
  | "databases"
  | "staging"
  | "partial_replies"
  | "rpc_transport"
  | "terminals"
  | "previews"
  | "workspaces"
  | "exports"
  | "private_index"
  | "admin_only_in_self_scope"
  | "ownerless_legacy_chat"
  | "unreferenced_original"
  | "unallowlisted";

export type OrgExportOmittedPrivateCounts = {
  readonly notes: number;
  readonly threads: number;
  readonly documents: number;
  readonly originals: number;
  readonly pageImages: number;
  readonly jobs: number;
  readonly total: number;
};

export type OrgExportSkippedFile = {
  readonly path: string;
  readonly reason: string;
};

export type OrgExportIncludedCounts = {
  readonly notes: number;
  readonly threads: number;
  readonly documents: number;
  readonly originals: number;
  readonly pageImages: number;
  readonly jobs: number;
  readonly settings: number;
  readonly connections: number;
  readonly billingAndAccess: number;
  readonly configAndSources: number;
  readonly legacyChats: number;
  readonly audit: number;
  readonly totalEntries: number;
  readonly uncompressedBytes: number;
};

export type OrgExportReport = {
  readonly version: 2;
  readonly kind: "clawql_org_data_export_report";
  readonly exportId: string;
  readonly scope: OrgExportScope;
  readonly exportedAt: string;
  readonly expiresAt: string;
  readonly orgId: string;
  readonly orgName: string;
  readonly exportedBy: {
    readonly userId: string;
    readonly email: string;
    readonly role: string;
  };
  readonly storageMode: "postgres" | "disk";
  readonly encryptedAtRest: true;
  readonly registryStoreIds: readonly string[];
  readonly includedFiles: readonly string[];
  readonly includedCounts: OrgExportIncludedCounts;
  readonly redactedFieldCount: number;
  readonly omittedPaths: readonly string[];
  readonly omittedCategories: Readonly<Record<string, number>>;
  readonly omittedOtherMembersPrivateItems: OrgExportOmittedPrivateCounts;
  readonly omittedOwnerlessLegacyChats: number;
  readonly skippedUnreadable: readonly OrgExportSkippedFile[];
  readonly notes: readonly string[];
};

export type OrgExportJobStatus = "queued" | "running" | "ready" | "failed" | "expired";

export type OrgExportJob = {
  readonly version: 1;
  readonly exportId: string;
  readonly orgId: string;
  readonly orgName: string;
  readonly scope: OrgExportScope;
  readonly requestedByUserId: string;
  readonly requestedByEmail: string;
  readonly requestedByDisplayName: string;
  readonly requestedByRole: string;
  readonly status: OrgExportJobStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly lastHeartbeatAt?: string;
  readonly finishedAt?: string;
  readonly expiresAt: string;
  readonly filename: string;
  /** Exact decrypted zip byte length (used for Content-Length during streamed decryption). */
  readonly sizeBytes?: number;
  /** Encrypted `.zip.enc` byte length on disk. */
  readonly encryptedSizeBytes?: number;
  readonly report?: OrgExportReport;
  readonly error?: string;
  readonly errorCode?: string;
};

export type OrgExportResult = {
  readonly exportId: string;
  readonly scope: OrgExportScope;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType: "application/zip";
  readonly expiresAt: string;
  readonly artifactPath: string;
  readonly fileCount: number;
  readonly redactedFieldCount: number;
  readonly skippedFiles: number;
  readonly skipped: readonly OrgExportSkippedFile[];
  readonly report: OrgExportReport;
};

export type OrgExportDownloadHandle = {
  readonly job: OrgExportJob;
  readonly orgId: string;
  readonly exportId: string;
  readonly artifactPath: string;
  readonly sizeBytes: number;
  readonly encryptedSizeBytes: number;
  readonly filename: string;
  readonly contentType: "application/zip";
  readonly env: NodeJS.ProcessEnv;
};

/** Optional dependency overrides for deterministic fault-injection unit tests. */
export type OrgExportDeps = {
  readonly readJsonObjectFile?: typeof readJsonObjectFile;
  readonly writeJsonObjectFileAtomic?: typeof writeJsonObjectFileAtomic;
  readonly updateJsonObject?: typeof updateJsonObject;
  readonly listPostgresJsonStatePathsForOrg?: typeof listPostgresJsonStatePathsForOrg;
  readonly readDocumentJobsEffect?: typeof readDocumentJobsEffect;
  readonly getOrg?: typeof getOrg;
  readonly listManagedAuditEffect?: typeof listManagedAuditEffect;
  readonly heartbeatIntervalMs?: number;
};

export class OrgExportError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "OrgExportError";
    this.status = status;
    this.code = code;
  }
}

/** JSON object keys whose values must never leave the server as plaintext. */
const SECRET_FIELD_RE =
  /^(secret|password|passwd|passphrase|token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|raw[_-]?secret|api[_-]?key|bearer|authorization|credential|credentials|hmac[_-]?key|purchase[_-]?token|encrypted[_-]?secrets)$/i;

/** Prefix / last-four already shown in the console are allowed. Hashes/salt are omitted. */
const ALLOWED_SECRET_ADJACENT_RE = /^(keyPrefix|key_prefix|prefix|lastFour|last_four|id)$/i;

/** Credential-adjacent fields that must be dropped entirely from exports. */
const OMIT_FIELD_RE =
  /^(secretHash|secret_hash|salt|tokenHash|token_hash|codeHash|code_hash|hmacKey|hmac_key|encryptedSecrets|storeOriginalTransactionId|stripeCheckoutSessionId|purchaseToken|purchase_token|receipt|receiptData)$/i;

const ENCRYPTED_SECRET_VALUE_RE = /^(?:clawql-conn-v\d+:|enc:v\d+:)/i;

function isEncryptedSecretString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value.startsWith(CONNECTION_SECRETS_ENC_PREFIX) || ENCRYPTED_SECRET_VALUE_RE.test(value))
  );
}

const REDACTED = "[REDACTED]";

const OMITTED_DIR_PATTERNS: ReadonlyArray<{
  readonly prefix: string;
  readonly category: OrgExportOmittedCategory;
  readonly redactedPattern: string;
}> = [
  { prefix: "vault", category: "secrets", redactedPattern: "vault/*" },
  { prefix: ".clawql/note-keys", category: "secrets", redactedPattern: ".clawql/note-keys/*" },
  { prefix: ".clawql/worm-hmac", category: "secrets", redactedPattern: ".clawql/worm-hmac/*" },
  { prefix: "Documents/.staging", category: "staging", redactedPattern: "Documents/.staging/*" },
  {
    prefix: "Dashboard/agent-chat-partials",
    category: "partial_replies",
    redactedPattern: "Dashboard/agent-chat-partials/*",
  },
  {
    prefix: "Dashboard/agent-chat-cloud-turn",
    category: "partial_replies",
    redactedPattern: "Dashboard/agent-chat-cloud-turn/*",
  },
  {
    prefix: "agent-chat-cloud-turn",
    category: "partial_replies",
    redactedPattern: "agent-chat-cloud-turn/*",
  },
  {
    prefix: "Dashboard/runner-channel",
    category: "rpc_transport",
    redactedPattern: "Dashboard/runner-channel/*",
  },
  {
    prefix: "Dashboard/runner-channel-watch",
    category: "rpc_transport",
    redactedPattern: "Dashboard/runner-channel-watch/*",
  },
  {
    prefix: "Dashboard/agent-chat-control-results",
    category: "rpc_transport",
    redactedPattern: "Dashboard/agent-chat-control-results/*",
  },
  {
    prefix: "Dashboard/approve-challenges",
    category: "rpc_transport",
    redactedPattern: "Dashboard/approve-challenges/*",
  },
  {
    prefix: "Dashboard/console-sessions",
    category: "rpc_transport",
    redactedPattern: "Dashboard/console-sessions/*",
  },
  {
    prefix: "Dashboard/agent-chat-terminals",
    category: "terminals",
    redactedPattern: "Dashboard/agent-chat-terminals/*",
  },
  {
    prefix: "Dashboard/agent-chat-terminal-chunks",
    category: "terminals",
    redactedPattern: "Dashboard/agent-chat-terminal-chunks/*",
  },
  {
    prefix: "Dashboard/agent-chat-terminal-cleanup",
    category: "terminals",
    redactedPattern: "Dashboard/agent-chat-terminal-cleanup/*",
  },
  {
    prefix: "Dashboard/agent-chat-terminal-cleanup-index",
    category: "terminals",
    redactedPattern: "Dashboard/agent-chat-terminal-cleanup-index/*",
  },
  {
    prefix: "Dashboard/agent-chat-previews",
    category: "previews",
    redactedPattern: "Dashboard/agent-chat-previews/*",
  },
  {
    prefix: "Dashboard/agent-workspaces",
    category: "workspaces",
    redactedPattern: "Dashboard/agent-workspaces/*",
  },
  {
    prefix: "Dashboard/repo-bases",
    category: "workspaces",
    redactedPattern: "Dashboard/repo-bases/*",
  },
  {
    prefix: "Dashboard/pi-agent",
    category: "workspaces",
    redactedPattern: "Dashboard/pi-agent/*",
  },
  {
    prefix: "Dashboard/agent-checkpoints",
    category: "workspaces",
    redactedPattern: "Dashboard/agent-checkpoints/*",
  },
  {
    prefix: ".exports",
    category: "exports",
    redactedPattern: ".exports/*",
  },
  {
    prefix: "Dashboard/org-exports",
    category: "exports",
    redactedPattern: "Dashboard/org-exports/*",
  },
];

export const resolveClawqlHomeForExport = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");

const mapOrgIdPathError = (err: OrgIdPathError): OrgExportError =>
  new OrgExportError(
    err.detail ?? `invalid org id for export (${err.reason})`,
    400,
    err.reason === "path_escape" ? "path_escape" : "org_invalid"
  );

export const resolveOrgExportRootEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const home = resolveClawqlHomeForExport(env);
    const orgId = yield* sanitizeOrgIdEffect(input.orgId).pipe(Effect.mapError(mapOrgIdPathError));
    return yield* resolveContainedOrgHomeEffect({ home, orgId }).pipe(
      Effect.mapError(mapOrgIdPathError)
    );
  });

/** True when `candidate` is the org root or a strict child (no escape). */
export const isPathContainedInOrgHome = (orgRootAbs: string, candidateAbs: string): boolean => {
  const root = resolve(orgRootAbs);
  const candidate = resolve(candidateAbs);
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
};

function normalizeRelPath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
}

/**
 * Resolve a relative org path against `COMPANY_DATA_REGISTRY` (the single allow-list).
 * Returns the registry entry ONLY when its `exportPolicy` is `"allow"` or `"allow_cleaned"`
 * AND the requested `scope` is permitted to read it.
 */
export function matchOrgExportAllowlist(
  relativePath: string,
  scope: OrgExportScope = "org"
): CompanyDataStoreEntry | null {
  const norm = normalizeRelPath(relativePath);
  if (!norm) return null;
  const entry = findCompanyDataStoreForStatePath(norm);
  if (!entry || !isCompanyDataExportablePolicy(entry.exportPolicy)) return null;
  const allowedScope = EXPORT_SCOPE_BY_REGISTRY_ID[entry.id];
  if (!allowedScope) return null;
  if (scope === "self" && allowedScope === "org_admin_only") return null;
  return entry;
}

/** True ONLY when `relativePath` is exportable in `COMPANY_DATA_REGISTRY` for `scope`. */
export function isExportPathAllowed(relativePath: string, scope: OrgExportScope = "org"): boolean {
  return matchOrgExportAllowlist(relativePath, scope) !== null;
}

/** Inverse predicate: true whenever a path is NOT exportable in `COMPANY_DATA_REGISTRY`. */
export const shouldSkipExportPath = (
  relativePath: string,
  scope: OrgExportScope = "org"
): boolean => !isExportPathAllowed(relativePath, scope);

/** Categorize any omitted path into a non-leaking category and redacted pattern for `export-report.json`. */
export function classifyOmittedExportPath(
  relativePath: string,
  scope: OrgExportScope = "org"
): { readonly category: OrgExportOmittedCategory; readonly redactedPattern: string } {
  const norm = normalizeRelPath(relativePath);
  if (!norm) {
    return { category: "unallowlisted", redactedPattern: "<unknown>" };
  }

  if (norm === ".clawql/path-map.json") {
    return { category: "secrets", redactedPattern: ".clawql/path-map.json" };
  }
  if (norm === ".clawql/worm-hmac/vault.key") {
    return { category: "secrets", redactedPattern: ".clawql/worm-hmac/vault.key" };
  }
  if (norm === "Connections/oauth-pending.json") {
    return { category: "secrets", redactedPattern: "Connections/oauth-pending.json" };
  }
  if (norm === "Auth/push-devices.json") {
    return { category: "push_devices", redactedPattern: "Auth/push-devices.json" };
  }
  if (norm === "Dashboard/agent-chat-automations.json") {
    return { category: "rpc_transport", redactedPattern: "Dashboard/agent-chat-automations.json" };
  }
  if (norm === `Dashboard/${PRIVATE_THREAD_FILE}`) {
    return { category: "private_index", redactedPattern: `Dashboard/${PRIVATE_THREAD_FILE}` };
  }

  for (const dirRule of OMITTED_DIR_PATTERNS) {
    if (norm === dirRule.prefix || norm.startsWith(`${dirRule.prefix}/`)) {
      return { category: dirRule.category, redactedPattern: dirRule.redactedPattern };
    }
  }

  if (/^Dashboard\/agent-chat-terminal-chunks/i.test(norm)) {
    return { category: "terminals", redactedPattern: "Dashboard/agent-chat-terminal-chunks*" };
  }
  if (/^Dashboard\/agent-chat-terminal-cleanup/i.test(norm)) {
    return { category: "terminals", redactedPattern: "Dashboard/agent-chat-terminal-cleanup*" };
  }
  if (/^Dashboard\/agent-chat-terminals/i.test(norm)) {
    return { category: "terminals", redactedPattern: "Dashboard/agent-chat-terminals*" };
  }
  if (/^Dashboard\/agent-chat-previews/i.test(norm)) {
    return { category: "previews", redactedPattern: "Dashboard/agent-chat-previews*" };
  }

  if (
    /(^|\/)(memory\.db|ontology\.db|catalog\.sqlite|schedule\.db)(-wal|-shm|-journal)?$/i.test(
      norm
    ) ||
    /\.(duckdb|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(norm)
  ) {
    const base = norm.split("/").pop() ?? norm;
    return { category: "databases", redactedPattern: base };
  }

  if (
    /(^|\/)(\.env([./].*)?|.*\.(pem|p12|pfx|key)|id_rsa|id_ed25519|credentials\.secret)$/i.test(
      norm
    )
  ) {
    const parts = norm.split("/");
    return {
      category: "secrets",
      redactedPattern: parts.length > 1 ? `${parts[0]}/*` : parts[0]!,
    };
  }

  if (scope === "self" && matchOrgExportAllowlist(norm, "org") !== null) {
    return { category: "admin_only_in_self_scope", redactedPattern: norm };
  }

  const parts = norm.split("/");
  if (parts.length >= 3) {
    return { category: "unallowlisted", redactedPattern: `${parts[0]}/${parts[1]}/*` };
  }
  if (parts.length === 2) {
    return { category: "unallowlisted", redactedPattern: `${parts[0]}/*` };
  }
  return { category: "unallowlisted", redactedPattern: norm };
}

function matchOmittedDirectoryPrefix(
  relDir: string
): { readonly category: OrgExportOmittedCategory; readonly redactedPattern: string } | null {
  const norm = normalizeRelPath(relDir);
  for (const dirRule of OMITTED_DIR_PATTERNS) {
    if (norm === dirRule.prefix || norm.startsWith(`${dirRule.prefix}/`)) {
      return { category: dirRule.category, redactedPattern: dirRule.redactedPattern };
    }
  }
  return null;
}

/** Full `cqk_<id>_<secretPart>` shown once at issue — never re-export. */
export const looksLikeRawApiKeySecret = (value: string): boolean => {
  const t = value.trim();
  if (!t.startsWith("cqk_")) return false;
  const parts = t.split("_");
  return parts.length >= 3 && (parts[2]?.length ?? 0) >= 8;
};

export const redactSecretFields = (value: unknown, stats: { redacted: number }): unknown => {
  if (Array.isArray(value)) {
    return value.map((v) => redactSecretFields(v, stats));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (OMIT_FIELD_RE.test(k)) {
        stats.redacted += 1;
        continue;
      }
      if (ALLOWED_SECRET_ADJACENT_RE.test(k)) {
        out[k] = v;
        continue;
      }
      if (SECRET_FIELD_RE.test(k)) {
        out[k] = REDACTED;
        stats.redacted += 1;
        continue;
      }
      if (
        /(_SECRET|_TOKEN|_PASSWORD|_PASS|_PRIVATE_KEY|_API_KEY)$/i.test(k) &&
        typeof v === "string"
      ) {
        out[k] = REDACTED;
        stats.redacted += 1;
        continue;
      }
      out[k] = redactSecretFields(v, stats);
    }
    return out;
  }
  if (typeof value === "string") {
    if (looksLikeRawApiKeySecret(value) || isEncryptedSecretString(value)) {
      stats.redacted += 1;
      return REDACTED;
    }
  }
  return value;
};

/** Non-secret API key metadata projection — never secret/secretHash/salt. */
export const exportKeyMetadataFields = (key: Record<string, unknown>): Record<string, unknown> => {
  const stats = { redacted: 0 };
  const cleaned = redactSecretFields(key, stats) as Record<string, unknown>;
  const {
    secret: _secret,
    secretHash: _secretHash,
    salt: _salt,
    ...rest
  } = cleaned as Record<string, unknown> & {
    secret?: unknown;
    secretHash?: unknown;
    salt?: unknown;
  };
  void _secret;
  void _secretHash;
  void _salt;
  return {
    id: rest.id,
    label: rest.label ?? rest.name,
    name: rest.name ?? rest.label,
    subjectId: rest.subjectId,
    role: rest.role,
    scope: rest.scope,
    scopes: rest.scopes ?? rest.scope,
    orgId: rest.orgId,
    teamId: rest.teamId,
    createdAt: rest.createdAt,
    expiresAt: rest.expiresAt,
    revokedAt: rest.revokedAt,
    lastUsedAt: rest.lastUsedAt,
    keyPrefix: rest.keyPrefix ?? rest.prefix,
    prefix: rest.prefix ?? rest.keyPrefix,
  };
};

/** Non-secret connection account metadata — provider/label/scopes/status only, ZERO tokens. */
export function sanitizeConnectionAccountsForExport(
  raw: Record<string, unknown>,
  stats: { redacted: number }
): Record<string, unknown> {
  const rawAccounts = Array.isArray(raw.accounts) ? raw.accounts : [];
  const accounts = rawAccounts
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"))
    .map((row) => {
      const projected: Record<string, unknown> = {
        id: row.id,
        connectionId: row.connectionId,
        providerId: row.providerId,
        ...(typeof row.label === "string" ? { label: row.label } : {}),
        ...(typeof row.handle === "string" ? { handle: row.handle } : {}),
        ...(typeof row.ownership === "string" ? { ownership: row.ownership } : {}),
        ...(typeof row.authMethod === "string" ? { authMethod: row.authMethod } : {}),
        ...(Array.isArray(row.scopes) ? { scopes: row.scopes } : {}),
        ...(typeof row.status === "string" ? { status: row.status } : {}),
        ...(typeof row.lastFour === "string" ? { lastFour: row.lastFour } : {}),
        ...(typeof row.createdAt === "string" ? { createdAt: row.createdAt } : {}),
        ...(typeof row.updatedAt === "string" ? { updatedAt: row.updatedAt } : {}),
        ...(typeof row.createdByUserId === "string"
          ? { createdByUserId: row.createdByUserId }
          : {}),
      };
      for (const key of Object.keys(row)) {
        if (!(key in projected) && (SECRET_FIELD_RE.test(key) || OMIT_FIELD_RE.test(key))) {
          stats.redacted += 1;
        }
      }
      return redactSecretFields(projected, stats);
    });
  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    accounts,
  };
}

/** Strip purchase tokens, checkout tokens, and encrypted secrets from `Payments/org-credits.json`. */
export function sanitizeOrgCreditsForExport(
  raw: Record<string, unknown>,
  stats: { redacted: number }
): Record<string, unknown> {
  const stripRec = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stripRec);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (
          OMIT_FIELD_RE.test(k) ||
          /purchase[_-]?token|checkout[_-]?session|original[_-]?transaction|receipt/i.test(k)
        ) {
          stats.redacted += 1;
          continue;
        }
        if (isEncryptedSecretString(v)) {
          stats.redacted += 1;
          continue;
        }
        out[k] = stripRec(v);
      }
      return out;
    }
    return value;
  };
  return redactSecretFields(stripRec(raw), stats) as Record<string, unknown>;
}

/** Non-secret runner labels & capabilities only — strips secretHash, salt, tokenHash, code, pairingCodes. */
export function sanitizeRunnersForExport(
  raw: Record<string, unknown>,
  stats: { redacted: number }
): Record<string, unknown> {
  const rawRunners = Array.isArray(raw.runners) ? raw.runners : [];
  if (Array.isArray(raw.pairingCodes) && raw.pairingCodes.length > 0) {
    stats.redacted += raw.pairingCodes.length;
  }
  const runners = rawRunners
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"))
    .map((row) => {
      for (const k of ["secretHash", "salt", "tokenHash", "code", "codeHash", "token"]) {
        if (k in row) stats.redacted += 1;
      }
      const projected: Record<string, unknown> = {
        id: row.id,
        ownerUserId: row.ownerUserId,
        label: row.label,
        platform: row.platform,
        createdAt: row.createdAt,
        lastSeenAt: row.lastSeenAt ?? null,
        revokedAt: row.revokedAt ?? null,
        capabilities: row.capabilities ?? null,
      };
      return redactSecretFields(projected, stats);
    });
  return {
    version: 1,
    runners,
  };
}

/** Non-secret org members and plan projection from `clawql-payments` org record. */
function projectOrgMembersAndPlan(org: OrgRecord): Record<string, unknown> {
  return {
    version: 1,
    orgId: org.orgId,
    displayName: org.displayName ?? null,
    planId: org.planId ?? null,
    seatLimit: org.seatLimit ?? null,
    periodEndPolicy: org.periodEndPolicy,
    createdVia: org.createdVia ?? null,
    billingMode: org.billingMode ?? null,
    stripeSubscriptionStatus: org.stripeSubscriptionStatus ?? null,
    stripeCurrentPeriodEnd: org.stripeCurrentPeriodEnd ?? null,
    cancelAtPeriodEnd: org.cancelAtPeriodEnd ?? false,
    storePlatform: org.storePlatform ?? null,
    storeProductId: org.storeProductId ?? null,
    createdAt: org.createdAt,
    updatedAt: org.updatedAt,
    members: (Array.isArray(org.members) ? org.members : []).map((m) => ({
      memberTenantId: m.memberTenantId,
      displayName: m.displayName ?? null,
      email: m.email ?? null,
      orgRole: m.orgRole,
      allocationRoleId: m.allocationRoleId,
      status: m.status,
      joinedAt: m.joinedAt,
    })),
  };
}

// ---------------------------------------------------------------------------
// Streaming chunked AES-256-GCM encryption / decryption for `.exports/*.zip.enc`
// ---------------------------------------------------------------------------

function deriveExportArchiveKey(input: {
  readonly masterKey: Buffer;
  readonly salt: Buffer;
  readonly orgId: string;
  readonly exportId: string;
}): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      input.masterKey,
      input.salt,
      Buffer.from(`clawql-org-export-v1|${input.orgId}|${input.exportId}`, "utf8"),
      32
    )
  );
}

function buildChunkIv(noncePrefix: Buffer, seq: number): Buffer {
  const iv = Buffer.allocUnsafe(12);
  noncePrefix.copy(iv, 0, 0, 8);
  iv.writeUInt32BE(seq >>> 0, 8);
  return iv;
}

function buildChunkAad(orgId: string, exportId: string, seq: number, isFinal: boolean): Buffer {
  return Buffer.from(`CQEX1|${orgId}|${exportId}|${seq}|${isFinal ? 1 : 0}`, "utf8");
}

function encryptChunkFrame(input: {
  readonly subkey: Buffer;
  readonly noncePrefix: Buffer;
  readonly orgId: string;
  readonly exportId: string;
  readonly seq: number;
  readonly plaintext: Buffer;
  readonly isFinal: boolean;
}): Buffer {
  const iv = buildChunkIv(input.noncePrefix, input.seq);
  const cipher = createCipheriv("aes-256-gcm", input.subkey, iv);
  cipher.setAAD(buildChunkAad(input.orgId, input.exportId, input.seq, input.isFinal));
  const ct = Buffer.concat([cipher.update(input.plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const frameHeader = Buffer.allocUnsafe(5);
  frameHeader.writeUInt8(input.isFinal ? 1 : 0, 0);
  frameHeader.writeUInt32BE(ct.length, 1);
  return Buffer.concat([frameHeader, ct, tag]);
}

/**
 * Transform stream that decrypts a `CQEX1` chunked AES-256-GCM `.zip.enc` stream
 * on the fly into plaintext `.zip` bytes with O(chunk) memory.
 */
class ChunkedAesGcmDecryptTransform extends Transform {
  private readonly masterKey: Buffer;
  private readonly orgId: string;
  private readonly exportId: string;
  private buf: Buffer = Buffer.alloc(0);
  private subkey: Buffer | null = null;
  private noncePrefix: Buffer | null = null;
  private seq = 0;
  private sawFinal = false;

  constructor(input: {
    readonly masterKey: Buffer;
    readonly orgId: string;
    readonly exportId: string;
  }) {
    super();
    this.masterKey = input.masterKey;
    this.orgId = input.orgId;
    this.exportId = input.exportId;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    try {
      this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk;

      if (!this.subkey) {
        if (this.buf.length < ORG_EXPORT_ENC_HEADER_BYTES) {
          callback();
          return;
        }
        const magic = this.buf.subarray(0, ORG_EXPORT_ENC_MAGIC.length);
        if (!magic.equals(ORG_EXPORT_ENC_MAGIC)) {
          callback(
            new OrgExportError(
              "Invalid encrypted export archive header",
              500,
              "export_decrypt_failed"
            )
          );
          return;
        }
        const salt = Buffer.from(
          this.buf.subarray(ORG_EXPORT_ENC_MAGIC.length, ORG_EXPORT_ENC_MAGIC.length + 16)
        );
        this.noncePrefix = Buffer.from(
          this.buf.subarray(ORG_EXPORT_ENC_MAGIC.length + 16, ORG_EXPORT_ENC_HEADER_BYTES)
        );
        this.subkey = deriveExportArchiveKey({
          masterKey: this.masterKey,
          salt,
          orgId: this.orgId,
          exportId: this.exportId,
        });
        this.buf = this.buf.subarray(ORG_EXPORT_ENC_HEADER_BYTES);
      }

      while (this.buf.length >= 5) {
        if (this.sawFinal) {
          callback(
            new OrgExportError(
              "Unexpected trailing data after final export chunk",
              500,
              "export_decrypt_failed"
            )
          );
          return;
        }
        const flags = this.buf.readUInt8(0);
        if (flags !== 0 && flags !== 1) {
          callback(
            new OrgExportError("Invalid encrypted export chunk flags", 500, "export_decrypt_failed")
          );
          return;
        }
        const ctLen = this.buf.readUInt32BE(1);
        if (ctLen > ORG_EXPORT_ENC_CHUNK_BYTES * 2) {
          callback(
            new OrgExportError(
              "Encrypted export chunk exceeds maximum size",
              500,
              "export_decrypt_failed"
            )
          );
          return;
        }
        const totalFrame = 5 + ctLen + ORG_EXPORT_ENC_TAG_BYTES;
        if (this.buf.length < totalFrame) break;

        const isFinal = flags === 1;
        const ct = this.buf.subarray(5, 5 + ctLen);
        const tag = this.buf.subarray(5 + ctLen, totalFrame);
        const iv = buildChunkIv(this.noncePrefix!, this.seq);
        const decipher = createDecipheriv("aes-256-gcm", this.subkey, iv);
        decipher.setAAD(buildChunkAad(this.orgId, this.exportId, this.seq, isFinal));
        decipher.setAuthTag(tag);
        const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
        this.seq += 1;
        this.buf = this.buf.subarray(totalFrame);
        if (pt.length > 0) this.push(pt);
        if (isFinal) this.sawFinal = true;
      }

      callback();
    } catch (cause) {
      callback(
        cause instanceof OrgExportError
          ? cause
          : new OrgExportError(
              cause instanceof Error
                ? `Export decryption failed: ${cause.message}`
                : "Export decryption failed",
              500,
              "export_decrypt_failed"
            )
      );
    }
  }

  override _flush(callback: (error?: Error | null) => void): void {
    if (!this.sawFinal || this.buf.length !== 0) {
      callback(
        new OrgExportError(
          "Encrypted export archive is truncated or corrupt",
          500,
          "export_decrypt_failed"
        )
      );
      return;
    }
    callback();
  }
}

/** Stream-decrypt an encrypted `.zip.enc` export archive on the fly without buffering it in RAM. */
export function createOrgExportDecryptStream(handle: {
  readonly artifactPath: string;
  readonly orgId: string;
  readonly exportId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Readable {
  const masterKey = resolveConnectionSecretsKeyMaterial(handle.env ?? process.env);
  const src = createReadStream(handle.artifactPath, { highWaterMark: ORG_EXPORT_ENC_CHUNK_BYTES });
  const decryptor = new ChunkedAesGcmDecryptTransform({
    masterKey,
    orgId: handle.orgId,
    exportId: handle.exportId,
  });
  src.on("error", (err) => decryptor.destroy(err));
  return src.pipe(decryptor);
}

async function readDecryptedExportBytes(handle: {
  readonly artifactPath: string;
  readonly orgId: string;
  readonly exportId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Uint8Array> {
  const stream = createOrgExportDecryptStream(handle);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

type AgentSessionExportRow = {
  readonly id?: unknown;
  readonly createdByUserId?: unknown;
  readonly usedPrivateNote?: unknown;
  readonly visibility?: unknown;
  readonly messages?: unknown;
  readonly deleted?: unknown;
  readonly deletedAt?: unknown;
};

const agentSessionCreatedBy = (row: AgentSessionExportRow): string =>
  typeof row.createdByUserId === "string" ? row.createdByUserId.trim() : "";

export async function shouldExportAgentChatSession(
  session: AgentSessionExportRow,
  input: {
    readonly requesterUserId: string;
    readonly privateThreadSessionIds: ReadonlySet<string>;
    readonly noteReadable: (notePath: string) => Promise<boolean>;
  }
): Promise<boolean> {
  const createdBy = agentSessionCreatedBy(session);
  const requester = input.requesterUserId.trim();
  if (session.visibility === "private" && createdBy !== requester) return false;
  if (session.usedPrivateNote === true && createdBy !== requester) return false;
  const id = typeof session.id === "string" ? session.id.trim() : "";
  if (id && input.privateThreadSessionIds.has(id) && createdBy !== requester) return false;
  if (!Array.isArray(session.messages)) return true;
  for (const message of session.messages) {
    if (!message || typeof message !== "object") continue;
    const msgObj = message as { turnSources?: unknown; sources?: unknown };
    const sourceArrays = [msgObj.turnSources, msgObj.sources];
    for (const sourceList of sourceArrays) {
      if (!Array.isArray(sourceList)) continue;
      for (const source of sourceList) {
        if (!source || typeof source !== "object") continue;
        const notePath = String((source as { notePath?: unknown }).notePath ?? "").trim();
        if (notePath && !(await input.noteReadable(notePath))) return false;
      }
    }
  }
  return true;
}

/**
 * Fail-closed private-thread registry loader (Item #1).
 * Absent file/row (`null`) -> empty set. ANY read/parse/Postgres error FAILS the export.
 */
async function loadPrivateThreadSessionIds(
  orgRoot: string,
  env: NodeJS.ProcessEnv,
  readJson: typeof readJsonObjectFile
): Promise<Set<string>> {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = await readJson(join(orgRoot, "Dashboard", PRIVATE_THREAD_FILE), env);
  } catch (cause) {
    throw new OrgExportError(
      `Failed to read private threads registry: ${cause instanceof Error ? cause.message : String(cause)}`,
      500,
      "private_threads_read_failed"
    );
  }
  if (parsed === null) return new Set();
  const sessions = parsed.sessions;
  if (sessions === undefined) return new Set();
  if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) {
    throw new OrgExportError(
      "Private threads registry is malformed — refusing export to prevent private thread leakage",
      500,
      "private_threads_corrupt"
    );
  }
  const ids = new Set<string>();
  for (const [sessionId, row] of Object.entries(sessions as Record<string, unknown>)) {
    if (!sessionId.trim()) continue;
    if (
      row &&
      typeof row === "object" &&
      (row as { usedPrivateNote?: unknown }).usedPrivateNote === true
    ) {
      ids.add(sessionId);
    }
  }
  return ids;
}

function extractSha256sFromNoteMarkdown(markdown: string): string[] {
  const out = new Set<string>();
  const trimmed = markdown.replace(/^\uFEFF/, "");
  if (!trimmed.startsWith("---")) return [];
  const lines = trimmed.split(/\r?\n/);
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() === "---") {
      close = i;
      break;
    }
  }
  if (close === -1) return [];
  for (let i = 1; i < close; i++) {
    const line = lines[i] ?? "";
    const shaMatch = /^\s*sha256\s*:\s*["']?([a-f0-9]{64})["']?\s*$/i.exec(line);
    if (shaMatch?.[1]) out.add(shaMatch[1].toLowerCase());
    const origMatch =
      /^\s*original_path\s*:\s*["']?Documents\/([a-f0-9]{64})\.[a-z0-9]{1,12}["']?\s*$/i.exec(line);
    if (origMatch?.[1]) out.add(origMatch[1].toLowerCase());
  }
  return [...out];
}

function sha256FromUploadRow(row: Record<string, unknown>): string | null {
  const direct = typeof row.sha256 === "string" ? row.sha256.trim().toLowerCase() : "";
  if (/^[a-f0-9]{64}$/.test(direct)) return direct;
  const orig =
    typeof row.originalPath === "string" ? normalizeRelPath(row.originalPath.trim()) : "";
  const m = SAFE_ORIGINAL_REL_RE.exec(orig);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** fflate writes `flag << 1`, so this is general purpose bit 3: sizes follow the file data. */
const ZIP_SIZES_FOLLOW_DATA_FLAG = 4;

/**
 * fflate 0.8.4 sets bit 3 in the local header but not in the central directory, and 7-Zip
 * reports "Headers Error" for every file when the two differ. Setting it here covers both.
 */
function createZipEntry(entryName: string, compress: boolean): ZipDeflate | ZipPassThrough {
  const entry = compress ? new ZipDeflate(entryName, { level: 6 }) : new ZipPassThrough(entryName);
  (entry as ZipInputFile).flag = ZIP_SIZES_FOLLOW_DATA_FLAG;
  return entry;
}

/** Node cannot hold a string over about 512 MB, which bounds one text file or the file list. */
function isStringTooLongError(cause: unknown): boolean {
  return (
    (cause as NodeJS.ErrnoException)?.code === "ERR_STRING_TOO_LONG" ||
    (cause instanceof RangeError && cause.message === "Invalid string length")
  );
}

/**
 * Streaming encrypted ZIP writer: pipes `fflate` zip chunks directly through
 * chunked authenticated AES-256-GCM into a disk `WriteStream` (`.zip.enc.tmp-*`).
 * Zero plaintext zip bytes ever touch disk; peak RAM stays O(64 KiB).
 */
class StreamingEncryptedZipArchive {
  private readonly zip: Zip;
  private readonly out: WriteStream;
  private readonly donePromise: Promise<void>;
  private readonly subkey: Buffer;
  private readonly noncePrefix: Buffer;
  private readonly orgId: string;
  private readonly exportId: string;
  private pendingPlaintext: Buffer = Buffer.alloc(0);
  private seq = 0;
  private plaintextZipBytes = 0;
  private streamError: Error | null = null;
  private closed = false;
  private pendingDrain: Promise<void> = Promise.resolve();

  constructor(input: {
    readonly tempEncPath: string;
    readonly orgId: string;
    readonly exportId: string;
    readonly masterKey: Buffer;
  }) {
    this.orgId = input.orgId;
    this.exportId = input.exportId;
    const salt = randomBytes(16);
    this.noncePrefix = randomBytes(8);
    this.subkey = deriveExportArchiveKey({
      masterKey: input.masterKey,
      salt,
      orgId: input.orgId,
      exportId: input.exportId,
    });

    this.out = createWriteStream(input.tempEncPath, { mode: 0o600 });
    let zipEnded = false;
    let outFinished = false;
    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;

    this.donePromise = new Promise<void>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });

    const fail = (err: unknown) => {
      if (!this.streamError) {
        this.streamError = err instanceof Error ? err : new Error(String(err));
      }
      this.out.destroy();
      rejectDone(this.streamError);
    };

    const maybeResolve = () => {
      if (zipEnded && outFinished && !this.streamError) {
        resolveDone();
      }
    };

    this.out.on("error", fail);
    this.out.on("finish", () => {
      outFinished = true;
      maybeResolve();
    });

    const writeRaw = (buf: Buffer): void => {
      const ok = this.out.write(buf);
      if (!ok) {
        this.pendingDrain = new Promise<void>((res) => {
          const onReady = () => {
            this.out.off("drain", onReady);
            this.out.off("close", onReady);
            this.out.off("error", onReady);
            res();
          };
          this.out.once("drain", onReady);
          this.out.once("close", onReady);
          this.out.once("error", onReady);
        });
      }
    };

    // Write 29-byte CQEX1 header immediately
    writeRaw(Buffer.concat([ORG_EXPORT_ENC_MAGIC, salt, this.noncePrefix]));

    const emitEncryptedFrame = (plaintext: Buffer, isFinal: boolean): void => {
      const frame = encryptChunkFrame({
        subkey: this.subkey,
        noncePrefix: this.noncePrefix,
        orgId: this.orgId,
        exportId: this.exportId,
        seq: this.seq,
        plaintext,
        isFinal,
      });
      this.seq += 1;
      writeRaw(frame);
    };

    this.zip = new Zip((err, data, final) => {
      if (err) {
        fail(err);
        return;
      }
      if (this.streamError) return;
      try {
        if (data && data.byteLength > 0) {
          this.plaintextZipBytes += data.byteLength;
          const piece = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
          this.pendingPlaintext =
            this.pendingPlaintext.length > 0
              ? Buffer.concat([this.pendingPlaintext, piece])
              : piece;
          while (this.pendingPlaintext.length >= ORG_EXPORT_ENC_CHUNK_BYTES) {
            const slice = this.pendingPlaintext.subarray(0, ORG_EXPORT_ENC_CHUNK_BYTES);
            this.pendingPlaintext = this.pendingPlaintext.subarray(ORG_EXPORT_ENC_CHUNK_BYTES);
            // Keep at least 1 byte or emit empty final frame at end
            emitEncryptedFrame(slice, false);
          }
        }
        if (final) {
          emitEncryptedFrame(this.pendingPlaintext, true);
          this.pendingPlaintext = Buffer.alloc(0);
          zipEnded = true;
          this.out.end();
          maybeResolve();
        }
      } catch (encErr) {
        fail(encErr);
      }
    });
  }

  getPlaintextZipBytes(): number {
    return this.plaintextZipBytes;
  }

  private assertOpen(): void {
    if (this.streamError) throw this.streamError;
    if (this.closed) throw new Error("zip_already_closed");
  }

  async addBuffer(
    entryName: string,
    data: Uint8Array,
    options?: { readonly compress?: boolean }
  ): Promise<number> {
    this.assertOpen();
    const compress = options?.compress ?? !ALREADY_COMPRESSED_EXT_RE.test(entryName);
    const entry = createZipEntry(entryName, compress);
    this.zip.add(entry);
    const CHUNK = 64 * 1024;
    if (data.byteLength === 0) {
      entry.push(new Uint8Array(0), true);
    } else {
      for (let off = 0; off < data.byteLength; off += CHUNK) {
        const end = Math.min(off + CHUNK, data.byteLength);
        const isLast = end >= data.byteLength;
        entry.push(data.subarray(off, end), isLast);
        await this.pendingDrain;
        this.assertOpen();
      }
    }
    return data.byteLength;
  }

  async addText(entryName: string, text: string): Promise<number> {
    return this.addBuffer(entryName, strToU8(text), { compress: true });
  }

  async addJson(entryName: string, value: unknown): Promise<number> {
    return this.addText(entryName, `${JSON.stringify(value, null, 2)}\n`);
  }

  async addFileStream(entryName: string, absPath: string): Promise<number> {
    this.assertOpen();
    const compress = !ALREADY_COMPRESSED_EXT_RE.test(entryName);
    const entry = createZipEntry(entryName, compress);
    this.zip.add(entry);
    let totalBytes = 0;
    const reader = createReadStream(absPath, { highWaterMark: 64 * 1024 });
    for await (const rawChunk of reader) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalBytes += buf.byteLength;
      entry.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), false);
      await this.pendingDrain;
      this.assertOpen();
    }
    entry.push(new Uint8Array(0), true);
    await this.pendingDrain;
    this.assertOpen();
    return totalBytes;
  }

  async finalize(): Promise<void> {
    if (this.closed) return this.donePromise;
    this.closed = true;
    this.zip.end();
    await this.donePromise;
  }

  abort(): void {
    this.closed = true;
    this.donePromise.catch(() => undefined);
    this.out.destroy();
  }
}

function resolveExportExpiryMs(env: NodeJS.ProcessEnv, overrideMs?: number): number {
  if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.floor(overrideMs);
  }
  const rawSec = env.CLAWQL_ORG_EXPORT_EXPIRY_SECONDS?.trim();
  if (rawSec && Number.isFinite(Number(rawSec)) && Number(rawSec) > 0) {
    return Math.floor(Number(rawSec) * 1000);
  }
  return ORG_EXPORT_EXPIRY_MS;
}

function assertValidExportId(exportId: string): string {
  const cleaned = exportId.trim();
  if (!SAFE_EXPORT_ID_RE.test(cleaned)) {
    throw new OrgExportError("invalid export id", 400, "invalid_export_id");
  }
  return cleaned;
}

function validateExportIdEffect(exportId: string): Effect.Effect<string, OrgExportError> {
  const cleaned = exportId.trim();
  if (!SAFE_EXPORT_ID_RE.test(cleaned)) {
    return Effect.fail(new OrgExportError("invalid export id", 400, "invalid_export_id"));
  }
  return Effect.succeed(cleaned);
}

export function resolveOrgExportArtifactsDir(input: {
  readonly orgRoot: string;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const customRoot = input.env?.CLAWQL_ORG_EXPORT_DIR?.trim();
  if (customRoot) {
    const base = resolve(customRoot);
    const dir = resolve(base, input.orgId);
    const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
    if (!dir.startsWith(prefix)) {
      throw new OrgExportError("invalid org export directory", 400, "path_escape");
    }
    return dir;
  }
  return join(resolve(input.orgRoot), ".exports");
}

export function exportArtifactPath(input: {
  readonly orgRoot: string;
  readonly orgId: string;
  readonly exportId: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const id = assertValidExportId(input.exportId);
  const dir = resolveOrgExportArtifactsDir(input);
  const abs = resolve(dir, `${id}.zip.enc`);
  const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
  if (!abs.startsWith(prefix)) {
    throw new OrgExportError("invalid export artifact path", 400, "path_escape");
  }
  return abs;
}

function exportJobStatePath(orgRoot: string, exportId: string): string {
  const id = assertValidExportId(exportId);
  return join(resolve(orgRoot), "Dashboard", "org-exports", `${id}.json`);
}

function isValidOrgExportJob(raw: unknown): raw is OrgExportJob {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.exportId === "string" &&
    typeof obj.orgId === "string" &&
    typeof obj.requestedByUserId === "string" &&
    typeof obj.status === "string" &&
    typeof obj.expiresAt === "string"
  );
}

const freshSignInOrFail = (
  session: ManagedSession,
  env: NodeJS.ProcessEnv,
  auditOutcome: string = "Asked to sign in again before downloading org data"
): Effect.Effect<void, OrgExportError> =>
  Effect.gen(function* () {
    const authTime =
      accessTokenAuthTimeSec(session.accessToken) ??
      (session.mode === "mock" ? Math.floor(Date.now() / 1000) : undefined);
    const maxAgeRaw = env.CLAWQL_ACCOUNT_DELETE_MAX_AUTH_AGE_SECONDS?.trim();
    const maxAge =
      maxAgeRaw && Number.isFinite(Number(maxAgeRaw))
        ? Math.floor(Number(maxAgeRaw))
        : ORG_EXPORT_FRESH_SIGN_IN_SECONDS;
    if (!recentAuthSatisfied(authTime, maxAge)) {
      yield* appendManagedAuditRuntimeEffect(
        {
          orgId: session.orgId,
          actor: session.displayName || session.email,
          action: "org.export",
          outcome: auditOutcome,
          tone: "warn",
        },
        env
      );
      return yield* Effect.fail(
        new OrgExportError(
          "sign in again before exporting org data",
          401,
          "reauthentication_required"
        )
      );
    }
  });

function assertScopeAuthorizedEffect(
  session: ManagedSession,
  scope: OrgExportScope
): Effect.Effect<void, OrgExportError> {
  if (scope === "org" && !sessionIsAdmin(session)) {
    return Effect.fail(
      new OrgExportError(
        "Org admin role required for full organization export — use scope=self to export your own data",
        403,
        "admin_required"
      )
    );
  }
  return Effect.void;
}

export function parseOrgExportScope(raw: unknown): OrgExportScope {
  if (raw === undefined || raw === null || raw === "") return "org";
  const cleaned = String(raw).trim().toLowerCase();
  if (cleaned === "self" || cleaned === "member") return "self";
  if (cleaned === "org" || cleaned === "organization") return "org";
  throw new OrgExportError(`invalid export scope: ${cleaned}`, 400, "invalid_scope");
}

async function readJobRecord(
  orgRoot: string,
  exportId: string,
  env: NodeJS.ProcessEnv
): Promise<OrgExportJob | null> {
  const path = exportJobStatePath(orgRoot, exportId);
  const raw = await readJsonObjectFile(path, env);
  return isValidOrgExportJob(raw) ? raw : null;
}

async function writeJobRecord(
  orgRoot: string,
  job: OrgExportJob,
  env: NodeJS.ProcessEnv,
  writeJson: typeof writeJsonObjectFileAtomic = writeJsonObjectFileAtomic
): Promise<void> {
  const path = exportJobStatePath(orgRoot, job.exportId);
  await writeJson(path, job, { env });
}

async function listAllOrgExportJobs(
  orgRoot: string,
  orgId: string,
  env: NodeJS.ProcessEnv
): Promise<OrgExportJob[]> {
  const probePath = join(resolve(orgRoot), "Dashboard", "org-exports", "exp_probe0000.json");
  if (shouldUsePostgresJsonState(probePath, env)) {
    const rows = await listPostgresJsonObjectsByPrefix({
      orgId,
      pathPrefix: `orgs/${orgId}/Dashboard/org-exports/`,
      env,
    });
    const jobs: OrgExportJob[] = [];
    for (const row of rows) {
      if (isValidOrgExportJob(row.body)) jobs.push(row.body);
    }
    jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return jobs;
  }

  const dir = join(resolve(orgRoot), "Dashboard", "org-exports");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw cause;
  }
  const jobs: OrgExportJob[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await readJsonObjectFile(join(dir, name), env);
      if (isValidOrgExportJob(raw)) jobs.push(raw);
    } catch {
      // ignore corrupt individual job file during sweep
    }
  }
  jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return jobs;
}

function isRunningJobStuck(job: OrgExportJob, nowMs: number): boolean {
  if (job.status !== "running") return false;
  const hbRaw = job.lastHeartbeatAt ?? job.startedAt ?? job.updatedAt ?? job.createdAt;
  const hbMs = Date.parse(hbRaw);
  return Number.isFinite(hbMs) && nowMs - hbMs >= ORG_EXPORT_STUCK_RUNNING_MS;
}

async function removeTempArtifactsForExport(
  artifactsDir: string,
  exportId: string
): Promise<number> {
  const names = await readdir(artifactsDir).catch(() => [] as string[]);
  let removed = 0;
  const prefix = `${exportId}.zip`;
  for (const name of names) {
    if (name.startsWith(prefix) && name.includes(".tmp-")) {
      await rm(join(artifactsDir, name), { force: true }).catch(() => undefined);
      removed += 1;
    }
  }
  return removed;
}

export type OrgExportPruneResult = {
  readonly artifactsDeleted: number;
  readonly tempFilesDeleted: number;
  readonly stuckJobsFailed: number;
  readonly jobsRemoved: number;
};

/**
 * Clean up expired (>24h) export archives, fail stuck running jobs (>=10 min
 * without heartbeat), and remove leftover `*.tmp-*` temp files for one org.
 */
export const pruneExpiredOrgExportsEffect = (input: {
  readonly orgId: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<OrgExportPruneResult, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    const orgId = yield* sanitizeOrgIdEffect(input.orgId).pipe(Effect.mapError(mapOrgIdPathError));
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });
    return yield* Effect.tryPromise({
      try: async () => {
        let artifactsDeleted = 0;
        let tempFilesDeleted = 0;
        let stuckJobsFailed = 0;
        let jobsRemoved = 0;

        const jobs = await listAllOrgExportJobs(orgRoot, orgId, env);
        const artifactsDir = resolveOrgExportArtifactsDir({ orgRoot, orgId, env });
        const activeArtifactNames = new Set<string>();
        const runningExportIds = new Set<string>();
        const nowIso = new Date(nowMs).toISOString();

        for (const job of jobs) {
          // 4c: Mark stuck running jobs (>=10 min without heartbeat) as failed & clean up temps
          if (isRunningJobStuck(job, nowMs)) {
            stuckJobsFailed += 1;
            const failedJob: OrgExportJob = {
              ...job,
              status: "failed",
              updatedAt: nowIso,
              finishedAt: nowIso,
              error: "Export job timed out without heartbeat (server may have restarted)",
              errorCode: "export_stalled",
            };
            await writeJobRecord(orgRoot, failedJob, env).catch(() => undefined);
            tempFilesDeleted += await removeTempArtifactsForExport(artifactsDir, job.exportId);
            continue;
          }

          if (job.status === "running") {
            runningExportIds.add(job.exportId);
          }

          const expMs = Date.parse(job.expiresAt);
          const expired = Number.isFinite(expMs) && nowMs >= expMs;
          if (!expired && job.status !== "expired") {
            activeArtifactNames.add(`${job.exportId}.zip.enc`);
            activeArtifactNames.add(`${job.exportId}.zip`);
            continue;
          }

          for (const ext of [".zip.enc", ".zip"]) {
            const abs = resolve(artifactsDir, `${job.exportId}${ext}`);
            const exists = await stat(abs).then(
              () => true,
              () => false
            );
            if (exists) {
              await rm(abs, { force: true }).catch(() => undefined);
              artifactsDeleted += 1;
            }
          }
          tempFilesDeleted += await removeTempArtifactsForExport(artifactsDir, job.exportId);

          if (Number.isFinite(expMs) && nowMs >= expMs + ORG_EXPORT_TOMBSTONE_RETENTION_MS) {
            await deleteJsonObjectFile(exportJobStatePath(orgRoot, job.exportId), env).catch(
              () => false
            );
            jobsRemoved += 1;
          } else if (job.status !== "expired") {
            await writeJobRecord(
              orgRoot,
              { ...job, status: "expired", updatedAt: nowIso },
              env
            ).catch(() => undefined);
          }
        }

        // 4b: Sweep leftover `*.tmp-*` temp files and orphan expired `.zip` / `.zip.enc` files
        const entries = await readdir(artifactsDir).catch(() => [] as string[]);
        const expiryMs = resolveExportExpiryMs(env);
        for (const name of entries) {
          const abs = join(artifactsDir, name);
          const info = await stat(abs).catch(() => null);
          if (!info || !info.isFile()) continue;

          const tmpMatch = TEMP_ARTIFACT_RE.exec(name);
          if (tmpMatch || name.includes(".tmp-")) {
            const tmpExportId = tmpMatch?.[1] ?? "";
            const isActivelyRunning = Boolean(tmpExportId && runningExportIds.has(tmpExportId));
            const tooOld = nowMs - info.mtimeMs >= ORG_EXPORT_TEMP_MAX_AGE_MS;
            if (!isActivelyRunning || tooOld) {
              await rm(abs, { force: true }).catch(() => undefined);
              tempFilesDeleted += 1;
            }
            continue;
          }

          if (
            (name.endsWith(".zip.enc") || name.endsWith(".zip")) &&
            !activeArtifactNames.has(name) &&
            nowMs - info.mtimeMs >= expiryMs
          ) {
            await rm(abs, { force: true }).catch(() => undefined);
            artifactsDeleted += 1;
          }
        }

        return { artifactsDeleted, tempFilesDeleted, stuckJobsFailed, jobsRemoved };
      },
      catch: (cause) =>
        cause instanceof OrgExportError
          ? cause
          : new OrgExportError(
              cause instanceof Error ? cause.message : "failed to prune expired exports",
              500,
              "export_prune_failed"
            ),
    });
  });

/**
 * Item 4a — Run one cleanup sweep across ALL companies (disk org homes, custom
 * export directory, and Postgres `clawql_state` when system URL is configured).
 */
export async function runOrgExportSweepOnce(input?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Promise<{
  readonly orgsScanned: number;
  readonly artifactsDeleted: number;
  readonly tempFilesDeleted: number;
  readonly stuckJobsFailed: number;
  readonly jobsRemoved: number;
}> {
  const env = input?.env ?? process.env;
  const nowMs = input?.nowMs ?? Date.now();
  const orgIds = new Set<string>();

  // 1. Discover orgs under $CLAWQL_HOME/orgs/
  const home = resolveClawqlHomeForExport(env);
  const diskOrgEntries = await readdir(join(home, "orgs"), { withFileTypes: true }).catch(() => []);
  for (const ent of diskOrgEntries) {
    if (ent.isDirectory() && !ent.name.startsWith(".")) {
      orgIds.add(ent.name);
    }
  }

  // 2. Discover orgs under CLAWQL_ORG_EXPORT_DIR if configured
  const customRoot = env.CLAWQL_ORG_EXPORT_DIR?.trim();
  if (customRoot) {
    const customEntries = await readdir(resolve(customRoot), { withFileTypes: true }).catch(
      () => []
    );
    for (const ent of customEntries) {
      if (ent.isDirectory() && !ent.name.startsWith(".")) {
        orgIds.add(ent.name);
      }
    }
  }

  // 3. Discover orgs with export jobs in Postgres `clawql_state` when system role URL is available
  if (stateDatabaseUrl(env) && stateSystemDatabaseUrl(env)) {
    const allPaths = await listPostgresJsonStatePaths(env).catch(() => [] as string[]);
    for (const rel of allPaths) {
      const m = /^orgs\/([^/]+)\/Dashboard\/org-exports\/[^/]+\.json$/.exec(rel);
      if (m?.[1]) orgIds.add(m[1]);
    }
  }

  let artifactsDeleted = 0;
  let tempFilesDeleted = 0;
  let stuckJobsFailed = 0;
  let jobsRemoved = 0;

  for (const orgId of orgIds) {
    const res = await Effect.runPromise(pruneExpiredOrgExportsEffect({ orgId, nowMs, env })).catch(
      () => null
    );
    if (res) {
      artifactsDeleted += res.artifactsDeleted;
      tempFilesDeleted += res.tempFilesDeleted;
      stuckJobsFailed += res.stuckJobsFailed;
      jobsRemoved += res.jobsRemoved;
    }
  }

  return {
    orgsScanned: orgIds.size,
    artifactsDeleted,
    tempFilesDeleted,
    stuckJobsFailed,
    jobsRemoved,
  };
}

let activeExportSweeperTimer: ReturnType<typeof setInterval> | null = null;
let exportSweepInFlight = false;

/**
 * Item 4a — Start the hourly cleanup sweeper across all companies (`.unref()`'d
 * so tests and shutdown exit cleanly). Wired into `apps/dashboard/src/instrumentation.ts`.
 */
export function ensureOrgExportCleanupSweeperStarted(
  env: NodeJS.ProcessEnv = process.env,
  intervalMs: number = ORG_EXPORT_SWEEP_INTERVAL_MS
): () => void {
  if (!activeExportSweeperTimer) {
    activeExportSweeperTimer = setInterval(
      () => {
        if (exportSweepInFlight) return;
        exportSweepInFlight = true;
        void runOrgExportSweepOnce({ env })
          .catch(() => undefined)
          .finally(() => {
            exportSweepInFlight = false;
          });
      },
      Math.max(50, intervalMs)
    );
    activeExportSweeperTimer.unref?.();
  }
  return () => {
    if (activeExportSweeperTimer) {
      clearInterval(activeExportSweeperTimer);
      activeExportSweeperTimer = null;
    }
  };
}

/**
 * Stream an allow-listed (derived strictly from `COMPANY_DATA_REGISTRY`),
 * T43-filtered export archive encrypted on disk as `.exports/<exportId>.zip.enc`.
 *
 * Fail-closed on read errors (Items #1 & #2), omits undecryptable threads with
 * opaque IDs in `skippedUnreadable` (Item #3), streams ONE thread at a time with
 * no duplicate `threads/agent-sessions.json` (Item #7), and updates `lastHeartbeatAt`
 * while running (Item #4c).
 */
async function streamOrgExportToEncryptedDisk(input: {
  readonly orgRoot: string;
  readonly orgId: string;
  readonly orgName: string;
  readonly exportId: string;
  readonly scope: OrgExportScope;
  readonly session: ManagedSession;
  readonly artifactAbs: string;
  readonly exportedAt: string;
  readonly expiresAt: string;
  readonly env: NodeJS.ProcessEnv;
  readonly deps?: OrgExportDeps;
  readonly onHeartbeat?: () => Promise<void>;
}): Promise<{
  readonly report: OrgExportReport;
  readonly plaintextSizeBytes: number;
  readonly encryptedSizeBytes: number;
  readonly skipped: readonly OrgExportSkippedFile[];
}> {
  const {
    orgRoot,
    orgId,
    orgName,
    exportId,
    scope,
    session,
    artifactAbs,
    exportedAt,
    expiresAt,
    env,
    deps,
    onHeartbeat,
  } = input;

  const readJson = deps?.readJsonObjectFile ?? readJsonObjectFile;
  const listPgOrgPaths = deps?.listPostgresJsonStatePathsForOrg ?? listPostgresJsonStatePathsForOrg;
  const readDocJobs = deps?.readDocumentJobsEffect ?? readDocumentJobsEffect;
  const loadOrgRecord = deps?.getOrg ?? getOrg;
  const listAudit = deps?.listManagedAuditEffect ?? listManagedAuditEffect;

  const requesterUserId = session.userId.trim();
  const isPostgres = Boolean(stateDatabaseUrl(env));
  const masterKey = resolveConnectionSecretsKeyMaterial(env);

  const stats = { redacted: 0 };
  const omittedPathSet = new Set<string>();
  const omittedCategories: Record<string, number> = {};
  const skippedUnreadable: OrgExportSkippedFile[] = [];
  const includedFiles: string[] = [];

  const privateCounts = {
    notes: 0,
    threads: 0,
    documents: 0,
    originals: 0,
    pageImages: 0,
    jobs: 0,
  };

  const includedCounts = {
    notes: 0,
    threads: 0,
    documents: 0,
    originals: 0,
    pageImages: 0,
    jobs: 0,
    settings: 0,
    connections: 0,
    billingAndAccess: 0,
    configAndSources: 0,
    legacyChats: 0,
    audit: 0,
    totalEntries: 0,
    uncompressedBytes: 0,
  };

  const recordOmitted = (
    relPath: string,
    override?: { category: OrgExportOmittedCategory; redactedPattern: string }
  ): void => {
    const classified = override ?? classifyOmittedExportPath(relPath, scope);
    omittedPathSet.add(classified.redactedPattern);
    omittedCategories[classified.category] = (omittedCategories[classified.category] ?? 0) + 1;
  };

  const artifactsDir = resolve(artifactAbs, "..");
  await mkdir(artifactsDir, { recursive: true });
  const tempEncPath = `${artifactAbs}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const archive = new StreamingEncryptedZipArchive({
    tempEncPath,
    orgId,
    exportId,
    masterKey,
  });

  /**
   * Read one JSON file, or list it as skipped when it is damaged. Not for the private-thread list
   * or the upload records: those decide what is private, so damage there must fail the export.
   */
  const readJsonOrSkip = async (rel: string): Promise<Record<string, unknown> | null> => {
    try {
      return await readJson(join(orgRoot, rel), env);
    } catch (cause) {
      if (!/corrupt JSON/i.test(cause instanceof Error ? cause.message : String(cause))) {
        throw cause;
      }
      skippedUnreadable.push({ path: rel, reason: "damaged_json" });
      return null;
    }
  };

  const trackAdded = (entryName: string, byteLength: number): void => {
    includedFiles.push(entryName);
    includedCounts.totalEntries += 1;
    includedCounts.uncompressedBytes += byteLength;
  };

  let heartbeatStopped = false;
  let inFlightHeartbeat: Promise<void> | null = null;
  const heartbeatIntervalMs =
    deps?.heartbeatIntervalMs !== undefined && deps.heartbeatIntervalMs > 0
      ? deps.heartbeatIntervalMs
      : ORG_EXPORT_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimer = onHeartbeat
    ? setInterval(() => {
        if (heartbeatStopped || inFlightHeartbeat) return;
        inFlightHeartbeat = (async () => {
          try {
            await onHeartbeat();
          } catch {
            // heartbeat writes are best-effort; never interrupt export completion
          } finally {
            inFlightHeartbeat = null;
          }
        })();
      }, heartbeatIntervalMs)
    : null;
  heartbeatTimer?.unref?.();

  try {
    // 1. Discover files on disk under orgRoot, strictly gated by COMPANY_DATA_REGISTRY.
    const noteDiskRels: string[] = [];
    const originalDiskFiles: Array<{
      readonly rel: string;
      readonly abs: string;
      readonly sha256: string;
      readonly ext: string;
    }> = [];
    const pageImageDiskFiles: Array<{
      readonly rel: string;
      readonly abs: string;
      readonly sha256: string;
      readonly page: string;
    }> = [];
    const diskThreadRels: string[] = [];
    const diskSourceSpecRels: string[] = [];
    const diskLegacyChatThreadRels: string[] = [];

    const walkDisk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (cause: unknown) {
        if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return;
        throw cause;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const abs = join(dir, entry.name);
        if (!isPathContainedInOrgHome(orgRoot, abs)) {
          skippedUnreadable.push({ path: "<outside-org-home>", reason: "path_escape" });
          continue;
        }
        const rel = normalizeRelPath(relative(orgRoot, abs));
        if (!rel || rel.startsWith("..")) {
          skippedUnreadable.push({ path: "<outside-org-home>", reason: "path_escape" });
          continue;
        }
        if (entry.isDirectory()) {
          const omittedDir = matchOmittedDirectoryPrefix(rel);
          if (omittedDir) {
            recordOmitted(rel, omittedDir);
            continue;
          }
          if (rel === "Memory/.clawql") {
            recordOmitted(rel, { category: "unallowlisted", redactedPattern: "Memory/.clawql/*" });
            continue;
          }
          await walkDisk(abs);
          continue;
        }
        if (!entry.isFile()) continue;

        const registryEntry = matchOrgExportAllowlist(rel, scope);
        if (!registryEntry) {
          recordOmitted(rel);
          continue;
        }

        if (registryEntry.id === "fs.memory_notes") {
          noteDiskRels.push(rel);
        } else if (registryEntry.id === "fs.documents_originals") {
          const m = SAFE_ORIGINAL_REL_RE.exec(rel);
          if (m?.[1] && m[2]) {
            originalDiskFiles.push({
              rel,
              abs,
              sha256: m[1].toLowerCase(),
              ext: m[2].toLowerCase(),
            });
          }
        } else if (registryEntry.id === "fs.documents_page_images") {
          const m = SAFE_PAGE_IMAGE_REL_RE.exec(rel);
          if (m?.[1] && m[2]) {
            pageImageDiskFiles.push({ rel, abs, sha256: m[1].toLowerCase(), page: m[2] });
          }
        } else if (
          registryEntry.id === "state.org.agent_sessions" &&
          AGENT_SESSION_THREAD_REL_RE.test(rel)
        ) {
          diskThreadRels.push(rel);
        } else if (registryEntry.id === "state.org.sources_specs" && SOURCE_SPEC_REL_RE.test(rel)) {
          diskSourceSpecRels.push(rel);
        } else if (
          registryEntry.id === "state.org.legacy_chats" &&
          LEGACY_CHAT_THREAD_META_REL_RE.test(rel)
        ) {
          diskLegacyChatThreadRels.push(rel);
        }
      }
    };

    const rootStat = await stat(orgRoot).catch((cause: unknown) => {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw cause;
    });
    if (rootStat?.isDirectory()) {
      await walkDisk(orgRoot);
    }

    // 2. Discover Postgres `clawql_state` rows — FAIL LOUDLY on error (Item #2)!
    const pgOrgRelPaths: string[] = [];
    if (isPostgres) {
      let rawPgPaths: string[];
      try {
        rawPgPaths = await listPgOrgPaths(orgId, env);
      } catch (cause) {
        throw new OrgExportError(
          `Failed to list Postgres state paths for export: ${cause instanceof Error ? cause.message : String(cause)}`,
          500,
          "postgres_state_list_failed"
        );
      }
      const orgPrefix = `orgs/${orgId}/`;
      for (const fullPath of rawPgPaths) {
        const rel = fullPath.startsWith(orgPrefix) ? fullPath.slice(orgPrefix.length) : fullPath;
        pgOrgRelPaths.push(rel);
        if (!matchOrgExportAllowlist(rel, scope)) {
          recordOmitted(rel);
        }
      }
    }

    // Pre-read upload metadata (`state.org.memory_uploads`) — fail loudly on read/parse error (Item #2)
    const uploadsPath = join(orgRoot, "Auth", "memory-uploads.json");
    let uploadsRaw: Record<string, unknown> | null;
    try {
      uploadsRaw = await readJson(uploadsPath, env);
    } catch (cause) {
      throw new OrgExportError(
        `Failed to read Auth/memory-uploads.json: ${cause instanceof Error ? cause.message : String(cause)}`,
        500,
        "export_read_failed"
      );
    }
    const erasedNotePaths = new Set<string>();
    if (uploadsRaw && Array.isArray(uploadsRaw.uploads)) {
      for (const item of uploadsRaw.uploads) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (row.erased === true && typeof row.notePath === "string" && row.notePath.trim()) {
          erasedNotePaths.add(normalizeRelPath(row.notePath.trim()));
        }
      }
    }

    // 3. Export Notes (`fs.memory_notes`: `Memory/**/*.md` + redacted `index.md` / `log.md`)
    const readableNotePaths = new Set<string>();
    const privateUnreadableNotePaths = new Set<string>();
    const readableDocumentSha256s = new Set<string>();
    const privateDocumentSha256s = new Set<string>();

    const catalogRels: string[] = [];
    for (const rel of noteDiskRels) {
      if (isSharedCatalogPath(rel)) {
        catalogRels.push(rel);
        continue;
      }
      if (erasedNotePaths.has(rel)) {
        continue;
      }
      const abs = join(orgRoot, rel);
      const markdown = await readFile(abs, "utf8");
      const frontmatterShas = extractSha256sFromNoteMarkdown(markdown);
      if (!canReadNoteMarkdown(markdown, requesterUserId)) {
        privateUnreadableNotePaths.add(rel);
        privateCounts.notes += 1;
        for (const sha of frontmatterShas) privateDocumentSha256s.add(sha);
        continue;
      }
      readableNotePaths.add(rel);
      for (const sha of frontmatterShas) readableDocumentSha256s.add(sha);
      const zipEntry = `notes/${rel.slice("Memory/".length)}`;
      const written = await archive.addText(zipEntry, markdown);
      trackAdded(zipEntry, written);
      includedCounts.notes += 1;
    }

    for (const rel of catalogRels) {
      const abs = join(orgRoot, rel);
      const rawMarkdown = await readFile(abs, "utf8");
      const redactedCatalog = await redactCatalogMarkdownForRequester({
        vault: orgRoot,
        markdown: rawMarkdown,
        requesterUserId,
      });
      const zipEntry = `notes/${rel.slice("Memory/".length)}`;
      const written = await archive.addText(zipEntry, redactedCatalog);
      trackAdded(zipEntry, written);
      includedCounts.notes += 1;
    }

    const noteReadable = async (notePath: string): Promise<boolean> => {
      const norm = normalizeRelPath(notePath);
      if (!norm || erasedNotePaths.has(norm)) return false;
      if (readableNotePaths.has(norm)) return true;
      if (privateUnreadableNotePaths.has(norm)) return false;
      const abs = join(orgRoot, norm);
      if (!isPathContainedInOrgHome(orgRoot, abs)) return false;
      try {
        const raw = await readFile(abs, "utf8");
        const ok = canReadNoteMarkdown(raw, requesterUserId);
        if (ok) readableNotePaths.add(norm);
        else privateUnreadableNotePaths.add(norm);
        return ok;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return false;
        throw cause;
      }
    };

    // 4. Export Document List (`state.org.memory_uploads`)
    if (uploadsRaw) {
      const rawUploads = Array.isArray(uploadsRaw.uploads) ? uploadsRaw.uploads : [];
      const keptUploads: unknown[] = [];
      for (const item of rawUploads) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (row.erased === true) continue;
        const notePath = normalizeRelPath(String(row.notePath ?? "").trim());
        const sha = sha256FromUploadRow(row);
        const uploaderId = typeof row.uploaderUserId === "string" ? row.uploaderUserId.trim() : "";
        const isPrivateRow = row.visibility === "private";

        let canRead = false;
        if (notePath) {
          const noteOnDiskReadable = await noteReadable(notePath);
          if (noteOnDiskReadable) {
            canRead = true;
            if (sha) readableDocumentSha256s.add(sha);
          } else if (privateUnreadableNotePaths.has(notePath)) {
            canRead = false;
            privateCounts.documents += 1;
            if (sha) privateDocumentSha256s.add(sha);
          } else if (isPrivateRow && uploaderId !== requesterUserId) {
            canRead = false;
            privateCounts.documents += 1;
            if (sha) privateDocumentSha256s.add(sha);
          } else if (!isPrivateRow || uploaderId === requesterUserId) {
            canRead = true;
          }
        } else if (isPrivateRow && uploaderId !== requesterUserId) {
          privateCounts.documents += 1;
          if (sha) privateDocumentSha256s.add(sha);
        }

        if (canRead) {
          keptUploads.push(redactSecretFields(row, stats));
        }
      }
      const written = await archive.addJson("documents/uploads.json", {
        version: typeof uploadsRaw.version === "number" ? uploadsRaw.version : 1,
        uploads: keptUploads,
      });
      trackAdded("documents/uploads.json", written);
      includedCounts.documents += keptUploads.length;
    }

    // 5. Export Document Jobs (`pg.clawql_document_jobs` & `fs.document_jobs_disk` — `allow_cleaned`)
    // Fail loudly on ANY read error (Item #2)!
    let jobsFromStore: DocumentConversionJob[];
    if (isPostgres) {
      try {
        jobsFromStore = await Effect.runPromise(readDocJobs({ orgId, env }));
        const rows = await listPostgresDocumentJobRecords({ orgId, env });
        for (const row of rows) {
          if (isValidJob(row.payload)) continue;
          skippedUnreadable.push({
            path: `Auth/document-jobs/${row.jobId}.json`,
            reason: "damaged_json",
          });
        }
      } catch (cause) {
        throw new OrgExportError(
          `Failed to read document conversion jobs: ${cause instanceof Error ? cause.message : String(cause)}`,
          500,
          "document_jobs_read_failed"
        );
      }
    } else {
      const jobsDir = join(orgRoot, "Auth", "document-jobs");
      let names: string[];
      try {
        names = await readdir(jobsDir);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") {
          names = [];
        } else {
          throw new OrgExportError(
            `Failed to read Auth/document-jobs directory: ${cause instanceof Error ? cause.message : String(cause)}`,
            500,
            "document_jobs_read_failed"
          );
        }
      }
      const loaded: DocumentConversionJob[] = [];
      const skippedBefore = skippedUnreadable.length;
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        let raw: Record<string, unknown> | null;
        try {
          raw = await readJsonOrSkip(`Auth/document-jobs/${name}`);
        } catch (cause) {
          throw new OrgExportError(
            `Failed to read Auth/document-jobs/${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
            500,
            "document_jobs_read_failed"
          );
        }
        if (
          raw &&
          typeof raw.id === "string" &&
          typeof raw.status === "string" &&
          typeof raw.orgId === "string"
        ) {
          loaded.push(raw as unknown as DocumentConversionJob);
        }
      }
      if (loaded.length > 0 || skippedUnreadable.length > skippedBefore) {
        jobsFromStore = loaded;
      } else {
        try {
          jobsFromStore = await Effect.runPromise(readDocJobs({ orgId, env }));
        } catch (cause) {
          throw new OrgExportError(
            `Failed to read document conversion jobs: ${cause instanceof Error ? cause.message : String(cause)}`,
            500,
            "document_jobs_read_failed"
          );
        }
      }
    }

    if (jobsFromStore.length > 0) {
      const keptJobs: PublicDocumentConversionJob[] = [];
      let sawPgStaging = false;
      for (const job of jobsFromStore) {
        if (job.stagingRelPath?.startsWith("pg:")) sawPgStaging = true;
        const jobNotePath = job.notePath ? normalizeRelPath(job.notePath) : "";
        const privateOtherOwner =
          job.visibility === "private" && job.uploaderUserId.trim() !== requesterUserId;
        const unreadableLinkedNote =
          Boolean(jobNotePath) && privateUnreadableNotePaths.has(jobNotePath);
        if (privateOtherOwner || unreadableLinkedNote) {
          privateCounts.jobs += 1;
          continue;
        }
        keptJobs.push(
          redactSecretFields(sanitizeDocumentJobForApi(job), stats) as PublicDocumentConversionJob
        );
      }
      if (sawPgStaging) {
        recordOmitted("clawql_document_staging", {
          category: "staging",
          redactedPattern: "clawql_document_staging",
        });
      }
      const written = await archive.addJson("documents/jobs.json", {
        version: 1,
        jobs: keptJobs,
      });
      trackAdded("documents/jobs.json", written);
      includedCounts.jobs += keptJobs.length;
    }

    // 6. Export Originals (`fs.documents_originals`) — ONLY when requester can read >=1 non-erased note with that SHA-256
    for (const orig of originalDiskFiles) {
      if (readableDocumentSha256s.has(orig.sha256)) {
        const zipEntry = `documents/originals/${orig.sha256}.${orig.ext}`;
        const written = await archive.addFileStream(zipEntry, orig.abs);
        trackAdded(zipEntry, written);
        includedCounts.originals += 1;
      } else if (privateDocumentSha256s.has(orig.sha256)) {
        privateCounts.originals += 1;
      } else {
        recordOmitted(orig.rel, {
          category: "unreferenced_original",
          redactedPattern: "Documents/<unreferenced>",
        });
      }
    }

    // 7. Export Scan Page Pictures (`fs.documents_page_images`) — ONLY when SHA-256 is readable
    for (const pageImg of pageImageDiskFiles) {
      if (readableDocumentSha256s.has(pageImg.sha256)) {
        const zipEntry = `documents/pages/${pageImg.sha256}/page-${pageImg.page}.png`;
        const written = await archive.addFileStream(zipEntry, pageImg.abs);
        trackAdded(zipEntry, written);
        includedCounts.pageImages += 1;
      } else if (privateDocumentSha256s.has(pageImg.sha256)) {
        privateCounts.pageImages += 1;
      } else {
        recordOmitted(pageImg.rel, {
          category: "unreferenced_original",
          redactedPattern: "Documents/pages/<unreferenced>",
        });
      }
    }

    // 8. Export Threads (`state.org.agent_sessions`) — Stream ONE thread at a time (Item #7),
    //    fail-closed private-thread registry (Item #1), omit undecryptable threads (Item #3),
    //    and drop duplicate `threads/agent-sessions.json` (Item #7)!
    const privateThreadSessionIds = await loadPrivateThreadSessionIds(orgRoot, env, readJson);
    const sessionExportFilter = {
      requesterUserId,
      privateThreadSessionIds,
      noteReadable,
    };

    const seenThreadIds = new Set<string>();
    const streamOneThread = async (
      fallbackId: string,
      rawRow: Record<string, unknown>
    ): Promise<void> => {
      if (rawRow.deleted === true && typeof rawRow.encryptedSecrets !== "string") return;
      const opaqueId =
        (typeof rawRow.id === "string" && isSafeAgentSessionId(rawRow.id.trim())
          ? rawRow.id.trim()
          : fallbackId) || "unknown";
      if (seenThreadIds.has(opaqueId)) return;
      seenThreadIds.add(opaqueId);

      // Item #3: If decryption fails, OMIT the thread completely and record opaque ID in skippedUnreadable!
      let decrypted: Record<string, unknown> = rawRow;
      if (typeof rawRow.encryptedSecrets === "string") {
        try {
          decrypted = decryptAgentSessionThread(rawRow, orgId, env);
        } catch {
          skippedUnreadable.push({
            path: `threads/${opaqueId}`,
            reason: "undecryptable_thread",
          });
          return;
        }
      }
      if (decrypted.deleted === true || decrypted.deletedAt) return;

      const allowed = await shouldExportAgentChatSession(
        decrypted as AgentSessionExportRow,
        sessionExportFilter
      );
      if (!allowed) {
        privateCounts.threads += 1;
        return;
      }

      const redacted = redactSecretFields(decrypted, stats) as Record<string, unknown>;
      const targetId =
        typeof decrypted.id === "string" && isSafeAgentSessionId(decrypted.id.trim())
          ? decrypted.id.trim()
          : opaqueId;
      if (!isSafeAgentSessionId(targetId)) {
        skippedUnreadable.push({
          path: `threads/${opaqueId}`,
          reason: "invalid_thread_id",
        });
        return;
      }
      const threadZip = `threads/${targetId}.json`;
      const written = await archive.addJson(threadZip, redacted);
      trackAdded(threadZip, written);
      includedCounts.threads += 1;
    };

    const journalPath = join(orgRoot, "Dashboard", "agent-sessions.json");
    const usePgJournal = shouldUsePostgresJsonState(journalPath, env);

    if (usePgJournal) {
      // The journal row is separate from the per-thread rows. A damaged journal
      // must still be listed, the same way a damaged journal file is on disk.
      await readJsonOrSkip("Dashboard/agent-sessions.json");
      for (const rel of pgOrgRelPaths) {
        const m = AGENT_SESSION_THREAD_REL_RE.exec(rel);
        if (!m?.[1] || !isSafeAgentSessionId(m[1])) continue;
        const threadId = m[1];
        let raw: Record<string, unknown> | null;
        try {
          raw = await readJson(
            join(orgRoot, "Dashboard", "agent-sessions", `${threadId}.json`),
            env
          );
        } catch (cause) {
          throw new OrgExportError(
            `Failed to read thread ${threadId}: ${cause instanceof Error ? cause.message : String(cause)}`,
            500,
            "thread_read_failed"
          );
        }
        if (!raw) continue;
        await streamOneThread(threadId, raw);
      }
    } else {
      // Disk mode: first stream standalone thread files one at a time
      for (const rel of diskThreadRels) {
        const m = AGENT_SESSION_THREAD_REL_RE.exec(rel);
        const threadId = m?.[1] && isSafeAgentSessionId(m[1]) ? m[1] : "unknown";
        let raw: Record<string, unknown> | null;
        try {
          raw = await readJson(join(orgRoot, rel), env);
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : String(cause);
          if (/corrupt JSON/i.test(msg)) {
            skippedUnreadable.push({
              path: `threads/${threadId}`,
              reason: "unparseable_thread",
            });
            continue;
          }
          throw new OrgExportError(`Failed to read ${rel}: ${msg}`, 500, "thread_read_failed");
        }
        if (!raw) continue;
        await streamOneThread(threadId, raw);
      }

      // Then stream any additional threads from `Dashboard/agent-sessions.json` one at a time
      let journalRaw: Record<string, unknown> | null;
      try {
        journalRaw = await readJsonOrSkip("Dashboard/agent-sessions.json");
      } catch (cause) {
        throw new OrgExportError(
          `Failed to read Dashboard/agent-sessions.json: ${cause instanceof Error ? cause.message : String(cause)}`,
          500,
          "thread_journal_read_failed"
        );
      }
      if (journalRaw && Array.isArray(journalRaw.sessions)) {
        for (let i = 0; i < journalRaw.sessions.length; i += 1) {
          const item = journalRaw.sessions[i];
          if (!item || typeof item !== "object") continue;
          const row = item as Record<string, unknown>;
          const fallbackId =
            typeof row.id === "string" && isSafeAgentSessionId(row.id.trim())
              ? row.id.trim()
              : `row_${i}`;
          await streamOneThread(fallbackId, row);
        }
      }
    }

    // 8b. Export Legacy Local Chats (`state.org.legacy_chats`: `Dashboard/chats/index.json` & `Dashboard/chats/threads/<id>/meta.json`)
    // In member self-export (`scope: "self"`), ownerless legacy chats are EXCLUDED and counted in `omittedOwnerlessLegacyChats`.
    const omittedOwnerlessLegacyChatIds = new Set<string>();
    const legacyThreadMetaRels = new Set<string>(diskLegacyChatThreadRels);
    for (const rel of pgOrgRelPaths) {
      if (LEGACY_CHAT_THREAD_META_REL_RE.test(rel)) legacyThreadMetaRels.add(rel);
    }
    const legacyIndexRaw = await readJsonOrSkip("Dashboard/chats/index.json");
    if (legacyIndexRaw) {
      const threads = Array.isArray(legacyIndexRaw.threads) ? legacyIndexRaw.threads : null;
      const filteredThreads = threads
        ? threads.filter((t) => {
            if (!t || typeof t !== "object") return false;
            const row = t as { id?: unknown; ownerUserId?: unknown; createdByUserId?: unknown };
            const owner = String(row.ownerUserId ?? row.createdByUserId ?? "").trim();
            if (!owner) {
              if (scope === "self") {
                const id =
                  typeof row.id === "string" && row.id.trim()
                    ? row.id.trim()
                    : `index_${omittedOwnerlessLegacyChatIds.size}`;
                omittedOwnerlessLegacyChatIds.add(id);
                return false;
              }
              return true;
            }
            return owner === requesterUserId;
          })
        : null;
      const rootOwner = String(
        legacyIndexRaw.ownerUserId ?? legacyIndexRaw.createdByUserId ?? ""
      ).trim();

      if (!threads && !rootOwner && scope === "self") {
        omittedOwnerlessLegacyChatIds.add("__index__");
        recordOmitted("Dashboard/chats/index.json", {
          category: "ownerless_legacy_chat",
          redactedPattern: "Dashboard/chats/index.json",
        });
      } else {
        if (threads && omittedOwnerlessLegacyChatIds.size > 0 && scope === "self") {
          recordOmitted("Dashboard/chats/index.json", {
            category: "ownerless_legacy_chat",
            redactedPattern: "Dashboard/chats/index.json",
          });
        }
        const shouldEmitIndex =
          scope === "org" ||
          (filteredThreads
            ? filteredThreads.length > 0
            : Boolean(rootOwner && rootOwner === requesterUserId));
        if (shouldEmitIndex) {
          const filteredIndex = filteredThreads
            ? { ...legacyIndexRaw, threads: filteredThreads }
            : legacyIndexRaw;
          const written = await archive.addJson(
            "legacy-chats/index.json",
            redactSecretFields(filteredIndex, stats)
          );
          trackAdded("legacy-chats/index.json", written);
          includedCounts.legacyChats += 1;
        }
      }
    }
    for (const rel of [...legacyThreadMetaRels].sort()) {
      const m = LEGACY_CHAT_THREAD_META_REL_RE.exec(rel);
      if (!m?.[1]) continue;
      const metaRaw = await readJsonOrSkip(rel);
      if (!metaRaw) continue;
      const owner = String(metaRaw.ownerUserId ?? metaRaw.createdByUserId ?? "").trim();
      if (!owner && scope === "self") {
        omittedOwnerlessLegacyChatIds.add(m[1]);
        recordOmitted(rel, {
          category: "ownerless_legacy_chat",
          redactedPattern: "Dashboard/chats/threads/*",
        });
        continue;
      }
      if (owner && owner !== requesterUserId) {
        privateCounts.threads += 1;
        continue;
      }
      const zipPath = `legacy-chats/threads/${m[1]}/meta.json`;
      const written = await archive.addJson(zipPath, redactSecretFields(metaRaw, stats));
      trackAdded(zipPath, written);
      includedCounts.legacyChats += 1;
    }

    // 9. Admin-only org-wide stores (NEVER included in `scope === "self"`)
    // Every `org_admin_only` entry from `COMPANY_DATA_REGISTRY` is exported here!
    let exportedKeyMetadataCount = 0;
    let exportedAuditCount = 0;

    if (scope === "org") {
      const readRequiredOrAbsentJson = async (
        rel: string
      ): Promise<Record<string, unknown> | null> => {
        try {
          return await readJsonOrSkip(rel);
        } catch (cause) {
          throw new OrgExportError(
            `Failed to read ${rel}: ${cause instanceof Error ? cause.message : String(cause)}`,
            500,
            "export_read_failed"
          );
        }
      };

      // `state.org.dashboard_settings_and_policy` (all 6 files)
      const settingsTargets: ReadonlyArray<{ readonly rel: string; readonly zipPath: string }> = [
        { rel: "Dashboard/settings.json", zipPath: "settings/settings.json" },
        { rel: "Dashboard/data-policy.json", zipPath: "settings/data-policy.json" },
        { rel: "Dashboard/usage-limits.json", zipPath: "settings/usage-limits.json" },
        { rel: "Dashboard/agent-chat-usage.json", zipPath: "settings/agent-chat-usage.json" },
        { rel: "Dashboard/agent-models.json", zipPath: "settings/agent-models.json" },
        { rel: "Dashboard/local-inference.json", zipPath: "settings/local-inference.json" },
      ];
      for (const target of settingsTargets) {
        const parsed = await readRequiredOrAbsentJson(target.rel);
        if (!parsed) continue;
        const written = await archive.addJson(target.zipPath, redactSecretFields(parsed, stats));
        trackAdded(target.zipPath, written);
        includedCounts.settings += 1;
      }

      // `state.org.connections_metadata` (`Connections/accounts.json` + `Connections/registry.json`)
      const accountsRaw = await readRequiredOrAbsentJson("Connections/accounts.json");
      if (accountsRaw) {
        const sanitized = sanitizeConnectionAccountsForExport(accountsRaw, stats);
        const written = await archive.addJson("connections/accounts.json", sanitized);
        trackAdded("connections/accounts.json", written);
        includedCounts.connections += 1;
      }
      const registryRaw = await readRequiredOrAbsentJson("Connections/registry.json");
      if (registryRaw) {
        const written = await archive.addJson(
          "connections/registry.json",
          redactSecretFields(registryRaw, stats)
        );
        trackAdded("connections/registry.json", written);
        includedCounts.connections += 1;
      }

      // `state.org.review_evidence` (`Auth/review-evidence.json`)
      const reviewEvidenceRaw = await readRequiredOrAbsentJson("Auth/review-evidence.json");
      if (reviewEvidenceRaw) {
        const written = await archive.addJson(
          "organization/review-evidence.json",
          redactSecretFields(reviewEvidenceRaw, stats)
        );
        trackAdded("organization/review-evidence.json", written);
        includedCounts.billingAndAccess += 1;
      }

      // `state.org.sources_specs` (`sources/<id>/(spec|introspection|openapi).json`)
      const sourceSpecRels = new Set<string>(diskSourceSpecRels);
      for (const rel of pgOrgRelPaths) {
        if (SOURCE_SPEC_REL_RE.test(rel)) sourceSpecRels.add(rel);
      }
      for (const rel of [...sourceSpecRels].sort()) {
        const parsed = await readRequiredOrAbsentJson(rel);
        if (!parsed) continue;
        const written = await archive.addJson(rel, redactSecretFields(parsed, stats));
        trackAdded(rel, written);
        includedCounts.configAndSources += 1;
      }

      // `state.org.gateway_network_sandbox_config` (all 10 files)
      const configTargets: ReadonlyArray<{ readonly rel: string; readonly zipPath: string }> = [
        { rel: "ManagedGateway/gateway.json", zipPath: "config/managed-gateway.json" },
        { rel: "operation-risk.json", zipPath: "config/operation-risk.json" },
        { rel: "sync.json", zipPath: "config/sync.json" },
        { rel: "network/network.json", zipPath: "config/network.json" },
        { rel: "sandbox/config.json", zipPath: "config/sandbox-config.json" },
        { rel: "sandbox/verify-last.json", zipPath: "config/sandbox-verify-last.json" },
        { rel: "Inference/pipeline.json", zipPath: "config/inference-pipeline.json" },
        { rel: "Inference/fallback-chains.json", zipPath: "config/inference-fallback-chains.json" },
        { rel: "Inference/tier-map.json", zipPath: "config/inference-tier-map.json" },
        {
          rel: "Inference/tier-map.adapters.json",
          zipPath: "config/inference-tier-map-adapters.json",
        },
      ];
      for (const target of configTargets) {
        const parsed = await readRequiredOrAbsentJson(target.rel);
        if (!parsed) continue;
        const written = await archive.addJson(target.zipPath, redactSecretFields(parsed, stats));
        trackAdded(target.zipPath, written);
        includedCounts.configAndSources += 1;
      }

      // `state.org.org_credits` (`allow_cleaned` — purchase tokens/encrypted secrets stripped)
      const creditsRaw = await readRequiredOrAbsentJson("Payments/org-credits.json");
      if (creditsRaw) {
        const sanitized = sanitizeOrgCreditsForExport(creditsRaw, stats);
        const written = await archive.addJson("organization/org-credits.json", sanitized);
        trackAdded("organization/org-credits.json", written);
        includedCounts.billingAndAccess += 1;
      }

      // Org members & plan — FAIL LOUDLY on error from `getOrg` (Item #2)!
      let orgRecord: OrgRecord | undefined;
      try {
        orgRecord = await loadOrgRecord(orgId, env);
      } catch (cause) {
        throw new OrgExportError(
          `Failed to load organization record: ${cause instanceof Error ? cause.message : String(cause)}`,
          500,
          "org_record_read_failed"
        );
      }
      if (orgRecord) {
        const written = await archive.addJson(
          "organization/members-and-plan.json",
          projectOrgMembersAndPlan(orgRecord)
        );
        trackAdded("organization/members-and-plan.json", written);
        includedCounts.billingAndAccess += 1;
      }

      // `state.org.api_keys` (`allow_cleaned` — secret/secretHash/salt stripped)
      const keysRaw = await readRequiredOrAbsentJson("Auth/api-keys.json");
      const keyMetadata: Record<string, unknown>[] =
        keysRaw && Array.isArray(keysRaw.keys)
          ? keysRaw.keys
              .filter((k): k is Record<string, unknown> => Boolean(k && typeof k === "object"))
              .map((k) => {
                if ("secret" in k) stats.redacted += 1;
                if ("secretHash" in k) stats.redacted += 1;
                if ("salt" in k) stats.redacted += 1;
                return exportKeyMetadataFields(k);
              })
          : [];
      exportedKeyMetadataCount = keyMetadata.length;
      const keysWritten = await archive.addJson("metadata/api-keys.json", {
        version: 1,
        keys: keyMetadata,
      });
      trackAdded("metadata/api-keys.json", keysWritten);
      includedCounts.billingAndAccess += 1;

      // `state.org.runners` (`allow_cleaned` — Dashboard/runners.json & Dashboard/agent-chat-runners.json)
      const runnersRaw = await readRequiredOrAbsentJson("Dashboard/runners.json");
      if (runnersRaw) {
        const sanitized = sanitizeRunnersForExport(runnersRaw, stats);
        const written = await archive.addJson("organization/runners.json", sanitized);
        trackAdded("organization/runners.json", written);
        includedCounts.billingAndAccess += 1;
      }
      const agentChatRunnersRaw = await readRequiredOrAbsentJson(
        "Dashboard/agent-chat-runners.json"
      );
      if (agentChatRunnersRaw) {
        const sanitized = sanitizeRunnersForExport(agentChatRunnersRaw, stats);
        const written = await archive.addJson("organization/agent-chat-runners.json", sanitized);
        trackAdded("organization/agent-chat-runners.json", written);
        includedCounts.billingAndAccess += 1;
      }

      // Console audit view (`metadata/audit-view.json`) — fail loudly on error (Item #2)
      let audit;
      try {
        audit = await Effect.runPromise(listAudit({ orgId, env }));
      } catch (cause) {
        throw new OrgExportError(
          `Failed to load console audit feed: ${cause instanceof Error ? cause.message : String(cause)}`,
          500,
          "audit_read_failed"
        );
      }
      exportedAuditCount = audit.entries.length;
      const auditWritten = await archive.addJson("metadata/audit-view.json", {
        source: audit.source,
        entries: audit.entries,
        incident: audit.incident,
      });
      trackAdded("metadata/audit-view.json", auditWritten);
      includedCounts.audit = audit.entries.length;
    }

    const totalPrivateOmitted =
      privateCounts.notes +
      privateCounts.threads +
      privateCounts.documents +
      privateCounts.originals +
      privateCounts.pageImages +
      privateCounts.jobs;

    const omittedOtherMembersPrivateItems: OrgExportOmittedPrivateCounts = {
      ...privateCounts,
      total: totalPrivateOmitted,
    };

    const activeRegistryIds = COMPANY_DATA_REGISTRY.filter(
      (e) =>
        isCompanyDataExportablePolicy(e.exportPolicy) &&
        (scope === "org" || EXPORT_SCOPE_BY_REGISTRY_ID[e.id] === "shared_and_self")
    )
      .map((e) => e.id)
      .sort();

    const reportDraft: OrgExportReport = {
      version: 2,
      kind: "clawql_org_data_export_report",
      exportId,
      scope,
      exportedAt,
      expiresAt,
      orgId,
      orgName,
      exportedBy: {
        userId: session.userId,
        email: session.email,
        role: session.role,
      },
      storageMode: isPostgres ? "postgres" : "disk",
      encryptedAtRest: true,
      registryStoreIds: activeRegistryIds,
      includedFiles: [
        ...includedFiles,
        "export-report.json",
        "metadata/export-manifest.json",
      ].sort(),
      includedCounts: {
        ...includedCounts,
        totalEntries: includedCounts.totalEntries + 2,
      },
      redactedFieldCount: stats.redacted,
      omittedPaths: [...omittedPathSet].sort(),
      omittedCategories,
      omittedOtherMembersPrivateItems,
      omittedOwnerlessLegacyChats: omittedOwnerlessLegacyChatIds.size,
      skippedUnreadable,
      notes: [
        "Export allow-list is derived strictly from COMPANY_DATA_REGISTRY (`allow` and `allow_cleaned`); anything else is omitted and listed under omittedPaths/omittedCategories.",
        "Secrets, keys, tokens, databases, staging files, partial replies, RPC transport, terminal output, preview state, workspaces, and temporary export archives are never exported.",
        "Private notes, threads, documents, originals, scan page pictures, and conversion jobs belonging to other members are omitted; exact counts appear in omittedOtherMembersPrivateItems.",
        scope === "self"
          ? "Self-export includes your own private items and shared org items you can read, and excludes org-wide billing/admin settings."
          : "Organization export includes org-wide non-secret metadata, shared items, and the exporting admin's own private items; each member can run a self-export for their own private items.",
        "Export archives are encrypted at rest with AES-256-GCM, excluded from backups, expire after 24 hours, and require a recent sign-in to download.",
      ],
    };

    const reportBytes = await archive.addJson("export-report.json", reportDraft);
    const manifestBytes = await archive.addJson("metadata/export-manifest.json", {
      ...reportDraft,
      kind: "clawql_org_data_export",
      counts: {
        totalEntries: reportDraft.includedCounts.totalEntries,
        redactedFieldCount: stats.redacted,
        skippedFiles: skippedUnreadable.length,
        keyMetadataCount: exportedKeyMetadataCount,
        auditEntryCount: exportedAuditCount,
        omittedPrivateItems: totalPrivateOmitted,
      },
      skipped: skippedUnreadable,
    });

    const finalReport: OrgExportReport = {
      ...reportDraft,
      includedCounts: {
        ...reportDraft.includedCounts,
        uncompressedBytes: includedCounts.uncompressedBytes + reportBytes + manifestBytes,
      },
    };

    await archive.finalize();
    await rename(tempEncPath, artifactAbs);
    const encStat = await stat(artifactAbs);

    return {
      report: finalReport,
      plaintextSizeBytes: archive.getPlaintextZipBytes(),
      encryptedSizeBytes: encStat.size,
      skipped: skippedUnreadable,
    };
  } catch (cause) {
    archive.abort();
    await rm(tempEncPath, { force: true }).catch(() => undefined);
    throw cause;
  } finally {
    heartbeatStopped = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (inFlightHeartbeat) {
      await inFlightHeartbeat;
    }
  }
}

const activeBackgroundExports = new Map<string, Promise<OrgExportJob>>();

/** Await an in-flight background export job (primarily for deterministic tests). */
export async function waitForOrgExportJobForTests(exportId: string): Promise<OrgExportJob | null> {
  const pending = activeBackgroundExports.get(exportId);
  if (!pending) return null;
  return pending;
}

/** Run a queued export job to completion, streaming an encrypted zip to disk and updating job state. */
export const runOrgExportJobEffect = (input: {
  readonly job: OrgExportJob;
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
  readonly deps?: OrgExportDeps;
}): Effect.Effect<OrgExportJob, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = yield* sanitizeOrgIdEffect(input.job.orgId).pipe(
      Effect.mapError(mapOrgIdPathError)
    );
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });
    const artifactAbs = exportArtifactPath({
      orgRoot,
      orgId,
      exportId: input.job.exportId,
      env,
    });

    const startedAt = new Date().toISOString();
    let currentRunningJob: OrgExportJob = {
      ...input.job,
      status: "running",
      startedAt,
      lastHeartbeatAt: startedAt,
      updatedAt: startedAt,
    };
    const writeJson = input.deps?.writeJsonObjectFileAtomic ?? writeJsonObjectFileAtomic;
    const updateJob = input.deps?.updateJsonObject ?? updateJsonObject;
    const readJson = input.deps?.readJsonObjectFile ?? readJsonObjectFile;
    const jobStatePath = exportJobStatePath(orgRoot, input.job.exportId);
    let jobFinalized = false;

    yield* Effect.tryPromise({
      try: () => writeJobRecord(orgRoot, currentRunningJob, env, writeJson),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "failed to persist running export job",
          500,
          "export_state_write_failed"
        ),
    });

    const streamed = yield* Effect.tryPromise({
      try: () =>
        streamOrgExportToEncryptedDisk({
          orgRoot,
          orgId,
          orgName: input.job.orgName,
          exportId: input.job.exportId,
          scope: input.job.scope,
          session: input.session,
          artifactAbs,
          exportedAt: startedAt,
          expiresAt: input.job.expiresAt,
          env,
          deps: input.deps,
          onHeartbeat: async () => {
            if (jobFinalized) return;
            const hb = new Date().toISOString();
            if (input.deps?.updateJsonObject || !input.deps?.writeJsonObjectFileAtomic) {
              let persisted: OrgExportJob | null = null;
              await updateJob(
                jobStatePath,
                (current) => {
                  if (
                    jobFinalized ||
                    !isValidOrgExportJob(current) ||
                    current.status !== "running"
                  ) {
                    return (current ?? currentRunningJob) as Record<string, unknown>;
                  }
                  const next: OrgExportJob = {
                    ...current,
                    lastHeartbeatAt: hb,
                    updatedAt: hb,
                  };
                  persisted = next;
                  return next as unknown as Record<string, unknown>;
                },
                env
              );
              if (persisted) currentRunningJob = persisted;
              return;
            }
            const current = await readJson(jobStatePath, env).catch(() => null);
            if (jobFinalized || (isValidOrgExportJob(current) && current.status !== "running")) {
              return;
            }
            currentRunningJob = {
              ...currentRunningJob,
              lastHeartbeatAt: hb,
              updatedAt: hb,
            };
            await writeJobRecord(orgRoot, currentRunningJob, env, writeJson);
          },
        }),
      catch: (cause) =>
        cause instanceof OrgExportError
          ? cause
          : isStringTooLongError(cause)
            ? new OrgExportError(
                "Export failed because one text file, or the list of files, is over the 512 MB limit. No export file was saved.",
                500,
                "export_text_too_large"
              )
            : new OrgExportError(
                cause instanceof Error ? cause.message : "export build failed",
                500,
                "export_zip_failed"
              ),
    }).pipe(Effect.result);

    jobFinalized = true;

    if (streamed._tag === "Failure") {
      const err = streamed.failure;
      const failedAt = new Date().toISOString();
      const failedJob: OrgExportJob = {
        ...currentRunningJob,
        status: "failed",
        updatedAt: failedAt,
        finishedAt: failedAt,
        error: err.message,
        errorCode: err.code,
      };
      yield* Effect.tryPromise({
        try: () => writeJobRecord(orgRoot, failedJob, env, writeJson),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      return yield* Effect.fail(err);
    }

    const finishedAt = new Date().toISOString();
    const readyJob: OrgExportJob = {
      ...currentRunningJob,
      status: "ready",
      lastHeartbeatAt: finishedAt,
      updatedAt: finishedAt,
      finishedAt,
      sizeBytes: streamed.success.plaintextSizeBytes,
      encryptedSizeBytes: streamed.success.encryptedSizeBytes,
      report: streamed.success.report,
    };
    yield* Effect.tryPromise({
      try: () => writeJobRecord(orgRoot, readyJob, env, writeJson),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "failed to persist ready export job",
          500,
          "export_state_write_failed"
        ),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId,
        actor: input.session.displayName || input.session.email,
        action: "org.export",
        outcome: `Exported ${input.job.scope} data zip (${readyJob.report?.includedCounts.totalEntries ?? 0} entries, ${readyJob.report?.omittedOtherMembersPrivateItems.total ?? 0} other members' private items omitted)`,
        tone: "ok",
      },
      input.env
    );

    return readyJob;
  });

/**
 * Start a background streamed export job (`scope: "org"` for admins, `scope: "self"` for any member).
 * Stores job state under `Dashboard/org-exports/<exportId>.json` (Postgres `clawql_state` or disk).
 */
export const startOrgExportJobEffect = (input: {
  readonly session: ManagedSession;
  readonly scope?: OrgExportScope;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
  readonly expiryMs?: number;
  readonly runInBackground?: boolean;
  readonly deps?: OrgExportDeps;
}): Effect.Effect<OrgExportJob, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const scope: OrgExportScope = input.scope ?? "org";
    yield* assertScopeAuthorizedEffect(input.session, scope);
    yield* freshSignInOrFail(input.session, env);

    const orgId = yield* sanitizeOrgIdEffect(input.session.orgId).pipe(
      Effect.mapError(mapOrgIdPathError)
    );
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });

    const nowMs = input.nowMs ?? Date.now();
    const expiryMs = resolveExportExpiryMs(env, input.expiryMs);
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + expiryMs).toISOString();
    const day = createdAt.slice(0, 10);
    const exportId = `exp_${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
    const filename =
      scope === "self"
        ? `clawql-self-export-${orgId}-${day}.zip`
        : `clawql-org-export-${orgId}-${day}.zip`;

    yield* pruneExpiredOrgExportsEffect({ orgId, nowMs, env }).pipe(Effect.ignore);

    const queuedJob: OrgExportJob = {
      version: 1,
      exportId,
      orgId,
      orgName: input.session.orgName,
      scope,
      requestedByUserId: input.session.userId,
      requestedByEmail: input.session.email,
      requestedByDisplayName: input.session.displayName,
      requestedByRole: input.session.role,
      status: "queued",
      createdAt,
      updatedAt: createdAt,
      expiresAt,
      filename,
    };

    const writeJson = input.deps?.writeJsonObjectFileAtomic ?? writeJsonObjectFileAtomic;
    yield* Effect.tryPromise({
      try: () => writeJobRecord(orgRoot, queuedJob, env, writeJson),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "failed to create export job",
          500,
          "export_state_write_failed"
        ),
    });

    if (input.runInBackground === false) {
      return yield* runOrgExportJobEffect({
        job: queuedJob,
        session: input.session,
        env,
        deps: input.deps,
      });
    }

    const bgPromise = (async (): Promise<OrgExportJob> => {
      try {
        return await Effect.runPromise(
          runOrgExportJobEffect({
            job: queuedJob,
            session: input.session,
            env,
            deps: input.deps,
          })
        );
      } catch {
        const failed = await readJobRecord(orgRoot, exportId, env).catch(() => null);
        return (
          failed ?? {
            ...queuedJob,
            status: "failed",
            updatedAt: new Date().toISOString(),
            error: "Export failed",
          }
        );
      } finally {
        activeBackgroundExports.delete(exportId);
      }
    })();
    activeBackgroundExports.set(exportId, bgPromise);

    return queuedJob;
  });

/**
 * Fetch status + report for an export job, enforcing org isolation, requester
 * ownership, 24-hour expiry, and stuck-running heartbeat recovery (>=10 min).
 */
export const getOrgExportJobEffect = (input: {
  readonly session: ManagedSession;
  readonly exportId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<OrgExportJob, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    const exportId = yield* validateExportIdEffect(input.exportId);
    const orgId = yield* sanitizeOrgIdEffect(input.session.orgId).pipe(
      Effect.mapError(mapOrgIdPathError)
    );
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });

    const job = yield* Effect.tryPromise({
      try: () => readJobRecord(orgRoot, exportId, env),
      catch: () => new OrgExportError("failed to read export job", 500, "export_read_failed"),
    });
    if (!job || job.orgId !== orgId) {
      if (job && job.orgId !== orgId) {
        recordCrossOrgRefusalMetric("export");
      }
      return yield* Effect.fail(new OrgExportError("Export not found", 404, "export_not_found"));
    }
    if (job.requestedByUserId !== input.session.userId) {
      return yield* Effect.fail(
        new OrgExportError("You cannot access another member's export", 403, "export_forbidden")
      );
    }
    // The person may have lost admin access since they started a whole-company export.
    yield* assertScopeAuthorizedEffect(input.session, job.scope);

    // 4c: If running without heartbeat for >= 10 minutes, mark failed and clean temp files
    if (isRunningJobStuck(job, nowMs)) {
      const nowIso = new Date(nowMs).toISOString();
      const failedJob: OrgExportJob = {
        ...job,
        status: "failed",
        updatedAt: nowIso,
        finishedAt: nowIso,
        error: "Export job timed out without heartbeat (server may have restarted)",
        errorCode: "export_stalled",
      };
      const artifactsDir = resolveOrgExportArtifactsDir({ orgRoot, orgId, env });
      yield* Effect.tryPromise({
        try: async () => {
          await writeJobRecord(orgRoot, failedJob, env);
          await removeTempArtifactsForExport(artifactsDir, exportId);
        },
        catch: () => undefined,
      }).pipe(Effect.ignore);
      return failedJob;
    }

    const expMs = Date.parse(job.expiresAt);
    if (job.status === "expired" || (Number.isFinite(expMs) && nowMs >= expMs)) {
      const encAbs = exportArtifactPath({ orgRoot, orgId, exportId, env });
      yield* Effect.tryPromise({
        try: async () => {
          await rm(encAbs, { force: true }).catch(() => undefined);
          if (job.status !== "expired") {
            await writeJobRecord(
              orgRoot,
              { ...job, status: "expired", updatedAt: new Date(nowMs).toISOString() },
              env
            ).catch(() => undefined);
          }
        },
        catch: () => undefined,
      }).pipe(Effect.ignore);
      return yield* Effect.fail(
        new OrgExportError(
          "Export link has expired (exports are removed after 24 hours)",
          410,
          "export_expired"
        )
      );
    }

    return job;
  });

/** List recent non-expired export jobs belonging strictly to `session.userId` in `session.orgId`. */
export const listOrgExportJobsForUserEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<readonly OrgExportJob[], OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    const orgId = yield* sanitizeOrgIdEffect(input.session.orgId).pipe(
      Effect.mapError(mapOrgIdPathError)
    );
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });
    yield* pruneExpiredOrgExportsEffect({ orgId, nowMs, env }).pipe(Effect.ignore);

    const all = yield* Effect.tryPromise({
      try: () => listAllOrgExportJobs(orgRoot, orgId, env),
      catch: () => new OrgExportError("failed to list exports", 500, "export_read_failed"),
    });
    return all.filter(
      (job) =>
        job.orgId === orgId &&
        job.requestedByUserId === input.session.userId &&
        job.status !== "expired" &&
        Date.parse(job.expiresAt) > nowMs
    );
  });

/**
 * Authorize and open a ready encrypted export archive for on-the-fly streaming decryption.
 * Enforces recent sign-in (`401`), requester ownership (`403`), org isolation (`404`),
 * and 24-hour expiry (`410`).
 */
export const openOrgExportDownloadEffect = (input: {
  readonly session: ManagedSession;
  readonly exportId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<OrgExportDownloadHandle, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const job = yield* getOrgExportJobEffect(input);
    yield* freshSignInOrFail(
      input.session,
      env,
      "Asked to sign in again before downloading export archive"
    );
    if (job.status !== "ready") {
      return yield* Effect.fail(
        new OrgExportError(
          job.status === "failed"
            ? (job.error ?? "Export failed")
            : `Export is not ready yet (${job.status})`,
          409,
          "export_not_ready"
        )
      );
    }

    const orgRoot = yield* resolveOrgExportRootEffect({ orgId: job.orgId, env });
    const artifactPath = exportArtifactPath({
      orgRoot,
      orgId: job.orgId,
      exportId: job.exportId,
      env,
    });

    const info = yield* Effect.tryPromise({
      try: () => stat(artifactPath),
      catch: () =>
        new OrgExportError(
          "Export archive is no longer available — please start a new export",
          410,
          "export_expired"
        ),
    });

    return {
      job,
      orgId: job.orgId,
      exportId: job.exportId,
      artifactPath,
      sizeBytes: job.sizeBytes ?? info.size,
      encryptedSizeBytes: info.size,
      filename: job.filename,
      contentType: "application/zip" as const,
      env,
    };
  });

/**
 * Build an allow-listed, T43-filtered encrypted export archive on disk and return
 * the decrypted zip bytes + report. Used by tests and direct-build callers.
 */
export const buildOrgDataExportZipEffect = (input: {
  readonly session: ManagedSession;
  readonly scope?: OrgExportScope;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
  readonly expiryMs?: number;
  readonly deps?: OrgExportDeps;
}): Effect.Effect<OrgExportResult, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const job = yield* startOrgExportJobEffect({
      session: input.session,
      scope: input.scope ?? "org",
      env,
      nowMs: input.nowMs,
      expiryMs: input.expiryMs,
      runInBackground: false,
      deps: input.deps,
    });
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId: job.orgId, env });
    const artifactPath = exportArtifactPath({
      orgRoot,
      orgId: job.orgId,
      exportId: job.exportId,
      env,
    });
    const bytes = yield* Effect.tryPromise({
      try: () =>
        readDecryptedExportBytes({
          artifactPath,
          orgId: job.orgId,
          exportId: job.exportId,
          env,
        }),
      catch: (cause) =>
        cause instanceof OrgExportError
          ? cause
          : new OrgExportError(
              cause instanceof Error ? cause.message : "failed to decrypt generated export archive",
              500,
              "export_decrypt_failed"
            ),
    });
    const report = job.report!;
    return {
      exportId: job.exportId,
      scope: job.scope,
      filename: job.filename,
      bytes,
      contentType: "application/zip" as const,
      expiresAt: job.expiresAt,
      artifactPath,
      fileCount: report.includedCounts.totalEntries,
      redactedFieldCount: report.redactedFieldCount,
      skippedFiles: report.skippedUnreadable.length,
      skipped: report.skippedUnreadable,
      report,
    };
  });
