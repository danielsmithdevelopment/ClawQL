/**
 * Managed console org data export — billing-admin zip of the contained org home
 * (secrets stripped) plus key metadata and the audit log view.
 *
 * Limits (customer-visible): at most ORG_EXPORT_MAX_FILES files and
 * ORG_EXPORT_MAX_UNCOMPRESSED_BYTES of uncompressed payload before zip.
 * Requires a fresh sign-in (same 5-minute window as org delete).
 */
import {
  OrgIdPathError,
  PRODUCT_SUPPORT_EMAIL,
  readJsonObjectFile,
  resolveContainedOrgHomeEffect,
  sanitizeOrgIdEffect,
  shouldUsePostgresJsonState,
} from "clawql-core";
import { Effect } from "effect";
import { zipSync, strToU8 } from "fflate";
import { canReadNoteMarkdown } from "clawql-memory/visibility/can-read-note";
import { opaqueNoteId } from "clawql-memory/visibility/note-id";
import {
  isSharedCatalogPath,
  redactCatalogMarkdownForRequester,
} from "clawql-memory/visibility/catalog-redact";
import { PRIVATE_THREAD_FILE } from "clawql-memory/visibility/private-thread";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { accessTokenAuthTimeSec, recentAuthSatisfied } from "@/lib/managed/approve-webauthn";
import { listAgentChatSessionsEffect } from "@/lib/managed/live/agent-session-journal";
import { listManagedAuditEffect } from "@/lib/managed/live/audit";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import type { ManagedSession } from "@/lib/managed/session";

/** Match org-delete / KEY-09 default (5 minutes). */
export const ORG_EXPORT_FRESH_SIGN_IN_SECONDS = 300;

/** Hard cap on zip entry count (org-home + metadata). Customer-visible on overflow. */
export const ORG_EXPORT_MAX_FILES = 5_000;

/** Hard cap on uncompressed payload bytes before zip. Customer-visible on overflow. */
export const ORG_EXPORT_MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MiB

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

export type OrgExportSkippedFile = {
  readonly path: string;
  readonly reason: string;
};

export type OrgExportResult = {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType: "application/zip";
  readonly fileCount: number;
  readonly redactedFieldCount: number;
  readonly skippedFiles: number;
  readonly skipped: readonly OrgExportSkippedFile[];
};

/** JSON object keys whose values must never leave the server as plaintext. */
const SECRET_FIELD_RE =
  /^(secret|password|passwd|passphrase|token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|raw[_-]?secret|api[_-]?key|bearer|authorization|credential|credentials)$/i;

/** Prefix / last-four already shown in the console are allowed. Hashes/salt are omitted. */
const ALLOWED_SECRET_ADJACENT_RE = /^(keyPrefix|key_prefix|prefix|lastFour|last_four|id)$/i;

/** Credential-adjacent fields that must be dropped entirely from exports. */
const OMIT_FIELD_RE = /^(secretHash|secret_hash|salt)$/i;

/** Relative paths that must not appear in the zip at all. */
const SKIP_PATH_RE =
  /(^|[/\\])(\.env([./].*)?|.*\.(pem|p12|pfx|key)|id_rsa|id_ed25519|credentials\.secret|connection-secrets\.json|oauth-pending\.json)([/\\]|$)/i;

/** memory.db holds note text and is rebuilt from Markdown — never export it. */
const MEMORY_DB_PATH_RE = /(^|[/\\])memory\.db(-wal|-shm|-journal)?$/i;

const AGENT_SESSION_THREAD_REL_RE = /^Dashboard\/agent-sessions\/[^/]+\.json$/i;

const REDACTED = "[REDACTED]";

export const resolveClawqlHomeForExport = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");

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

const mapOrgIdPathError = (err: OrgIdPathError): OrgExportError =>
  new OrgExportError(
    err.detail ?? `invalid org id for export (${err.reason})`,
    err.reason === "org_required" ? 400 : 400,
    err.reason === "path_escape" ? "path_escape" : "org_invalid"
  );

/** True when `candidate` is the org root or a strict child (no escape). */
export const isPathContainedInOrgHome = (orgRootAbs: string, candidateAbs: string): boolean => {
  const root = resolve(orgRootAbs);
  const candidate = resolve(candidateAbs);
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
};

export const shouldSkipExportPath = (relativePath: string): boolean => {
  const norm = relativePath.replace(/\\/g, "/");
  if (MEMORY_DB_PATH_RE.test(norm)) return true;
  return SKIP_PATH_RE.test(norm);
};

type AgentSessionExportRow = {
  readonly id?: unknown;
  readonly createdByUserId?: unknown;
  readonly usedPrivateNote?: unknown;
  readonly messages?: unknown;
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
  if (session.usedPrivateNote === true && createdBy && createdBy !== requester) return false;
  const id = typeof session.id === "string" ? session.id.trim() : "";
  if (id && input.privateThreadSessionIds.has(id) && createdBy !== requester) return false;
  if (!Array.isArray(session.messages)) return true;
  for (const message of session.messages) {
    if (!message || typeof message !== "object") continue;
    const turnSources = (message as { turnSources?: unknown }).turnSources;
    if (!Array.isArray(turnSources)) continue;
    for (const source of turnSources) {
      if (!source || typeof source !== "object") continue;
      const notePath = String((source as { notePath?: unknown }).notePath ?? "").trim();
      if (notePath && !(await input.noteReadable(notePath))) return false;
    }
  }
  return true;
}

async function loadPrivateThreadSessionIds(orgRoot: string): Promise<Set<string>> {
  const parsed = await readJsonObjectFile(join(orgRoot, "Dashboard", PRIVATE_THREAD_FILE));
  if (!parsed || typeof parsed !== "object") return new Set();
  const sessions = (parsed as { sessions?: unknown }).sessions;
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

async function filterAgentSessionsForExport(
  sessions: unknown,
  input: {
    readonly requesterUserId: string;
    readonly privateThreadSessionIds: ReadonlySet<string>;
    readonly noteReadable: (notePath: string) => Promise<boolean>;
  }
): Promise<unknown[]> {
  if (!Array.isArray(sessions)) return [];
  const kept: unknown[] = [];
  for (const row of sessions) {
    if (!row || typeof row !== "object") continue;
    if (await shouldExportAgentChatSession(row as AgentSessionExportRow, input)) {
      kept.push(row);
    }
  }
  return kept;
}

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
      // Env-style secret keys (OPENAI_API_KEY, STRIPE_SECRET_KEY, …).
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
  if (typeof value === "string" && looksLikeRawApiKeySecret(value)) {
    stats.redacted += 1;
    return REDACTED;
  }
  return value;
};

/** Full `cqk_<id>_<secretPart>` shown once at issue — never re-export. */
export const looksLikeRawApiKeySecret = (value: string): boolean => {
  const t = value.trim();
  if (!t.startsWith("cqk_")) return false;
  const parts = t.split("_");
  // cqk + idHex + secretPart
  return parts.length >= 3 && (parts[2]?.length ?? 0) >= 8;
};

const freshSignInOrFail = (
  session: ManagedSession,
  env: NodeJS.ProcessEnv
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
        outcome: "Asked to sign in again before downloading org data",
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

type TreeBudget = {
  fileCount: number;
  uncompressedBytes: number;
};

const assertWithinExportBudget = (budget: TreeBudget, nextBytes: number): void => {
  if (budget.fileCount + 1 > ORG_EXPORT_MAX_FILES) {
    throw new OrgExportError(
      `Org export exceeds the ${ORG_EXPORT_MAX_FILES.toLocaleString("en-US")} file limit. Contact ${PRODUCT_SUPPORT_EMAIL} for a support-assisted export.`,
      413,
      "export_too_large"
    );
  }
  if (budget.uncompressedBytes + nextBytes > ORG_EXPORT_MAX_UNCOMPRESSED_BYTES) {
    const mib = Math.floor(ORG_EXPORT_MAX_UNCOMPRESSED_BYTES / (1024 * 1024));
    throw new OrgExportError(
      `Org export exceeds the ${mib} MiB uncompressed size limit. Contact ${PRODUCT_SUPPORT_EMAIL} for a support-assisted export.`,
      413,
      "export_too_large"
    );
  }
};

const putZipEntry = (
  files: Record<string, Uint8Array>,
  budget: TreeBudget,
  path: string,
  bytes: Uint8Array
): void => {
  assertWithinExportBudget(budget, bytes.byteLength);
  files[path] = bytes;
  budget.fileCount += 1;
  budget.uncompressedBytes += bytes.byteLength;
};

const readOrgTreeEffect = (input: {
  readonly orgRoot: string;
  readonly orgId: string;
  readonly requesterUserId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly files: Record<string, Uint8Array>;
    readonly redactedFieldCount: number;
    readonly skippedFiles: number;
    readonly skipped: readonly OrgExportSkippedFile[];
    readonly budget: TreeBudget;
  },
  OrgExportError
> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const files: Record<string, Uint8Array> = {};
      const stats = { redacted: 0 };
      const skipped: OrgExportSkippedFile[] = [];
      const budget: TreeBudget = { fileCount: 0, uncompressedBytes: 0 };
      const orgRoot = resolve(input.orgRoot);
      const journalPath = join(orgRoot, "Dashboard", "agent-sessions.json");
      const postgresJournal = shouldUsePostgresJsonState(journalPath, env);
      const privateThreadSessionIds = await loadPrivateThreadSessionIds(orgRoot);

      const noteSkip = (path: string, reason: string): void => {
        skipped.push({ path, reason });
      };

      const noteReadable = async (notePath: string): Promise<boolean> => {
        try {
          const raw = await readFile(join(orgRoot, notePath), "utf8");
          return canReadNoteMarkdown(raw, input.requesterUserId);
        } catch {
          return false;
        }
      };

      const sessionExportFilter = {
        requesterUserId: input.requesterUserId,
        privateThreadSessionIds,
        noteReadable,
      };

      const walk = async (dir: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (cause: unknown) {
          const code = (cause as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT") return;
          throw cause;
        }
        for (const entry of entries) {
          const abs = join(dir, entry.name);
          if (!isPathContainedInOrgHome(orgRoot, abs)) {
            noteSkip(relative(orgRoot, abs).split(sep).join("/") || entry.name, "path_escape");
            continue;
          }
          if (entry.isDirectory()) {
            await walk(abs);
            continue;
          }
          if (!entry.isFile()) continue;
          const rel = relative(orgRoot, abs).split(sep).join("/");
          if (!rel || rel.startsWith("..")) {
            noteSkip(rel || entry.name, "path_escape");
            continue;
          }
          if (shouldSkipExportPath(rel)) {
            const reason = MEMORY_DB_PATH_RE.test(rel.replace(/\\/g, "/"))
              ? "memory_db"
              : "credential_path";
            noteSkip(`org-home/${rel}`, reason);
            continue;
          }
          // Postgres mode: never copy a leftover Auth/api-keys.json from disk.
          if (rel === "Auth/api-keys.json" && shouldUsePostgresJsonState(abs, env)) {
            continue;
          }
          const zipPath = `org-home/${rel}`;
          if (
            postgresJournal &&
            (rel === "Dashboard/agent-sessions.json" || AGENT_SESSION_THREAD_REL_RE.test(rel))
          ) {
            noteSkip(zipPath, "postgres_journal");
            continue;
          }
          const buf = await readFile(abs);
          let fileBytes: Uint8Array = new Uint8Array(buf);
          if (
            (rel.startsWith("Memory/") || rel.startsWith("Memory\\")) &&
            /\.(md|cqk)$/i.test(rel)
          ) {
            let markdown = buf.toString("utf8");
            if (isSharedCatalogPath(rel)) {
              markdown = await redactCatalogMarkdownForRequester({
                vault: orgRoot,
                markdown,
                requesterUserId: input.requesterUserId,
              });
              fileBytes = strToU8(markdown);
            } else if (!canReadNoteMarkdown(markdown, input.requesterUserId)) {
              noteSkip(opaqueNoteId(markdown, rel), "private_note");
              continue;
            }
          }
          const lower = rel.toLowerCase();
          if (AGENT_SESSION_THREAD_REL_RE.test(rel)) {
            try {
              const parsed = JSON.parse(Buffer.from(fileBytes).toString("utf8")) as unknown;
              if (
                parsed &&
                typeof parsed === "object" &&
                !(await shouldExportAgentChatSession(
                  parsed as AgentSessionExportRow,
                  sessionExportFilter
                ))
              ) {
                noteSkip(zipPath, "private_thread");
                continue;
              }
            } catch {
              noteSkip(zipPath, "unparseable_json");
              continue;
            }
          }
          if (lower.endsWith(".json") || lower.endsWith(".jsonl")) {
            const text = Buffer.from(fileBytes).toString("utf8");
            if (lower.endsWith(".jsonl")) {
              let lineSkipped = 0;
              const lines = text.split("\n").map((line) => {
                if (!line.trim()) return line;
                try {
                  const parsed = JSON.parse(line) as unknown;
                  return JSON.stringify(redactSecretFields(parsed, stats));
                } catch {
                  lineSkipped += 1;
                  // Never emit raw unparsed secret-bearing buffers.
                  return JSON.stringify({ _skipped: "unparseable_jsonl_line" });
                }
              });
              if (lineSkipped > 0) {
                noteSkip(zipPath, `unparseable_jsonl_lines:${lineSkipped}`);
              }
              putZipEntry(files, budget, zipPath, strToU8(lines.join("\n")));
            } else {
              try {
                const parsed = JSON.parse(text) as unknown;
                let redacted = redactSecretFields(parsed, stats);
                if (
                  rel === "Auth/memory-uploads.json" &&
                  redacted &&
                  typeof redacted === "object"
                ) {
                  const store = redacted as { uploads?: unknown };
                  if (Array.isArray(store.uploads)) {
                    const kept: unknown[] = [];
                    for (const row of store.uploads) {
                      const notePath =
                        row && typeof row === "object"
                          ? String((row as { notePath?: unknown }).notePath ?? "")
                          : "";
                      if (notePath && (await noteReadable(notePath))) kept.push(row);
                    }
                    redacted = { ...store, uploads: kept };
                  }
                }
                if (
                  rel === "Dashboard/agent-sessions.json" &&
                  redacted &&
                  typeof redacted === "object"
                ) {
                  const journal = redacted as { sessions?: unknown };
                  const kept = await filterAgentSessionsForExport(
                    journal.sessions,
                    sessionExportFilter
                  );
                  redacted = { ...journal, sessions: kept };
                }
                putZipEntry(
                  files,
                  budget,
                  zipPath,
                  strToU8(`${JSON.stringify(redacted, null, 2)}\n`)
                );
              } catch {
                // Never copy unparseable JSON raw into the zip.
                noteSkip(zipPath, "unparseable_json");
              }
            }
          } else {
            putZipEntry(files, budget, zipPath, fileBytes);
          }
        }
      };

      const st = await stat(orgRoot).catch((cause: unknown) => {
        const code = (cause as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") return null;
        throw cause;
      });
      if (st?.isDirectory()) {
        await walk(orgRoot);
      }

      if (postgresJournal) {
        const sessions = await Effect.runPromise(
          listAgentChatSessionsEffect({ orgId: input.orgId, env })
        );
        const keptSessions: unknown[] = [];
        for (const session of sessions) {
          const threadRel = `Dashboard/agent-sessions/${session.id}.json`;
          const threadZip = `org-home/${threadRel}`;
          if (!(await shouldExportAgentChatSession(session, sessionExportFilter))) {
            noteSkip(threadZip, "private_thread");
            const leftover = files[threadZip];
            if (leftover) {
              budget.uncompressedBytes -= leftover.byteLength;
              budget.fileCount -= 1;
              delete files[threadZip];
            }
            continue;
          }
          keptSessions.push(session);
          const row = await readJsonObjectFile(join(orgRoot, threadRel));
          if (row) {
            if (files[threadZip]) {
              budget.uncompressedBytes -= files[threadZip]!.byteLength;
              budget.fileCount -= 1;
            }
            const redacted = redactSecretFields(row, stats);
            putZipEntry(
              files,
              budget,
              threadZip,
              strToU8(`${JSON.stringify(redacted, null, 2)}\n`)
            );
          }
        }
        const journalZip = "org-home/Dashboard/agent-sessions.json";
        if (files[journalZip]) {
          budget.uncompressedBytes -= files[journalZip]!.byteLength;
          budget.fileCount -= 1;
          delete files[journalZip];
        }
        putZipEntry(
          files,
          budget,
          journalZip,
          strToU8(
            `${JSON.stringify(
              {
                version: 2,
                sessions: keptSessions.map((row) => redactSecretFields(row, stats)),
              },
              null,
              2
            )}\n`
          )
        );
      }

      const apiKeysPath = join(orgRoot, "Auth", "api-keys.json");
      if (shouldUsePostgresJsonState(apiKeysPath, env)) {
        const body = await readJsonObjectFile(apiKeysPath);
        if (body) {
          const redacted = redactSecretFields(body, stats);
          putZipEntry(
            files,
            budget,
            "org-home/Auth/api-keys.json",
            strToU8(`${JSON.stringify(redacted, null, 2)}\n`)
          );
        }
      }

      return {
        files,
        redactedFieldCount: stats.redacted,
        skippedFiles: skipped.length,
        skipped,
        budget,
      };
    },
    catch: (cause) => {
      if (cause instanceof OrgExportError) return cause;
      return new OrgExportError(
        cause instanceof Error ? cause.message : "failed to read org home for export",
        500,
        "export_read_failed"
      );
    },
  });

/** Non-secret key fields only — never secretHash/salt/plaintext. */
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

const extractKeyMetadata = (
  files: Record<string, Uint8Array>
): readonly Record<string, unknown>[] => {
  const raw = files["org-home/Auth/api-keys.json"];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as {
      keys?: readonly Record<string, unknown>[];
    };
    const keys = Array.isArray(parsed.keys) ? parsed.keys : [];
    return keys.map((k) => exportKeyMetadataFields(k));
  } catch {
    return [];
  }
};

export const buildOrgDataExportZipEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<OrgExportResult, OrgExportError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    yield* freshSignInOrFail(input.session, env);

    const orgId = yield* sanitizeOrgIdEffect(input.session.orgId).pipe(
      Effect.mapError(mapOrgIdPathError)
    );
    const orgRoot = yield* resolveOrgExportRootEffect({ orgId, env });

    const tree = yield* readOrgTreeEffect({
      orgRoot,
      orgId,
      requesterUserId: input.session.userId,
      env,
    });
    const audit = yield* listManagedAuditEffect({ orgId, env });
    const keyMetadata = extractKeyMetadata(tree.files);

    const exportedAt = new Date().toISOString();
    const manifest = {
      version: 1,
      kind: "clawql_org_data_export",
      exportedAt,
      orgId,
      orgName: input.session.orgName,
      exportedBy: {
        userId: input.session.userId,
        email: input.session.email,
        role: input.session.role,
      },
      notes: [
        "Org home files are included under org-home/ with secret fields redacted.",
        "API key plaintext secrets, secretHash, and salt are never included; id/prefix/scopes/timestamps only.",
        "Unparseable JSON files are skipped (listed under skipped) — raw buffers are never emitted.",
        `Size limits: at most ${ORG_EXPORT_MAX_FILES} files and ${Math.floor(ORG_EXPORT_MAX_UNCOMPRESSED_BYTES / (1024 * 1024))} MiB uncompressed before zip.`,
        "audit-view.json is the managed console audit feed for this org (not the full WORM store).",
        "Private notes and documents are included only when the person who exports owns them. This is a product rule, not encryption.",
        "memory.db is omitted; it can be rebuilt from Markdown notes.",
      ],
      limits: {
        maxFiles: ORG_EXPORT_MAX_FILES,
        maxUncompressedBytes: ORG_EXPORT_MAX_UNCOMPRESSED_BYTES,
      },
      skipped: tree.skipped,
      counts: {
        orgHomeFiles: Object.keys(tree.files).length,
        redactedFieldCount: tree.redactedFieldCount,
        skippedFiles: tree.skippedFiles,
        keyMetadataCount: keyMetadata.length,
        auditEntryCount: audit.entries.length,
      },
    };

    const zipFiles: Record<string, Uint8Array> = { ...tree.files };
    const budget: TreeBudget = { ...tree.budget };

    putZipEntry(
      zipFiles,
      budget,
      "metadata/export-manifest.json",
      strToU8(`${JSON.stringify(manifest, null, 2)}\n`)
    );
    putZipEntry(
      zipFiles,
      budget,
      "metadata/api-keys.json",
      strToU8(`${JSON.stringify({ version: 1, keys: keyMetadata }, null, 2)}\n`)
    );
    putZipEntry(
      zipFiles,
      budget,
      "metadata/audit-view.json",
      strToU8(
        `${JSON.stringify(
          {
            source: audit.source,
            entries: audit.entries,
            incident: audit.incident,
          },
          null,
          2
        )}\n`
      )
    );

    // zipSync keeps the archive in memory; hard caps above bound peak size.
    const bytes = yield* Effect.try({
      try: () => zipSync(zipFiles, { level: 6 }),
      catch: (cause) =>
        new OrgExportError(
          cause instanceof Error ? cause.message : "zip failed",
          500,
          "export_zip_failed"
        ),
    });

    yield* appendManagedAuditRuntimeEffect({
      orgId,
      actor: input.session.displayName || input.session.email,
      action: "org.export",
      outcome: `Exported org data zip (${Object.keys(zipFiles).length} entries, ${tree.skippedFiles} skipped)`,
      tone: "ok",
    });

    const day = exportedAt.slice(0, 10);
    return {
      filename: `clawql-org-export-${orgId}-${day}.zip`,
      bytes,
      contentType: "application/zip" as const,
      fileCount: Object.keys(zipFiles).length,
      redactedFieldCount: tree.redactedFieldCount,
      skippedFiles: tree.skippedFiles,
      skipped: tree.skipped,
    };
  });
