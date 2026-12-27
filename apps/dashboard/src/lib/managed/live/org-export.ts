/**
 * T35-1 — Managed console org & member data export.
 *
 * - Strict, typed ALLOW-LIST (no blocklist walk): anything not on the allow-list
 *   on disk or in `clawql_state` is omitted and recorded by category/redacted
 *   pattern in `export-report.json`.
 * - Reads from BOTH Postgres (`clawql_state` + `clawql_document_jobs`) and disk.
 * - Enforces T43 visibility on notes, threads, upload records, originals
 *   (`Documents/<sha256>.<ext>`), scan page pictures
 *   (`Documents/pages/<sha256>/page-<N>.png`), and document jobs.
 * - Supports admin org export (`scope: "org"`) and member self-export
 *   (`scope: "self"`). Non-admins never receive org-wide billing/admin settings
 *   or another member's private items.
 * - Streams entries to disk using `fflate` (`Zip`, `ZipDeflate`, `ZipPassThrough`)
 *   with no 100 MiB / 5,000-file `zipSync` cap.
 * - Background job state lives under `Dashboard/org-exports/<exportId>.json`
 *   (allowlisted in `clawql_state`) with 24-hour download link expiry and fresh
 *   sign-in verification on both start and download.
 */
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import {
  CONNECTION_SECRETS_ENC_PREFIX,
  decryptAgentSessionThread,
  deleteJsonObjectFile,
  isSafeAgentSessionId,
  listPostgresJsonObjectsByPrefix,
  listPostgresJsonStatePathsForOrg,
  OrgIdPathError,
  readJsonObjectFile,
  resolveContainedOrgHomeEffect,
  sanitizeOrgIdEffect,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { canReadNoteMarkdown } from "clawql-memory/visibility/can-read-note";
import {
  isSharedCatalogPath,
  redactCatalogMarkdownForRequester,
} from "clawql-memory/visibility/catalog-redact";
import { PRIVATE_THREAD_FILE } from "clawql-memory/visibility/private-thread";
import { getOrg, type OrgRecord } from "clawql-payments";
import { Effect } from "effect";
import { strToU8, Zip, ZipDeflate, ZipPassThrough } from "fflate";

import { sessionIsAdmin } from "@/lib/api-auth";
import { accessTokenAuthTimeSec, recentAuthSatisfied } from "@/lib/managed/approve-webauthn";
import { listManagedAuditEffect } from "@/lib/managed/live/audit";
import {
  readDocumentJobsEffect,
  sanitizeDocumentJobForApi,
  type DocumentConversionJob,
  type PublicDocumentConversionJob,
} from "@/lib/managed/live/document-jobs";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import type { ManagedSession } from "@/lib/managed/session";

/** Match org-delete / KEY-09 default (5 minutes). */
export const ORG_EXPORT_FRESH_SIGN_IN_SECONDS = 300;

/** Download links and stored export archives expire after 24 hours. */
export const ORG_EXPORT_EXPIRY_MS = 24 * 60 * 60 * 1000;

/** Keep expired job tombstones for 7 days so expired links return 410 Gone instead of 404. */
const ORG_EXPORT_TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const SAFE_EXPORT_ID_RE = /^exp_[a-z0-9_-]{8,96}$/i;
const SAFE_ORIGINAL_REL_RE = /^Documents\/([a-f0-9]{64})\.([a-z0-9]{1,12})$/i;
const SAFE_PAGE_IMAGE_REL_RE = /^Documents\/pages\/([a-f0-9]{64})\/page-(\d+)\.png$/i;
const AGENT_SESSION_THREAD_REL_RE = /^Dashboard\/agent-sessions\/([^/]+)\.json$/;
const MEMORY_NOTE_REL_RE = /^Memory\/(?!\.clawql\/)(?:.+\/)?[^/]+\.md$/i;
const ALREADY_COMPRESSED_EXT_RE =
  /\.(pdf|png|jpe?g|gif|webp|avif|zip|gz|bz2|xz|7z|docx|xlsx|pptx|mp4|mov|webm|mp3|ogg|woff2?)$/i;

export type OrgExportScope = "org" | "self";

export type OrgExportAllowlistCategory =
  | "threads"
  | "notes"
  | "originals"
  | "page_images"
  | "documents"
  | "document_jobs"
  | "settings"
  | "connections"
  | "billing_and_access"
  | "audit";

export type OrgExportAllowlistRule = {
  readonly category: OrgExportAllowlistCategory;
  readonly scope: "shared_and_self" | "org_admin_only";
  readonly pattern: RegExp;
  readonly description: string;
};

/**
 * Explicit allow-list of exportable relative paths inside an org home / `clawql_state`.
 * Anything not matching a rule here is NEVER exported.
 */
export const ORG_EXPORT_ALLOWLIST: readonly OrgExportAllowlistRule[] = [
  {
    category: "threads",
    scope: "shared_and_self",
    pattern: /^Dashboard\/agent-sessions\.json$/,
    description: "Agent Chat thread journal (decrypted, secret-redacted, T43-filtered)",
  },
  {
    category: "threads",
    scope: "shared_and_self",
    pattern: AGENT_SESSION_THREAD_REL_RE,
    description: "Agent Chat thread files (decrypted, secret-redacted, T43-filtered)",
  },
  {
    category: "notes",
    scope: "shared_and_self",
    pattern: MEMORY_NOTE_REL_RE,
    description: "Markdown notes and redacted Memory catalogs (T43-filtered)",
  },
  {
    category: "originals",
    scope: "shared_and_self",
    pattern: SAFE_ORIGINAL_REL_RE,
    description: "Uploaded original files referenced by a readable non-erased note",
  },
  {
    category: "page_images",
    scope: "shared_and_self",
    pattern: SAFE_PAGE_IMAGE_REL_RE,
    description: "Scan page pictures referenced by a readable non-erased note",
  },
  {
    category: "documents",
    scope: "shared_and_self",
    pattern: /^Auth\/memory-uploads\.json$/,
    description: "Uploaded document metadata (non-erased, T43-filtered)",
  },
  {
    category: "document_jobs",
    scope: "shared_and_self",
    pattern: /^Auth\/document-jobs\/[^/]+\.json$/,
    description: "Sanitized document conversion job records (T43-filtered, no batchProgress)",
  },
  {
    category: "settings",
    scope: "org_admin_only",
    pattern: /^Dashboard\/(settings|data-policy|usage-limits|agent-chat-usage)\.json$/,
    description: "Org settings, document data policy, usage limits, and usage counters",
  },
  {
    category: "connections",
    scope: "org_admin_only",
    pattern: /^Connections\/accounts\.json$/,
    description: "Non-secret connection metadata (provider, label, scopes, status only)",
  },
  {
    category: "billing_and_access",
    scope: "org_admin_only",
    pattern: /^(Payments\/org-credits\.json|Auth\/api-keys\.json|Dashboard\/runners\.json)$/,
    description: "Credits metadata (purchase tokens stripped), API key metadata, runner labels",
  },
];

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
  readonly allowlistCategories: readonly OrgExportAllowlistCategory[];
  readonly includedFiles: readonly string[];
  readonly includedCounts: OrgExportIncludedCounts;
  readonly redactedFieldCount: number;
  readonly omittedPaths: readonly string[];
  readonly omittedCategories: Readonly<Record<string, number>>;
  readonly omittedOtherMembersPrivateItems: OrgExportOmittedPrivateCounts;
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
  readonly finishedAt?: string;
  readonly expiresAt: string;
  readonly filename: string;
  readonly sizeBytes?: number;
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
  readonly fileCount: number;
  readonly redactedFieldCount: number;
  readonly skippedFiles: number;
  readonly skipped: readonly OrgExportSkippedFile[];
  readonly report: OrgExportReport;
};

export type OrgExportDownloadHandle = {
  readonly job: OrgExportJob;
  readonly artifactPath: string;
  readonly sizeBytes: number;
  readonly filename: string;
  readonly contentType: "application/zip";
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

/** Match a relative org path against the explicit allow-list. Returns `null` when not allowlisted. */
export function matchOrgExportAllowlist(
  relativePath: string,
  scope: OrgExportScope = "org"
): OrgExportAllowlistRule | null {
  const norm = normalizeRelPath(relativePath);
  for (const rule of ORG_EXPORT_ALLOWLIST) {
    if (!rule.pattern.test(norm)) continue;
    if (scope === "self" && rule.scope === "org_admin_only") return null;
    return rule;
  }
  return null;
}

/** True ONLY when `relativePath` matches an explicit allow-list rule for `scope`. */
export function isExportPathAllowed(
  relativePath: string,
  scope: OrgExportScope = "org"
): boolean {
  return matchOrgExportAllowlist(relativePath, scope) !== null;
}

/** Backwards-compatible inverse predicate: true whenever a path is NOT on the allow-list. */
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

  // Exact high-sensitivity files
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

  // Prefix-matched non-exportable directories
  for (const dirRule of OMITTED_DIR_PATTERNS) {
    if (norm === dirRule.prefix || norm.startsWith(`${dirRule.prefix}/`)) {
      return { category: dirRule.category, redactedPattern: dirRule.redactedPattern };
    }
  }

  // Terminal / preview / partial flat files (e.g. Dashboard/agent-chat-terminals.json, etc.)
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

  // Database files anywhere under org root
  if (
    /(^|\/)(memory\.db|ontology\.db|catalog\.sqlite|schedule\.db)(-wal|-shm|-journal)?$/i.test(
      norm
    ) ||
    /\.(duckdb|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(norm)
  ) {
    const base = norm.split("/").pop() ?? norm;
    return { category: "databases", redactedPattern: base };
  }

  // Secret extensions / dotfiles anywhere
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

  // If allowlisted for org admins, but omitted because requester asked for self scope
  if (scope === "self" && matchOrgExportAllowlist(norm, "org") !== null) {
    return { category: "admin_only_in_self_scope", redactedPattern: norm };
  }

  // Generic unallowlisted path — redact leaf segment for subdirectories so filenames never leak.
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
        ...(typeof row.createdByUserId === "string" ? { createdByUserId: row.createdByUserId } : {}),
      };
      // Count any stripped secret-bearing keys on the raw row for audit visibility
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

async function loadPrivateThreadSessionIds(
  orgRoot: string,
  env: NodeJS.ProcessEnv
): Promise<Set<string>> {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = await readJsonObjectFile(join(orgRoot, "Dashboard", PRIVATE_THREAD_FILE), env);
  } catch {
    return new Set();
  }
  if (!parsed || typeof parsed !== "object") return new Set();
  const sessions = parsed.sessions;
  if (!sessions || typeof sessions !== "object") return new Set();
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

/** Extract any 64-char SHA-256 referenced by note frontmatter (`sha256:` or `original_path: Documents/<sha>.<ext>`). */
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
  const orig = typeof row.originalPath === "string" ? normalizeRelPath(row.originalPath.trim()) : "";
  const m = SAFE_ORIGINAL_REL_RE.exec(orig);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** Streaming ZIP writer piping chunks directly to a disk WriteStream (no zipSync RAM cap). */
class StreamingZipArchive {
  private readonly zip: Zip;
  private readonly out: WriteStream;
  private readonly donePromise: Promise<void>;
  private streamError: Error | null = null;
  private closed = false;
  private pendingDrain: Promise<void> = Promise.resolve();

  constructor(tempZipPath: string) {
    this.out = createWriteStream(tempZipPath, { mode: 0o600 });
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

    this.zip = new Zip((err, data, final) => {
      if (err) {
        fail(err);
        return;
      }
      if (this.streamError) return;
      if (data && data.byteLength > 0) {
        const ok = this.out.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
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
      }
      if (final) {
        zipEnded = true;
        this.out.end();
        maybeResolve();
      }
    });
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
    const entry = compress
      ? new ZipDeflate(entryName, { level: 6 })
      : new ZipPassThrough(entryName);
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
    const entry = compress
      ? new ZipDeflate(entryName, { level: 6 })
      : new ZipPassThrough(entryName);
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

function exportArtifactPath(input: {
  readonly orgRoot: string;
  readonly orgId: string;
  readonly exportId: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const id = assertValidExportId(input.exportId);
  const dir = resolveOrgExportArtifactsDir(input);
  const abs = resolve(dir, `${id}.zip`);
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
      yield* appendManagedAuditRuntimeEffect({
        orgId: session.orgId,
        actor: session.displayName || session.email,
        action: "org.export",
        outcome: auditOutcome,
        tone: "warn",
      });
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

function validateExportIdEffect(exportId: string): Effect.Effect<string, OrgExportError> {
  const cleaned = exportId.trim();
  if (!SAFE_EXPORT_ID_RE.test(cleaned)) {
    return Effect.fail(new OrgExportError("invalid export id", 400, "invalid_export_id"));
  }
  return Effect.succeed(cleaned);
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
  try {
    const raw = await readJsonObjectFile(path, env);
    return isValidOrgExportJob(raw) ? raw : null;
  } catch {
    return null;
  }
}

async function writeJobRecord(
  orgRoot: string,
  job: OrgExportJob,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const path = exportJobStatePath(orgRoot, job.exportId);
  await writeJsonObjectFileAtomic(path, job, { env });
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
  const names = await readdir(dir).catch(() => [] as string[]);
  const jobs: OrgExportJob[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await readJsonObjectFile(join(dir, name), env);
      if (isValidOrgExportJob(raw)) jobs.push(raw);
    } catch {
      // ignore corrupt job file
    }
  }
  jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return jobs;
}

/** Delete expired export `.zip` artifacts and prune tombstones older than retention window. */
export const pruneExpiredOrgExportsEffect = (input: {
  readonly orgId: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly artifactsDeleted: number; readonly jobsRemoved: number }, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    const orgId = yield* sanitizeOrgIdEffect(input.orgId).pipe(Effect.mapError(mapOrgIdPathError));
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });
    return yield* Effect.tryPromise({
      try: async () => {
        let artifactsDeleted = 0;
        let jobsRemoved = 0;
        const jobs = await listAllOrgExportJobs(orgRoot, orgId, env);
        const activeZipNames = new Set<string>();
        const nowIso = new Date(nowMs).toISOString();

        for (const job of jobs) {
          const expMs = Date.parse(job.expiresAt);
          const expired = Number.isFinite(expMs) && nowMs >= expMs;
          if (!expired && job.status !== "expired") {
            activeZipNames.add(`${job.exportId}.zip`);
            continue;
          }
          const zipAbs = exportArtifactPath({ orgRoot, orgId, exportId: job.exportId, env });
          const removedZip = await rm(zipAbs, { force: true })
            .then(() => true)
            .catch(() => false);
          if (removedZip) artifactsDeleted += 1;

          if (
            Number.isFinite(expMs) &&
            nowMs >= expMs + ORG_EXPORT_TOMBSTONE_RETENTION_MS
          ) {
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

        // Remove any orphaned `.zip` files older than expiry without a live job record
        const artifactsDir = resolveOrgExportArtifactsDir({ orgRoot, orgId, env });
        const entries = await readdir(artifactsDir).catch(() => [] as string[]);
        const expiryMs = resolveExportExpiryMs(env);
        for (const name of entries) {
          if (!name.endsWith(".zip") || activeZipNames.has(name)) continue;
          const abs = join(artifactsDir, name);
          const info = await stat(abs).catch(() => null);
          if (info && nowMs - info.mtimeMs >= expiryMs) {
            await rm(abs, { force: true }).catch(() => undefined);
            artifactsDeleted += 1;
          }
        }

        return { artifactsDeleted, jobsRemoved };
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
 * Stream an allow-listed, T43-filtered export archive directly to `artifactAbs` on disk.
 * Never buffers the archive in RAM (`zipSync` is never used) and imposes no 100 MiB / 5,000-file cap.
 */
async function streamOrgExportToDisk(input: {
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
}): Promise<{
  readonly report: OrgExportReport;
  readonly sizeBytes: number;
  readonly skipped: readonly OrgExportSkippedFile[];
}> {
  const { orgRoot, orgId, orgName, exportId, scope, session, artifactAbs, exportedAt, expiresAt, env } =
    input;
  const requesterUserId = session.userId.trim();
  const isPostgres = Boolean(stateDatabaseUrl(env));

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
    audit: 0,
    totalEntries: 0,
    uncompressedBytes: 0,
  };

  const recordOmitted = (relPath: string, override?: { category: OrgExportOmittedCategory; redactedPattern: string }): void => {
    const classified = override ?? classifyOmittedExportPath(relPath, scope);
    omittedPathSet.add(classified.redactedPattern);
    omittedCategories[classified.category] = (omittedCategories[classified.category] ?? 0) + 1;
  };

  const artifactsDir = resolve(artifactAbs, "..");
  await mkdir(artifactsDir, { recursive: true });
  const tempZipPath = `${artifactAbs}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const archive = new StreamingZipArchive(tempZipPath);

  const trackAdded = (entryName: string, byteLength: number): void => {
    includedFiles.push(entryName);
    includedCounts.totalEntries += 1;
    includedCounts.uncompressedBytes += byteLength;
  };

  try {
    // 1. Discover files on disk under orgRoot, strictly separating allow-listed candidates from omitted paths.
    const noteDiskRels: string[] = [];
    const originalDiskFiles: Array<{ readonly rel: string; readonly abs: string; readonly sha256: string; readonly ext: string }> = [];
    const pageImageDiskFiles: Array<{ readonly rel: string; readonly abs: string; readonly sha256: string; readonly page: string }> = [];
    const diskThreadRels: string[] = [];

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

        const rule = matchOrgExportAllowlist(rel, scope);
        if (!rule) {
          recordOmitted(rel);
          continue;
        }

        if (rule.category === "notes") {
          noteDiskRels.push(rel);
        } else if (rule.category === "originals") {
          const m = SAFE_ORIGINAL_REL_RE.exec(rel);
          if (m?.[1] && m[2]) {
            originalDiskFiles.push({ rel, abs, sha256: m[1].toLowerCase(), ext: m[2].toLowerCase() });
          }
        } else if (rule.category === "page_images") {
          const m = SAFE_PAGE_IMAGE_REL_RE.exec(rel);
          if (m?.[1] && m[2]) {
            pageImageDiskFiles.push({ rel, abs, sha256: m[1].toLowerCase(), page: m[2] });
          }
        } else if (rule.category === "threads" && AGENT_SESSION_THREAD_REL_RE.test(rel)) {
          diskThreadRels.push(rel);
        }
        // All other allowlisted JSON stores (settings, accounts, api-keys, runners, org-credits,
        // memory-uploads, document-jobs, agent-sessions.json) are read explicitly below via the
        // unified Postgres + disk readers so Postgres-mode rows are never missed.
      }
    };

    const rootStat = await stat(orgRoot).catch((cause: unknown) => {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw cause;
    });
    if (rootStat?.isDirectory()) {
      await walkDisk(orgRoot);
    }

    // 2. Discover Postgres `clawql_state` rows for this org and report any non-allowlisted ones!
    let pgOrgRelPaths: string[] = [];
    if (isPostgres) {
      const rawPgPaths = await listPostgresJsonStatePathsForOrg(orgId, env).catch(() => [] as string[]);
      const orgPrefix = `orgs/${orgId}/`;
      for (const fullPath of rawPgPaths) {
        const rel = fullPath.startsWith(orgPrefix) ? fullPath.slice(orgPrefix.length) : fullPath;
        pgOrgRelPaths.push(rel);
        if (!matchOrgExportAllowlist(rel, scope)) {
          recordOmitted(rel);
        }
      }
    }

    // Pre-read upload metadata so erased notes never unlock original file SHA-256s
    const uploadsPath = join(orgRoot, "Auth", "memory-uploads.json");
    let uploadsRaw: Record<string, unknown> | null = null;
    try {
      uploadsRaw = await readJsonObjectFile(uploadsPath, env);
    } catch {
      skippedUnreadable.push({ path: "Auth/memory-uploads.json", reason: "unparseable_json" });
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

    // 3. Export Notes (`Memory/**/*.md` + redacted `index.md` / `log.md`) and track T43 readability!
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
      try {
        const abs = join(orgRoot, norm);
        if (!isPathContainedInOrgHome(orgRoot, abs)) return false;
        const raw = await readFile(abs, "utf8");
        const ok = canReadNoteMarkdown(raw, requesterUserId);
        if (ok) readableNotePaths.add(norm);
        else privateUnreadableNotePaths.add(norm);
        return ok;
      } catch {
        return false;
      }
    };

    // 4. Export Document List (`Auth/memory-uploads.json` — Postgres OR disk, T43-filtered & non-erased)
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
            // Upload metadata row exists (e.g. Postgres-only record without a local note file);
            // keep metadata row, but do NOT add `sha` to `readableDocumentSha256s` without a
            // real readable non-erased note on disk.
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

    // 5. Export Document Jobs (`clawql_document_jobs` in Postgres OR `Auth/document-jobs/*.json` on disk)
    const jobsFromStore = isPostgres
      ? await Effect.runPromise(readDocumentJobsEffect({ orgId, env })).catch(() => [])
      : await (async () => {
          const jobsDir = join(orgRoot, "Auth", "document-jobs");
          const names = await readdir(jobsDir).catch(() => [] as string[]);
          const loaded: DocumentConversionJob[] = [];
          for (const name of names) {
            if (!name.endsWith(".json")) continue;
            try {
              const raw = await readJsonObjectFile(join(jobsDir, name), env);
              if (
                raw &&
                typeof raw.id === "string" &&
                typeof raw.status === "string" &&
                typeof raw.orgId === "string"
              ) {
                loaded.push(raw as unknown as DocumentConversionJob);
              }
            } catch {
              skippedUnreadable.push({
                path: `Auth/document-jobs/${name}`,
                reason: "unparseable_json",
              });
            }
          }
          if (loaded.length > 0) return loaded;
          return Effect.runPromise(readDocumentJobsEffect({ orgId, env })).catch(() => []);
        })();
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
        keptJobs.push(redactSecretFields(sanitizeDocumentJobForApi(job), stats) as PublicDocumentConversionJob);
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

    // 6. Export Originals (`Documents/<sha256>.<ext>`) — ONLY when requester can read >= 1 non-erased note with that SHA-256!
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

    // 7. Export Scan Page Pictures (`Documents/pages/<sha256>/page-<N>.png`) — ONLY when SHA-256 is readable!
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

    // 8. Export Threads (`Dashboard/agent-sessions.json` & `Dashboard/agent-sessions/<id>.json` — Postgres + Disk, decrypted & T43-filtered)
    const privateThreadSessionIds = await loadPrivateThreadSessionIds(orgRoot, env);
    const sessionExportFilter = {
      requesterUserId,
      privateThreadSessionIds,
      noteReadable,
    };

    const sessionsById = new Map<string, Record<string, unknown>>();
    const decryptIfNeeded = (row: Record<string, unknown>): Record<string, unknown> => {
      if (typeof row.encryptedSecrets === "string") {
        try {
          return decryptAgentSessionThread(row, orgId, env);
        } catch {
          // If encryption key is unavailable, strip ciphertext so we never emit encrypted secrets raw
          const { encryptedSecrets: _drop, ...rest } = row;
          void _drop;
          return rest;
        }
      }
      return row;
    };

    const journalPath = join(orgRoot, "Dashboard", "agent-sessions.json");
    const usePgJournal = shouldUsePostgresJsonState(journalPath, env);

    if (usePgJournal) {
      const threadIds: string[] = [];
      for (const rel of pgOrgRelPaths) {
        const m = AGENT_SESSION_THREAD_REL_RE.exec(rel);
        if (m?.[1] && isSafeAgentSessionId(m[1])) threadIds.push(m[1]);
      }
      for (const threadId of threadIds) {
        try {
          const raw = await readJsonObjectFile(
            join(orgRoot, "Dashboard", "agent-sessions", `${threadId}.json`),
            env
          );
          if (!raw) continue;
          if (raw.deleted === true && typeof raw.encryptedSecrets !== "string") continue;
          const decrypted = decryptIfNeeded(raw);
          const id = typeof decrypted.id === "string" && decrypted.id.trim() ? decrypted.id.trim() : threadId;
          sessionsById.set(id, decrypted);
        } catch {
          skippedUnreadable.push({
            path: `Dashboard/agent-sessions/${threadId}.json`,
            reason: "unparseable_json",
          });
        }
      }
    } else {
      // Disk mode: read journal file and any standalone thread JSON files
      try {
        const journalRaw = await readJsonObjectFile(journalPath, env);
        if (journalRaw && Array.isArray(journalRaw.sessions)) {
          for (const item of journalRaw.sessions) {
            if (!item || typeof item !== "object") continue;
            const decrypted = decryptIfNeeded(item as Record<string, unknown>);
            if (decrypted.deleted === true || decrypted.deletedAt) continue;
            const id = typeof decrypted.id === "string" ? decrypted.id.trim() : "";
            if (id) sessionsById.set(id, decrypted);
          }
        }
      } catch {
        skippedUnreadable.push({
          path: "Dashboard/agent-sessions.json",
          reason: "unparseable_json",
        });
      }
      for (const rel of diskThreadRels) {
        try {
          const raw = await readJsonObjectFile(join(orgRoot, rel), env);
          if (!raw) continue;
          if (raw.deleted === true && typeof raw.encryptedSecrets !== "string") continue;
          const decrypted = decryptIfNeeded(raw);
          if (decrypted.deleted === true || decrypted.deletedAt) continue;
          const id = typeof decrypted.id === "string" ? decrypted.id.trim() : "";
          if (id && !sessionsById.has(id)) {
            sessionsById.set(id, decrypted);
          }
        } catch {
          skippedUnreadable.push({ path: rel, reason: "unparseable_json" });
        }
      }
    }

    const keptSessions: Record<string, unknown>[] = [];
    for (const [id, sessionRow] of sessionsById.entries()) {
      const allowed = await shouldExportAgentChatSession(
        sessionRow as AgentSessionExportRow,
        sessionExportFilter
      );
      if (!allowed) {
        privateCounts.threads += 1;
        continue;
      }
      const redacted = redactSecretFields(sessionRow, stats) as Record<string, unknown>;
      keptSessions.push(redacted);
      if (isSafeAgentSessionId(id)) {
        const threadZip = `threads/${id}.json`;
        const written = await archive.addJson(threadZip, redacted);
        trackAdded(threadZip, written);
      }
    }
    if (sessionsById.size > 0 || keptSessions.length > 0) {
      const written = await archive.addJson("threads/agent-sessions.json", {
        version: 2,
        sessions: keptSessions,
      });
      trackAdded("threads/agent-sessions.json", written);
      includedCounts.threads = keptSessions.length;
    }

    // 9. Admin-only org-wide stores (NEVER included in `scope === "self"`)
    let exportedKeyMetadataCount = 0;
    let exportedAuditCount = 0;

    if (scope === "org") {
      // Settings, data policy, usage limits, usage (Postgres OR disk)
      const settingsTargets: ReadonlyArray<{ readonly rel: string; readonly zipPath: string }> = [
        { rel: "Dashboard/settings.json", zipPath: "settings/settings.json" },
        { rel: "Dashboard/data-policy.json", zipPath: "settings/data-policy.json" },
        { rel: "Dashboard/usage-limits.json", zipPath: "settings/usage-limits.json" },
        { rel: "Dashboard/agent-chat-usage.json", zipPath: "settings/agent-chat-usage.json" },
      ];
      for (const target of settingsTargets) {
        try {
          const parsed = await readJsonObjectFile(join(orgRoot, target.rel), env);
          if (!parsed) continue;
          const redacted = redactSecretFields(parsed, stats);
          const written = await archive.addJson(target.zipPath, redacted);
          trackAdded(target.zipPath, written);
          includedCounts.settings += 1;
        } catch {
          skippedUnreadable.push({ path: target.rel, reason: "unparseable_json" });
        }
      }

      // Connections metadata (`Connections/accounts.json` — provider/label/scopes/status ONLY, ZERO tokens!)
      try {
        const accountsRaw = await readJsonObjectFile(join(orgRoot, "Connections", "accounts.json"), env);
        if (accountsRaw) {
          const sanitized = sanitizeConnectionAccountsForExport(accountsRaw, stats);
          const written = await archive.addJson("connections/accounts.json", sanitized);
          trackAdded("connections/accounts.json", written);
          includedCounts.connections += 1;
        }
      } catch {
        skippedUnreadable.push({ path: "Connections/accounts.json", reason: "unparseable_json" });
      }

      // Credits (`Payments/org-credits.json` — purchase tokens stripped)
      try {
        const creditsRaw = await readJsonObjectFile(join(orgRoot, "Payments", "org-credits.json"), env);
        if (creditsRaw) {
          const sanitized = sanitizeOrgCreditsForExport(creditsRaw, stats);
          const written = await archive.addJson("organization/org-credits.json", sanitized);
          trackAdded("organization/org-credits.json", written);
          includedCounts.billingAndAccess += 1;
        }
      } catch {
        skippedUnreadable.push({ path: "Payments/org-credits.json", reason: "unparseable_json" });
      }

      // Org members & plan (from `clawql-payments` org store, non-secret metadata only)
      const orgRecord = await getOrg(orgId, env).catch(() => undefined);
      if (orgRecord) {
        const written = await archive.addJson(
          "organization/members-and-plan.json",
          projectOrgMembersAndPlan(orgRecord)
        );
        trackAdded("organization/members-and-plan.json", written);
        includedCounts.billingAndAccess += 1;
      }

      // API key metadata (`Auth/api-keys.json` — stripped of secret/secretHash/salt)
      let keyMetadata: Record<string, unknown>[] = [];
      try {
        const keysRaw = await readJsonObjectFile(join(orgRoot, "Auth", "api-keys.json"), env);
        if (keysRaw && Array.isArray(keysRaw.keys)) {
          keyMetadata = keysRaw.keys
            .filter((k): k is Record<string, unknown> => Boolean(k && typeof k === "object"))
            .map((k) => {
              if ("secret" in k) stats.redacted += 1;
              if ("secretHash" in k) stats.redacted += 1;
              if ("salt" in k) stats.redacted += 1;
              return exportKeyMetadataFields(k);
            });
        }
      } catch {
        skippedUnreadable.push({ path: "Auth/api-keys.json", reason: "unparseable_json" });
      }
      exportedKeyMetadataCount = keyMetadata.length;
      const keysWritten = await archive.addJson("metadata/api-keys.json", {
        version: 1,
        keys: keyMetadata,
      });
      trackAdded("metadata/api-keys.json", keysWritten);
      includedCounts.billingAndAccess += 1;

      // Runner labels (`Dashboard/runners.json` — stripped of secretHash/salt/tokenHash/code/pairingCodes)
      try {
        const runnersRaw = await readJsonObjectFile(join(orgRoot, "Dashboard", "runners.json"), env);
        if (runnersRaw) {
          const sanitized = sanitizeRunnersForExport(runnersRaw, stats);
          const written = await archive.addJson("organization/runners.json", sanitized);
          trackAdded("organization/runners.json", written);
          includedCounts.billingAndAccess += 1;
        }
      } catch {
        skippedUnreadable.push({ path: "Dashboard/runners.json", reason: "unparseable_json" });
      }

      // Audit view (`metadata/audit-view.json`)
      const audit = await Effect.runPromise(listManagedAuditEffect({ orgId, env }));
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

    const allowlistCategories: OrgExportAllowlistCategory[] =
      scope === "org"
        ? [
            "threads",
            "notes",
            "originals",
            "page_images",
            "documents",
            "document_jobs",
            "settings",
            "connections",
            "billing_and_access",
            "audit",
          ]
        : ["threads", "notes", "originals", "page_images", "documents", "document_jobs"];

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
      allowlistCategories,
      includedFiles: [...includedFiles, "export-report.json", "metadata/export-manifest.json"].sort(),
      includedCounts: {
        ...includedCounts,
        totalEntries: includedCounts.totalEntries + 2,
      },
      redactedFieldCount: stats.redacted,
      omittedPaths: [...omittedPathSet].sort(),
      omittedCategories,
      omittedOtherMembersPrivateItems,
      skippedUnreadable,
      notes: [
        "Export uses an explicit allow-list; any file or state row not on the allow-list is omitted and listed under omittedPaths/omittedCategories.",
        "Secrets, keys, tokens, databases, staging files, partial replies, RPC transport, terminal output, preview state, and workspaces are never exported.",
        "Private notes, threads, documents, originals, scan page pictures, and conversion jobs belonging to other members are omitted; exact counts appear in omittedOtherMembersPrivateItems.",
        scope === "self"
          ? "Self-export includes your own private items and shared org items you can read, and excludes org-wide billing/admin settings."
          : "Organization export includes org-wide non-secret metadata, shared items, and the exporting admin's own private items; each member can run a self-export for their own private items.",
        "Download links expire after 24 hours and require a recent sign-in.",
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
    await rename(tempZipPath, artifactAbs);
    const zipStat = await stat(artifactAbs);

    return {
      report: finalReport,
      sizeBytes: zipStat.size,
      skipped: skippedUnreadable,
    };
  } catch (cause) {
    archive.abort();
    await rm(tempZipPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}

const activeBackgroundExports = new Map<string, Promise<OrgExportJob>>();

/** Await an in-flight background export job (primarily for deterministic tests). */
export async function waitForOrgExportJobForTests(exportId: string): Promise<OrgExportJob | null> {
  const pending = activeBackgroundExports.get(exportId);
  if (!pending) return null;
  return pending;
}

/** Run a queued export job to completion, streaming the zip to disk and updating job state. */
export const runOrgExportJobEffect = (input: {
  readonly job: OrgExportJob;
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<OrgExportJob, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = yield* sanitizeOrgIdEffect(input.job.orgId).pipe(Effect.mapError(mapOrgIdPathError));
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });
    const artifactAbs = exportArtifactPath({
      orgRoot,
      orgId,
      exportId: input.job.exportId,
      env,
    });

    const startedAt = new Date().toISOString();
    const runningJob: OrgExportJob = {
      ...input.job,
      status: "running",
      startedAt,
      updatedAt: startedAt,
    };
    yield* Effect.tryPromise({
      try: () => writeJobRecord(orgRoot, runningJob, env),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "failed to persist running export job",
          500,
          "export_state_write_failed"
        ),
    });

    const streamed = yield* Effect.tryPromise({
      try: () =>
        streamOrgExportToDisk({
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
        }),
      catch: (cause) =>
        cause instanceof OrgExportError
          ? cause
          : new OrgExportError(
              cause instanceof Error ? cause.message : "export build failed",
              500,
              "export_zip_failed"
            ),
    }).pipe(Effect.result);

    if (streamed._tag === "Failure") {
      const err = streamed.failure;
      const failedAt = new Date().toISOString();
      const failedJob: OrgExportJob = {
        ...runningJob,
        status: "failed",
        updatedAt: failedAt,
        finishedAt: failedAt,
        error: err.message,
        errorCode: err.code,
      };
      yield* Effect.tryPromise({
        try: () => writeJobRecord(orgRoot, failedJob, env),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      return yield* Effect.fail(err);
    }

    const finishedAt = new Date().toISOString();
    const readyJob: OrgExportJob = {
      ...runningJob,
      status: "ready",
      updatedAt: finishedAt,
      finishedAt,
      sizeBytes: streamed.success.sizeBytes,
      report: streamed.success.report,
    };
    yield* Effect.tryPromise({
      try: () => writeJobRecord(orgRoot, readyJob, env),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "failed to persist ready export job",
          500,
          "export_state_write_failed"
        ),
    });

    yield* appendManagedAuditRuntimeEffect({
      orgId,
      actor: input.session.displayName || input.session.email,
      action: "org.export",
      outcome: `Exported ${input.job.scope} data zip (${readyJob.report?.includedCounts.totalEntries ?? 0} entries, ${readyJob.report?.omittedOtherMembersPrivateItems.total ?? 0} other members' private items omitted)`,
      tone: "ok",
    });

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

    // Best-effort cleanup of expired exports for this org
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

    yield* Effect.tryPromise({
      try: () => writeJobRecord(orgRoot, queuedJob, env),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "failed to create export job",
          500,
          "export_state_write_failed"
        ),
    });

    if (input.runInBackground === false) {
      return yield* runOrgExportJobEffect({ job: queuedJob, session: input.session, env });
    }

    const bgPromise = (async (): Promise<OrgExportJob> => {
      try {
        return await Effect.runPromise(
          runOrgExportJobEffect({ job: queuedJob, session: input.session, env })
        );
      } catch {
        const failed = await readJobRecord(orgRoot, exportId, env);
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

/** Fetch status + report for an export job, enforcing org isolation, requester ownership, and 24-hour expiry. */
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
      return yield* Effect.fail(new OrgExportError("Export not found", 404, "export_not_found"));
    }
    if (job.requestedByUserId !== input.session.userId) {
      return yield* Effect.fail(
        new OrgExportError(
          "You cannot access another member's export",
          403,
          "export_forbidden"
        )
      );
    }

    const expMs = Date.parse(job.expiresAt);
    if (job.status === "expired" || (Number.isFinite(expMs) && nowMs >= expMs)) {
      const zipAbs = exportArtifactPath({ orgRoot, orgId, exportId, env });
      yield* Effect.tryPromise({
        try: async () => {
          await rm(zipAbs, { force: true }).catch(() => undefined);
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
 * Authorize and open a ready export archive for streaming download.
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
      artifactPath,
      sizeBytes: info.size,
      filename: job.filename,
      contentType: "application/zip" as const,
    };
  });

/**
 * Build an allow-listed, T43-filtered export archive using the streaming disk writer and return
 * the resulting bytes + report. Used by direct-download callers and unit/integration tests.
 */
export const buildOrgDataExportZipEffect = (input: {
  readonly session: ManagedSession;
  readonly scope?: OrgExportScope;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
  readonly expiryMs?: number;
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
    });
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId: job.orgId, env });
    const artifactPath = exportArtifactPath({
      orgRoot,
      orgId: job.orgId,
      exportId: job.exportId,
      env,
    });
    const bytes = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await readFile(artifactPath)),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "failed to read generated export archive",
          500,
          "export_read_failed"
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
      fileCount: report.includedCounts.totalEntries,
      redactedFieldCount: report.redactedFieldCount,
      skippedFiles: report.skippedUnreadable.length,
      skipped: report.skippedUnreadable,
      report,
    };
  });
