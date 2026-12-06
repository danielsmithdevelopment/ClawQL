/**
 * Crypto-shredding for git-native vault notes.
 *
 * Plaintext never lives in git history: each note is AES-256-GCM encrypted with a
 * per-note key under `<vault>/.clawql/note-keys/` (gitignored via `/.clawql/`; not
 * under the Memory note tree). Erase destroys the key so ciphertext in commits /
 * R2 mirrors becomes permanently unreadable.
 *
 * Domain APIs are Effect-primary; thin Promise façades remain for erase/MCP edges.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdir, readFile, unlink, writeFile, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { readJsonObjectFile, withWxFileLock, writeJsonObjectFileAtomic } from "clawql-core";

export const CRYPTO_SHRED_MARKER = "CLAWQL_ENCRYPTED_V1:";
export const CLAWQL_META_DIR = ".clawql";

export function memoryCryptoShredEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CLAWQL_MEMORY_CRYPTO_SHRED?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
  if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
  // Default on when git history or team sync would otherwise retain plaintext (audit 4.07).
  const backend = env.CLAWQL_MEMORY_BACKEND?.trim().toLowerCase();
  if (backend === "git") return true;
  const commitOn = env.CLAWQL_MEMORY_GIT_COMMIT_ON?.trim().toLowerCase();
  if (commitOn && commitOn !== "off" && commitOn !== "0" && commitOn !== "false") return true;
  if (env.CLAWQL_SYNC_BUCKET?.trim() || env.CLAWQL_SYNC_ENABLED?.trim() === "1") return true;
  return false;
}

export function clawqlMetaDir(vaultRoot: string): string {
  return join(vaultRoot, CLAWQL_META_DIR);
}

export function noteKeysDir(vaultRoot: string): string {
  return join(clawqlMetaDir(vaultRoot), "note-keys");
}

function pathMapPath(vaultRoot: string): string {
  return join(clawqlMetaDir(vaultRoot), "path-map.json");
}

function denyListPath(vaultRoot: string): string {
  return join(clawqlMetaDir(vaultRoot), "erasure-deny.json");
}

export type PathMapEntry = {
  pathId: string;
  path: string;
  noteId?: string;
  contentHash?: string;
  /**
   * Per-note HMAC key (32-byte hex) for WORM digests. Destroyed with the path-map
   * entry on erase so sealed digests cannot be reversed by guessing.
   */
  hmacKey?: string;
  createdAt: string;
};

export type PathMapFile = {
  version: 1;
  entries: PathMapEntry[];
};

export type ErasureDenyEntry = {
  contentHash: string;
  pathId: string;
  noteId?: string;
  erasedAt: string;
};

export type ErasureDenyFile = {
  version: 1;
  entries: ErasureDenyEntry[];
};

export function isEncryptedVaultEnvelope(text: string): boolean {
  return text.includes(CRYPTO_SHRED_MARKER);
}

export function extractNoteIdFromEnvelope(text: string): string | undefined {
  const m = text.match(/^note_id:\s*([a-f0-9-]{36})\s*$/m);
  return m?.[1];
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** HMAC-SHA-256 hex digest (keyed; not reversible after the key is destroyed). */
export function hmacSha256Hex(key: Buffer | string, text: string): string {
  const keyBuf = typeof key === "string" ? Buffer.from(key, "hex") : key;
  return createHmac("sha256", keyBuf).update(text, "utf8").digest("hex");
}

/** Prefixed keyed digest for WORM metadata (`hmac-sha256:<hex>`). */
export function keyedWormHashRef(key: Buffer | string, text: string): string {
  return `hmac-sha256:${hmacSha256Hex(key, text)}`;
}

function vaultWormHmacKeyPath(vaultRoot: string): string {
  return join(clawqlMetaDir(vaultRoot), "worm-hmac", "vault.key");
}

/**
 * Vault-scoped HMAC key for seals that are not note-bound (e.g. MEMORY_RECALL
 * query digests). Lives under `.clawql/` (gitignored); not destroyed by a
 * single-note erase — WORM alone still cannot reverse without this file.
 */
export function loadOrCreateVaultWormHmacKeyEffect(
  vaultRoot: string
): Effect.Effect<Buffer, Error> {
  return fromPromise(async () => {
    await mkdir(dirname(vaultWormHmacKeyPath(vaultRoot)), { recursive: true });
    await ensureClawqlMetaGitignored(vaultRoot);
    const p = vaultWormHmacKeyPath(vaultRoot);
    try {
      const hex = (await readFile(p, "utf8")).trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
    } catch {
      /* create */
    }
    const key = randomBytes(32);
    await writeFile(p, `${key.toString("hex")}\n`, { mode: 0o600 });
    return key;
  });
}

export async function loadOrCreateVaultWormHmacKey(vaultRoot: string): Promise<Buffer> {
  return Effect.runPromise(loadOrCreateVaultWormHmacKeyEffect(vaultRoot));
}

function keyPath(vaultRoot: string, noteId: string): string {
  return join(noteKeysDir(vaultRoot), `${noteId}.key`);
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function fromPromise<A>(tryFn: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({ try: tryFn, catch: asError });
}

export function ensureClawqlMetaGitignoredEffect(vaultRoot: string): Effect.Effect<void, Error> {
  return fromPromise(async () => {
    const gi = join(vaultRoot, ".gitignore");
    const line = `${CLAWQL_META_DIR}/`;
    let existing = "";
    try {
      existing = await readFile(gi, "utf8");
    } catch {
      /* create */
    }
    if (existing.split("\n").some((l) => l.trim() === line || l.trim() === CLAWQL_META_DIR)) {
      return;
    }
    const next =
      existing.endsWith("\n") || existing === ""
        ? `${existing}${line}\n`
        : `${existing}\n${line}\n`;
    await writeFile(gi, next, "utf8");
  });
}

/** Promise façade. */
export async function ensureClawqlMetaGitignored(vaultRoot: string): Promise<void> {
  return Effect.runPromise(ensureClawqlMetaGitignoredEffect(vaultRoot));
}

export function loadOrCreateNoteKeyEffect(
  vaultRoot: string,
  noteId: string
): Effect.Effect<Buffer, Error> {
  return fromPromise(async () => {
    await mkdir(noteKeysDir(vaultRoot), { recursive: true });
    const p = keyPath(vaultRoot, noteId);
    try {
      const hex = (await readFile(p, "utf8")).trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
    } catch {
      /* create */
    }
    const key = randomBytes(32);
    await writeFile(p, `${key.toString("hex")}\n`, { mode: 0o600 });
    return key;
  });
}

/** Promise façade. */
export async function loadOrCreateNoteKey(vaultRoot: string, noteId: string): Promise<Buffer> {
  return Effect.runPromise(loadOrCreateNoteKeyEffect(vaultRoot, noteId));
}

export function destroyNoteKeyEffect(
  vaultRoot: string,
  noteId: string
): Effect.Effect<boolean, Error> {
  return fromPromise(async () => {
    try {
      await unlink(keyPath(vaultRoot, noteId));
      return true;
    } catch {
      return false;
    }
  });
}

/** Promise façade. */
export async function destroyNoteKey(vaultRoot: string, noteId: string): Promise<boolean> {
  return Effect.runPromise(destroyNoteKeyEffect(vaultRoot, noteId));
}

export function noteKeyExistsEffect(
  vaultRoot: string,
  noteId: string
): Effect.Effect<boolean, Error> {
  return fromPromise(async () => {
    try {
      await access(keyPath(vaultRoot, noteId));
      return true;
    } catch {
      return false;
    }
  });
}

/** Promise façade. */
export async function noteKeyExists(vaultRoot: string, noteId: string): Promise<boolean> {
  return Effect.runPromise(noteKeyExistsEffect(vaultRoot, noteId));
}

/** Encrypt plaintext → vault envelope (frontmatter + ciphertext). Keeps note_id stable. */
export function encryptNoteBody(opts: { plaintext: string; noteId: string; key: Buffer }): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", opts.key, iv);
  const ct = Buffer.concat([cipher.update(opts.plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const packed = Buffer.concat([iv, tag, ct]).toString("base64");
  const contentHash = sha256Hex(opts.plaintext);
  return [
    "---",
    "clawql_crypto: v1",
    `note_id: ${opts.noteId}`,
    `content_hash: sha256:${contentHash}`,
    "---",
    "",
    `${CRYPTO_SHRED_MARKER}${packed}`,
    "",
  ].join("\n");
}

/** Decrypt vault envelope → plaintext. Throws if key missing/wrong. */
export function decryptNoteBody(opts: { envelope: string; key: Buffer }): string {
  const idx = opts.envelope.indexOf(CRYPTO_SHRED_MARKER);
  if (idx < 0) throw new Error("not an encrypted vault envelope");
  const b64 = opts.envelope.slice(idx + CRYPTO_SHRED_MARKER.length).trim();
  const packed = Buffer.from(b64, "base64");
  if (packed.length < 12 + 16) throw new Error("truncated ciphertext");
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(12, 28);
  const ct = packed.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", opts.key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

export function maybeEncryptForVaultWriteEffect(
  vaultRoot: string,
  relativePath: string,
  plaintext: string,
  opts?: { noteId?: string; env?: NodeJS.ProcessEnv }
): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const env = opts?.env ?? process.env;
    if (!memoryCryptoShredEnabled(env)) return plaintext;
    const rel = relativePath.replace(/\\/g, "/");
    if (!rel.startsWith("Memory/") || /(^|\/)(index|log)\.md$/i.test(rel)) {
      return plaintext;
    }
    yield* ensureClawqlMetaGitignoredEffect(vaultRoot);
    let noteId = opts?.noteId ?? extractNoteIdFromEnvelope(plaintext);
    if (
      !noteId ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(noteId)
    ) {
      noteId = randomUUID();
    }
    const key = yield* loadOrCreateNoteKeyEffect(vaultRoot, noteId);
    yield* upsertPathMapEntryEffect(vaultRoot, {
      path: rel,
      noteId,
      contentHash: sha256Hex(plaintext),
    });
    return encryptNoteBody({ plaintext, noteId, key });
  });
}

/** Promise façade. */
export async function maybeEncryptForVaultWrite(
  vaultRoot: string,
  relativePath: string,
  plaintext: string,
  opts?: { noteId?: string; env?: NodeJS.ProcessEnv }
): Promise<string> {
  return Effect.runPromise(
    maybeEncryptForVaultWriteEffect(vaultRoot, relativePath, plaintext, opts)
  );
}

export function maybeDecryptVaultReadEffect(
  vaultRoot: string,
  text: string,
  _env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string, Error> {
  void _env;
  return Effect.gen(function* () {
    if (!isEncryptedVaultEnvelope(text)) return text;
    const noteId = extractNoteIdFromEnvelope(text);
    if (!noteId) return yield* Effect.fail(new Error("encrypted note missing note_id"));
    const exists = yield* noteKeyExistsEffect(vaultRoot, noteId);
    if (!exists) {
      return yield* Effect.fail(new Error(`crypto-shredded: note key destroyed for ${noteId}`));
    }
    const key = yield* loadOrCreateNoteKeyEffect(vaultRoot, noteId);
    return yield* Effect.try({
      try: () => decryptNoteBody({ envelope: text, key }),
      catch: asError,
    });
  });
}

/** Promise façade. */
export async function maybeDecryptVaultRead(
  vaultRoot: string,
  text: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  return Effect.runPromise(maybeDecryptVaultReadEffect(vaultRoot, text, env));
}

function readJsonFileEffect<T>(path: string, fallback: T): Effect.Effect<T, Error> {
  return fromPromise(async () => {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch {
      return fallback;
    }
  });
}

/**
 * Read path-map.json via clawql-core atomic JSON helper.
 * Missing file → empty map. Corrupt / wrong shape / IO errors → throw
 * (never treat damage as empty — that would wipe every pathId/key on the next upsert).
 */
async function readPathMapFile(vaultRoot: string): Promise<PathMapFile> {
  const abs = pathMapPath(vaultRoot);
  const parsed = await readJsonObjectFile(abs);
  if (parsed === null) return { version: 1, entries: [] };
  if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error(`corrupt path-map.json (expected version 1 + entries[]): ${abs}`);
  }
  return parsed as unknown as PathMapFile;
}

/** Locked atomic write for path-map.json (fsync temp + rename + dir fsync). */
async function writePathMapFileAtomic(vaultRoot: string, file: PathMapFile): Promise<void> {
  await ensureClawqlMetaGitignored(vaultRoot);
  await writeJsonObjectFileAtomic(pathMapPath(vaultRoot), file);
}

/**
 * Exclusive lock around path-map read-modify-write. Nested vault write locks
 * are fine — this uses a dedicated `path-map.json.lock`, not the vault lock.
 */
async function withPathMapLock<A>(vaultRoot: string, fn: () => Promise<A>): Promise<A> {
  return withWxFileLock(pathMapPath(vaultRoot), fn, {
    label: `path-map:${vaultRoot}`,
    timeoutMs: 10_000,
  });
}

export function upsertPathMapEntryEffect(
  vaultRoot: string,
  input: { path: string; noteId?: string; contentHash?: string; pathId?: string }
): Effect.Effect<PathMapEntry, Error> {
  return fromPromise(() =>
    withPathMapLock(vaultRoot, async () => {
      const file = await readPathMapFile(vaultRoot);
      const existing = file.entries.find((e) => e.path === input.path);
      const entry: PathMapEntry = {
        pathId: input.pathId ?? existing?.pathId ?? randomBytes(16).toString("hex"),
        path: input.path,
        noteId: input.noteId ?? existing?.noteId,
        contentHash: input.contentHash ?? existing?.contentHash,
        hmacKey: existing?.hmacKey ?? randomBytes(32).toString("hex"),
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      file.entries = [...file.entries.filter((e) => e.path !== input.path), entry];
      await writePathMapFileAtomic(vaultRoot, file);
      return entry;
    })
  );
}

/** Promise façade. */
export async function upsertPathMapEntry(
  vaultRoot: string,
  input: { path: string; noteId?: string; contentHash?: string; pathId?: string }
): Promise<PathMapEntry> {
  return Effect.runPromise(upsertPathMapEntryEffect(vaultRoot, input));
}

export function lookupPathMapByPathEffect(
  vaultRoot: string,
  path: string
): Effect.Effect<PathMapEntry | undefined, Error> {
  return fromPromise(async () => {
    const file = await readPathMapFile(vaultRoot);
    return file.entries.find((e) => e.path === path);
  });
}

/** Promise façade. */
export async function lookupPathMapByPath(
  vaultRoot: string,
  path: string
): Promise<PathMapEntry | undefined> {
  return Effect.runPromise(lookupPathMapByPathEffect(vaultRoot, path));
}

export function lookupPathMapByPathIdEffect(
  vaultRoot: string,
  pathId: string
): Effect.Effect<PathMapEntry | undefined, Error> {
  return fromPromise(async () => {
    const file = await readPathMapFile(vaultRoot);
    const id = pathId.trim().toLowerCase();
    return file.entries.find((e) => e.pathId.toLowerCase() === id);
  });
}

/** Promise façade. */
export async function lookupPathMapByPathId(
  vaultRoot: string,
  pathId: string
): Promise<PathMapEntry | undefined> {
  return Effect.runPromise(lookupPathMapByPathIdEffect(vaultRoot, pathId));
}

export function deletePathMapEntryEffect(
  vaultRoot: string,
  path: string
): Effect.Effect<PathMapEntry | undefined, Error> {
  return fromPromise(() =>
    withPathMapLock(vaultRoot, async () => {
      const file = await readPathMapFile(vaultRoot);
      const found = file.entries.find((e) => e.path === path);
      if (!found) return undefined;
      file.entries = file.entries.filter((e) => e.path !== path);
      await writePathMapFileAtomic(vaultRoot, file);
      return found;
    })
  );
}

/** Promise façade. */
export async function deletePathMapEntry(
  vaultRoot: string,
  path: string
): Promise<PathMapEntry | undefined> {
  return Effect.runPromise(deletePathMapEntryEffect(vaultRoot, path));
}

export function appendErasureDenyEffect(
  vaultRoot: string,
  entry: Omit<ErasureDenyEntry, "erasedAt"> & { erasedAt?: string }
): Effect.Effect<ErasureDenyFile, Error> {
  return Effect.gen(function* () {
    yield* fromPromise(() =>
      mkdir(clawqlMetaDir(vaultRoot), { recursive: true }).then(() => undefined)
    );
    yield* ensureClawqlMetaGitignoredEffect(vaultRoot);
    const file = yield* readJsonFileEffect<ErasureDenyFile>(denyListPath(vaultRoot), {
      version: 1,
      entries: [],
    });
    const next: ErasureDenyEntry = {
      contentHash: entry.contentHash,
      pathId: entry.pathId,
      noteId: entry.noteId,
      erasedAt: entry.erasedAt ?? new Date().toISOString(),
    };
    file.entries = [...file.entries.filter((e) => e.contentHash !== next.contentHash), next];
    yield* fromPromise(() =>
      writeFile(denyListPath(vaultRoot), `${JSON.stringify(file, null, 2)}\n`, "utf8")
    );
    return file;
  });
}

/** Promise façade. */
export async function appendErasureDeny(
  vaultRoot: string,
  entry: Omit<ErasureDenyEntry, "erasedAt"> & { erasedAt?: string }
): Promise<ErasureDenyFile> {
  return Effect.runPromise(appendErasureDenyEffect(vaultRoot, entry));
}

export function loadErasureDenyHashesEffectInner(
  vaultRoot: string
): Effect.Effect<ReadonlySet<string>, Error> {
  return Effect.gen(function* () {
    const file = yield* readJsonFileEffect<ErasureDenyFile>(denyListPath(vaultRoot), {
      version: 1,
      entries: [],
    });
    return new Set(file.entries.map((e) => e.contentHash));
  });
}

/** Promise façade. */
export async function loadErasureDenyHashes(vaultRoot: string): Promise<ReadonlySet<string>> {
  return Effect.runPromise(loadErasureDenyHashesEffectInner(vaultRoot));
}

export function loadErasureDenyFileEffect(
  vaultRoot: string
): Effect.Effect<ErasureDenyFile, Error> {
  return readJsonFileEffect<ErasureDenyFile>(denyListPath(vaultRoot), {
    version: 1,
    entries: [],
  });
}

/** Promise façade. */
export async function loadErasureDenyFile(vaultRoot: string): Promise<ErasureDenyFile> {
  return Effect.runPromise(loadErasureDenyFileEffect(vaultRoot));
}

/** Effect: load deny hashes for a vault (export gate) — soft-fail to empty set. */
export function loadErasureDenyHashesEffect(vaultRoot: string): Effect.Effect<ReadonlySet<string>> {
  return loadErasureDenyHashesEffectInner(vaultRoot).pipe(
    Effect.orElseSucceed(() => new Set<string>())
  );
}

function tombstoneListPath(vaultRoot: string): string {
  return join(clawqlMetaDir(vaultRoot), "erasure-tombstones.json");
}

export type ErasureTombstoneEntry = {
  path: string;
  pathId?: string;
  contentHash?: string;
  erasedAt: string;
};

export type ErasureTombstoneFile = {
  version: 1;
  entries: ErasureTombstoneEntry[];
};

/** Record a vault-relative path so home-sync pull deletes it instead of restoring it (audit 4.07). */
export function appendErasureTombstoneEffect(
  vaultRoot: string,
  entry: Omit<ErasureTombstoneEntry, "erasedAt"> & { erasedAt?: string }
): Effect.Effect<ErasureTombstoneFile, Error> {
  return Effect.gen(function* () {
    yield* fromPromise(() =>
      mkdir(clawqlMetaDir(vaultRoot), { recursive: true }).then(() => undefined)
    );
    yield* ensureClawqlMetaGitignoredEffect(vaultRoot);
    const file = yield* readJsonFileEffect<ErasureTombstoneFile>(tombstoneListPath(vaultRoot), {
      version: 1,
      entries: [],
    });
    const next: ErasureTombstoneEntry = {
      path: entry.path.replace(/\\/g, "/"),
      pathId: entry.pathId,
      contentHash: entry.contentHash,
      erasedAt: entry.erasedAt ?? new Date().toISOString(),
    };
    file.entries = [...file.entries.filter((e) => e.path !== next.path), next];
    yield* fromPromise(() =>
      writeFile(tombstoneListPath(vaultRoot), `${JSON.stringify(file, null, 2)}\n`, "utf8")
    );
    return file;
  });
}

export async function appendErasureTombstone(
  vaultRoot: string,
  entry: Omit<ErasureTombstoneEntry, "erasedAt"> & { erasedAt?: string }
): Promise<ErasureTombstoneFile> {
  return Effect.runPromise(appendErasureTombstoneEffect(vaultRoot, entry));
}

export async function loadErasureTombstonePaths(vaultRoot: string): Promise<ReadonlySet<string>> {
  try {
    const raw = await readFile(tombstoneListPath(vaultRoot), "utf8");
    const parsed = JSON.parse(raw) as ErasureTombstoneFile;
    return new Set((parsed.entries ?? []).map((e) => e.path.replace(/\\/g, "/")));
  } catch {
    return new Set();
  }
}

/** Audit V2: drop a path tombstone so a reused note name can sync again. */
export function clearErasureTombstonePathEffect(
  vaultRoot: string,
  path: string
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const norm = path.replace(/\\/g, "/");
    const file = yield* readJsonFileEffect<ErasureTombstoneFile>(tombstoneListPath(vaultRoot), {
      version: 1,
      entries: [],
    });
    const next = (file.entries ?? []).filter((e) => e.path.replace(/\\/g, "/") !== norm);
    if (next.length === (file.entries ?? []).length) return;
    file.entries = next;
    yield* fromPromise(() =>
      writeFile(tombstoneListPath(vaultRoot), `${JSON.stringify(file, null, 2)}\n`, "utf8")
    );
  });
}

export async function clearErasureTombstonePath(vaultRoot: string, path: string): Promise<void> {
  return Effect.runPromise(clearErasureTombstonePathEffect(vaultRoot, path));
}
