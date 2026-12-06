import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type ProvidersLockFile = {
  version: 1;
  /** ISO timestamp when the lock was generated. */
  generatedAt: string;
  /** SHA-256 of the sorted `path=sha256` lines (tree digest). */
  treeSha256: string;
  /** Byte size sum of hashed files. */
  totalBytes: number;
  /** Relative POSIX paths under providers/ → content sha256 hex. */
  files: Record<string, string>;
};

/**
 * Vendored GraphQL SDL that is a source of truth (not Omnigraph output).
 * Keep this list explicit — `.gitignore` uses the same exception for Linear.
 */
export const VENDORED_SCHEMA_SDL_PATHS: readonly string[] = ["linear/schema.graphql"];

/** Derived Omnigraph outputs — not part of the digest-pinned source lock. */
export function isDerivedGraphqlArtifact(relPosix: string): boolean {
  if (VENDORED_SCHEMA_SDL_PATHS.includes(relPosix)) return false;
  if (relPosix.endsWith("/introspection.json") || relPosix === "introspection.json") {
    return true;
  }
  if (relPosix.endsWith("/schema.graphql") || relPosix === "schema.graphql") {
    return true;
  }
  return false;
}

/**
 * Documentation under `providers/` (READMEs, etc.) — not digest-pinned so
 * prose edits do not move `treeSha256` / release pins. Specs stay locked.
 */
export function isDocumentationMarkdown(relPosix: string): boolean {
  return relPosix.toLowerCase().endsWith(".md");
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

export function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Symlinks under providers/ (file or directory). Reported as verify issues —
 * the digest walk skips them, but runtime `readFile` / loaders may follow them.
 */
export function listProviderSymlinks(providersDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (name.name === "discovery-cache" || name.name === "node_modules") continue;
      const abs = join(dir, name.name);
      const rel = toPosix(relative(providersDir, abs));
      if (name.isSymbolicLink()) {
        out.push(rel);
        continue;
      }
      if (name.isDirectory()) {
        walk(abs);
      }
    }
  };
  walk(providersDir);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

export function listProviderSourceFiles(providersDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (name.name === "discovery-cache" || name.name === "node_modules") continue;
      const abs = join(dir, name.name);
      // Do not follow symlinked directories or files into the digest.
      if (name.isSymbolicLink()) continue;
      if (name.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!name.isFile()) continue;
      const rel = toPosix(relative(providersDir, abs));
      if (isDerivedGraphqlArtifact(rel)) continue;
      if (isDocumentationMarkdown(rel)) continue;
      out.push(rel);
    }
  };
  walk(providersDir);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

export function buildProvidersLock(providersDir: string): ProvidersLockFile {
  const files: Record<string, string> = {};
  let totalBytes = 0;
  for (const rel of listProviderSourceFiles(providersDir)) {
    const abs = join(providersDir, rel);
    const buf = readFileSync(abs);
    totalBytes += buf.byteLength;
    files[rel] = sha256Buffer(buf);
  }
  const lines = Object.keys(files)
    .sort()
    .map((p) => `${p}=${files[p]}`);
  const treeSha256 = sha256Buffer(Buffer.from(`${lines.join("\n")}\n`, "utf8"));
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    treeSha256,
    totalBytes,
    files,
  };
}

export type ProvidersVerifyIssue =
  | { kind: "missing"; path: string; expectedSha256: string }
  | { kind: "extra"; path: string; actualSha256: string }
  | { kind: "mismatch"; path: string; expectedSha256: string; actualSha256: string }
  | { kind: "tree"; expected: string; actual: string }
  /** Symlink under providers/ — walkers used to skip these while runtime follows them. */
  | { kind: "symlink"; path: string };

export type ProvidersVerifyResult = {
  ok: boolean;
  treeSha256: string;
  issues: ProvidersVerifyIssue[];
  checkedFiles: number;
};

export function verifyProvidersLock(
  providersDir: string,
  lock: ProvidersLockFile
): ProvidersVerifyResult {
  const issues: ProvidersVerifyIssue[] = [];
  for (const path of listProviderSymlinks(providersDir)) {
    issues.push({ kind: "symlink", path });
  }
  const actual = buildProvidersLock(providersDir);
  const expectedPaths = new Set(Object.keys(lock.files));
  const actualPaths = new Set(Object.keys(actual.files));

  for (const p of expectedPaths) {
    if (!actualPaths.has(p)) {
      issues.push({ kind: "missing", path: p, expectedSha256: lock.files[p]! });
      continue;
    }
    const want = lock.files[p]!;
    const got = actual.files[p]!;
    if (want !== got) {
      issues.push({
        kind: "mismatch",
        path: p,
        expectedSha256: want,
        actualSha256: got,
      });
    }
  }
  for (const p of actualPaths) {
    if (!expectedPaths.has(p)) {
      issues.push({ kind: "extra", path: p, actualSha256: actual.files[p]! });
    }
  }
  if (actual.treeSha256 !== lock.treeSha256) {
    issues.push({
      kind: "tree",
      expected: lock.treeSha256,
      actual: actual.treeSha256,
    });
  }

  return {
    ok: issues.length === 0,
    treeSha256: actual.treeSha256,
    issues,
    checkedFiles: expectedPaths.size,
  };
}

export function providersDirByteSize(providersDir: string): number {
  let total = 0;
  for (const rel of listProviderSourceFiles(providersDir)) {
    total += statSync(join(providersDir, rel)).size;
  }
  return total;
}
