/**
 * ClawQL-native IDP archive — filesystem store that replaces Paperless and Nextcloud
 * in the default pipeline. Apache-2.0, no copyleft file server.
 *
 * Layout under {@link resolveIdpArchiveRoot}. Every document path begins with the
 * caller org segment so containment cannot cross into a neighbour subtree:
 *   <orgId>/inbox/<id>-<filename>
 *   <orgId>/processed/<id>-<filename>
 *   <orgId>/objects/<id>/original
 *   <orgId>/objects/<id>/extracted.md
 *   <orgId>/objects/<id>/meta.json
 *   <orgId>/idempotency/<key>.json
 */

import { randomBytes } from "node:crypto";
import { documentContentSha256Hex } from "./archive-content-digest.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { getMcpRequestContext, sanitizeOrgIdEffect } from "clawql-core";

export type ArchiveIngestInput = {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly channel?: string;
  /** Authenticated org id. Never taken from an untrusted request body. */
  readonly orgId: string;
  readonly idempotencyKey?: string;
  readonly contentType?: string;
};

export type ArchiveRecord = {
  readonly id: string;
  readonly document_path: string;
  readonly filename: string;
  readonly channel: string;
  readonly org: string;
  readonly content_type: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly created_at: string;
  readonly extracted_path?: string;
  readonly original_path: string;
};

export class ArchiveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ArchiveError";
    this.code = code;
  }
}

export function resolveIdpArchiveRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CLAWQL_IDP_ARCHIVE_ROOT?.trim();
  if (explicit) return resolve(explicit);
  const home = env.CLAWQL_HOME?.trim() || join(env.HOME?.trim() || "/tmp", ".ClawQL");
  return resolve(home, "idp-archive");
}

function envFlagOn(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Sanitize an org id for use as a single archive path segment. */
export function sanitizeArchiveOrgId(orgId: string | null | undefined): string {
  const exit = Effect.runSyncExit(sanitizeOrgIdEffect(orgId));
  if (Exit.isSuccess(exit)) return exit.value;
  const err = Cause.squash(exit.cause);
  const detail =
    err && typeof err === "object" && "detail" in err && typeof err.detail === "string"
      ? err.detail
      : "orgId is required";
  const reason =
    err && typeof err === "object" && "reason" in err && typeof err.reason === "string"
      ? err.reason
      : "org_invalid";
  throw new ArchiveError(reason, detail);
}

/**
 * Resolve the archive org from an authenticated source.
 * Missing org is always an error. Single-tenant deployments opt in with
 * `CLAWQL_ORG_ID` / `CLAWQL_MANAGED_ORG_ID`, or `CLAWQL_IDP_ARCHIVE_SINGLE_TENANT=1`
 * (which selects `local`). Multi-tenant processes require request claims.
 */
export function resolveAuthenticatedArchiveOrgId(
  explicit?: string | null,
  env: NodeJS.ProcessEnv = process.env
): string {
  const ctx = getMcpRequestContext();
  const fromRequest = explicit?.trim() || ctx?.orgId?.trim() || ctx?.tenantId?.trim() || "";
  if (fromRequest) return sanitizeArchiveOrgId(fromRequest);

  if (envFlagOn(env.CLAWQL_MANAGED_MULTI_TENANT)) {
    throw new ArchiveError(
      "org_required",
      "archive orgId must come from the authenticated request"
    );
  }

  const fromEnv = env.CLAWQL_ORG_ID?.trim() || env.CLAWQL_MANAGED_ORG_ID?.trim() || "";
  if (fromEnv) return sanitizeArchiveOrgId(fromEnv);

  if (envFlagOn(env.CLAWQL_IDP_ARCHIVE_SINGLE_TENANT)) {
    return "local";
  }

  throw new ArchiveError(
    "org_required",
    "archive orgId is required. Set CLAWQL_ORG_ID (for example CLAWQL_ORG_ID=local) or CLAWQL_IDP_ARCHIVE_SINGLE_TENANT=1 for a single-tenant deployment."
  );
}

function assertInsideRoot(root: string, candidate: string): string {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ArchiveError("path_escape", "archive path escapes the archive root");
  }
  return resolvedCandidate;
}

/** Reject absolute paths, `..`, and empty segments. Returns a posix-style relative path. */
export function sanitizeArchiveRelativePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) throw new ArchiveError("invalid_path", "document_path is required");
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new ArchiveError("invalid_path", "document_path must be relative to the archive");
  }
  const parts = trimmed.split("/").filter((p) => p.length > 0);
  if (parts.some((p) => p === "." || p === "..")) {
    throw new ArchiveError("invalid_path", "document_path must not contain . or ..");
  }
  if (parts.length === 0) throw new ArchiveError("invalid_path", "document_path is required");
  return parts.join("/");
}

/**
 * Confine a submitted path to the archive and to the caller's org subtree.
 * Containment alone still permits `objects/<otherOrg>/…` once a path leaks.
 */
export function assertRelativeDocumentPath(orgId: string, raw: string): string {
  const org = sanitizeArchiveOrgId(orgId);
  const rel = sanitizeArchiveRelativePath(raw);
  if (rel !== org && !rel.startsWith(`${org}/`)) {
    throw new ArchiveError(
      "path_org_mismatch",
      "document_path must begin with the caller org segment"
    );
  }
  if (rel === org) {
    throw new ArchiveError("invalid_path", "document_path must name a file under the caller org");
  }
  return rel;
}

export function sanitizeArchiveFilename(raw: string): string {
  const base = basename(raw.trim() || "document.bin");
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned || "document.bin";
}

function newArchiveId(): string {
  return `doc_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    const text = await readFile(path, "utf8");
    return JSON.parse(text) as T;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw err;
  }
}

function orgIdempotencyPath(root: string, orgId: string, key: string): string {
  return assertInsideRoot(
    root,
    join(root, orgId, "idempotency", `${sanitizeArchiveFilename(key)}.json`)
  );
}

export async function ingestArchiveUpload(
  input: ArchiveIngestInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<ArchiveRecord> {
  const orgId = sanitizeArchiveOrgId(input.orgId);
  const root = resolveIdpArchiveRoot(env);
  const filename = sanitizeArchiveFilename(input.filename);
  if (input.bytes.byteLength === 0) {
    throw new ArchiveError("empty_body", "upload body is empty");
  }
  const maxBytes = Number.parseInt(env.CLAWQL_IDP_ARCHIVE_MAX_BYTES?.trim() || "33554432", 10);
  if (Number.isFinite(maxBytes) && input.bytes.byteLength > maxBytes) {
    throw new ArchiveError("too_large", `upload exceeds ${maxBytes} bytes`);
  }

  const idem = input.idempotencyKey?.trim();
  if (idem) {
    const existing = await readJson<ArchiveRecord>(orgIdempotencyPath(root, orgId, idem));
    if (existing) {
      if (existing.org !== orgId) {
        throw new ArchiveError("path_org_mismatch", "idempotency record belongs to another org");
      }
      return existing;
    }
  }

  const id = newArchiveId();
  const documentPath = assertRelativeDocumentPath(orgId, `${orgId}/inbox/${id}-${filename}`);
  const inboxAbs = assertInsideRoot(root, join(root, documentPath));
  const objectDir = assertInsideRoot(root, join(root, orgId, "objects", id));
  await mkdir(dirname(inboxAbs), { recursive: true });
  await mkdir(objectDir, { recursive: true });
  await writeFile(inboxAbs, input.bytes);
  await writeFile(join(objectDir, "original"), input.bytes);

  const record: ArchiveRecord = {
    id,
    document_path: documentPath,
    filename,
    channel: input.channel?.trim() || "api",
    org: orgId,
    content_type: input.contentType?.trim() || "application/octet-stream",
    bytes: input.bytes.byteLength,
    sha256: documentContentSha256Hex(input.bytes),
    created_at: new Date().toISOString(),
    original_path: `${orgId}/objects/${id}/original`,
  };
  await writeJson(join(objectDir, "meta.json"), record);
  if (idem) {
    await writeJson(orgIdempotencyPath(root, orgId, idem), record);
  }
  return record;
}

export async function readArchiveInboxFile(
  documentPath: string,
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ recordPath: string; filename: string; bytes: Buffer; base64: string }> {
  const root = resolveIdpArchiveRoot(env);
  const rel = assertRelativeDocumentPath(orgId, documentPath);
  const abs = assertInsideRoot(root, join(root, rel));
  let bytes: Buffer;
  try {
    bytes = await readFile(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ArchiveError("not_found", `archive file not found: ${rel}`);
    }
    throw err;
  }
  return {
    recordPath: rel,
    filename: basename(rel),
    bytes,
    base64: bytes.toString("base64"),
  };
}

export async function storeArchiveExtraction(
  input: {
    readonly documentPath: string;
    readonly extractedText: string;
    readonly pdfBase64?: string;
    readonly orgId: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<ArchiveRecord> {
  const orgId = sanitizeArchiveOrgId(input.orgId);
  const root = resolveIdpArchiveRoot(env);
  const rel = assertRelativeDocumentPath(orgId, input.documentPath);
  const filename = basename(rel);
  const idMatch = new RegExp(
    `^${orgId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/inbox/(doc_[a-z0-9]+_[a-f0-9]+)-`
  ).exec(rel);
  const id = idMatch?.[1] ?? newArchiveId();
  const objectDir = assertInsideRoot(root, join(root, orgId, "objects", id));
  await mkdir(objectDir, { recursive: true });

  const inbox = await readArchiveInboxFile(rel, orgId, env).catch(() => undefined);
  const originalBytes = input.pdfBase64 ? Buffer.from(input.pdfBase64, "base64") : inbox?.bytes;
  if (!originalBytes || originalBytes.byteLength === 0) {
    throw new ArchiveError("missing_original", `no original bytes for ${rel}`);
  }
  await writeFile(join(objectDir, "original"), originalBytes);
  await writeFile(join(objectDir, "extracted.md"), input.extractedText, "utf8");

  const inboxPrefix = `${orgId}/inbox/`;
  const processedRel = assertRelativeDocumentPath(
    orgId,
    rel.startsWith(inboxPrefix) ? `${orgId}/processed/${rel.slice(inboxPrefix.length)}` : rel
  );
  const processedAbs = assertInsideRoot(root, join(root, processedRel));
  await mkdir(dirname(processedAbs), { recursive: true });
  await writeFile(processedAbs, originalBytes);

  const prior = (await readJson<ArchiveRecord>(join(objectDir, "meta.json"))) ?? {
    id,
    document_path: rel,
    filename,
    channel: "pipeline",
    org: orgId,
    content_type: "application/octet-stream",
    bytes: originalBytes.byteLength,
    sha256: documentContentSha256Hex(originalBytes),
    created_at: new Date().toISOString(),
    original_path: `${orgId}/objects/${id}/original`,
  };
  const record: ArchiveRecord = {
    ...prior,
    org: orgId,
    extracted_path: `${orgId}/objects/${id}/extracted.md`,
    original_path: `${orgId}/objects/${id}/original`,
  };
  await writeJson(join(objectDir, "meta.json"), record);
  return record;
}

export function ingestArchiveUploadEffect(
  input: ArchiveIngestInput,
  env?: NodeJS.ProcessEnv
): Effect.Effect<ArchiveRecord, ArchiveError> {
  return Effect.tryPromise({
    try: () => ingestArchiveUpload(input, env),
    catch: (cause) =>
      cause instanceof ArchiveError
        ? cause
        : new ArchiveError("ingest_failed", cause instanceof Error ? cause.message : String(cause)),
  });
}

/** Used by path sanitizers in tests. */
export function archivePathJoin(root: string, rel: string): string {
  return normalize(join(root, rel.split("/").join(sep)));
}
