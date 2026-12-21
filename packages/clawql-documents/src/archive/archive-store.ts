/**
 * ClawQL-native IDP archive — filesystem store that replaces Paperless and Nextcloud
 * in the default pipeline. Apache-2.0, no copyleft file server.
 *
 * Layout under {@link resolveIdpArchiveRoot}:
 *   inbox/<document_path>
 *   objects/<id>/original
 *   objects/<id>/extracted.md
 *   objects/<id>/meta.json
 *   idempotency/<key>.json
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { Effect } from "effect";

export type ArchiveIngestInput = {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly channel?: string;
  readonly org?: string;
  readonly idempotencyKey?: string;
  readonly contentType?: string;
};

export type ArchiveRecord = {
  readonly id: string;
  readonly document_path: string;
  readonly filename: string;
  readonly channel: string;
  readonly org?: string;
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

export function sanitizeArchiveFilename(raw: string): string {
  const base = basename(raw.trim() || "document.bin");
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned || "document.bin";
}

/** Content digest for archive integrity, not a password hash. */
function documentContentSha256Hex(bytes: Uint8Array): string {
  // codeql[js/insufficient-password-hash]
  return createHash("sha256").update(bytes).digest("hex");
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

export async function ingestArchiveUpload(
  input: ArchiveIngestInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<ArchiveRecord> {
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
    const idemPath = assertInsideRoot(
      root,
      join(root, "idempotency", `${sanitizeArchiveFilename(idem)}.json`)
    );
    const existing = await readJson<ArchiveRecord>(idemPath);
    if (existing) return existing;
  }

  const id = newArchiveId();
  const documentPath = sanitizeArchiveRelativePath(`inbox/${id}-${filename}`);
  const inboxAbs = assertInsideRoot(root, join(root, documentPath));
  const objectDir = assertInsideRoot(root, join(root, "objects", id));
  await mkdir(dirname(inboxAbs), { recursive: true });
  await mkdir(objectDir, { recursive: true });
  await writeFile(inboxAbs, input.bytes);
  await writeFile(join(objectDir, "original"), input.bytes);

  const record: ArchiveRecord = {
    id,
    document_path: documentPath,
    filename,
    channel: input.channel?.trim() || "api",
    org: input.org?.trim() || undefined,
    content_type: input.contentType?.trim() || "application/octet-stream",
    bytes: input.bytes.byteLength,
    sha256: documentContentSha256Hex(input.bytes),
    created_at: new Date().toISOString(),
    original_path: `objects/${id}/original`,
  };
  await writeJson(join(objectDir, "meta.json"), record);
  if (idem) {
    await writeJson(
      assertInsideRoot(root, join(root, "idempotency", `${sanitizeArchiveFilename(idem)}.json`)),
      record
    );
  }
  return record;
}

export async function readArchiveInboxFile(
  documentPath: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ recordPath: string; filename: string; bytes: Buffer; base64: string }> {
  const root = resolveIdpArchiveRoot(env);
  const rel = sanitizeArchiveRelativePath(documentPath);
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
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<ArchiveRecord> {
  const root = resolveIdpArchiveRoot(env);
  const rel = sanitizeArchiveRelativePath(input.documentPath);
  const filename = basename(rel);
  const idMatch = /^inbox\/(doc_[a-z0-9]+_[a-f0-9]+)-/.exec(rel);
  const id = idMatch?.[1] ?? newArchiveId();
  const objectDir = assertInsideRoot(root, join(root, "objects", id));
  await mkdir(objectDir, { recursive: true });

  const inbox = await readArchiveInboxFile(rel, env).catch(() => undefined);
  const originalBytes = input.pdfBase64 ? Buffer.from(input.pdfBase64, "base64") : inbox?.bytes;
  if (!originalBytes || originalBytes.byteLength === 0) {
    throw new ArchiveError("missing_original", `no original bytes for ${rel}`);
  }
  await writeFile(join(objectDir, "original"), originalBytes);
  await writeFile(join(objectDir, "extracted.md"), input.extractedText, "utf8");

  const processedRel = sanitizeArchiveRelativePath(
    rel.startsWith("inbox/") ? `processed/${rel.slice("inbox/".length)}` : rel
  );
  const processedAbs = assertInsideRoot(root, join(root, processedRel));
  await mkdir(dirname(processedAbs), { recursive: true });
  await writeFile(processedAbs, originalBytes);

  const prior = (await readJson<ArchiveRecord>(join(objectDir, "meta.json"))) ?? {
    id,
    document_path: rel,
    filename,
    channel: "pipeline",
    content_type: "application/octet-stream",
    bytes: originalBytes.byteLength,
    sha256: documentContentSha256Hex(originalBytes),
    created_at: new Date().toISOString(),
    original_path: `objects/${id}/original`,
  };
  const record: ArchiveRecord = {
    ...prior,
    extracted_path: `objects/${id}/extracted.md`,
    original_path: `objects/${id}/original`,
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
