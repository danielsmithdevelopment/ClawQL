/**
 * Resolve workspace-relative paths against the real filesystem so a symlink
 * cannot leave the workspace root. Open the returned path with O_NOFOLLOW
 * where the platform has it. Regular-file reads also check the type before
 * opening, open with O_NONBLOCK, and check the type again after opening so a
 * named pipe cannot hang the caller. Regular-file writes apply the same checks,
 * open with O_NONBLOCK, and truncate only after the post-open type check.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class ContainedPathError extends Error {
  readonly code = "contained_path";
  constructor(message: string) {
    super(message);
    this.name = "ContainedPathError";
  }
}

function noFollowFlag(): number {
  return constants.O_NOFOLLOW ?? 0;
}

function nonBlockFlag(): number {
  return constants.O_NONBLOCK ?? 0;
}

function regularFileReadFlags(): number {
  return constants.O_RDONLY | noFollowFlag() | nonBlockFlag();
}

function regularFileWriteFlags(): number {
  return constants.O_WRONLY | constants.O_CREAT | noFollowFlag() | nonBlockFlag();
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return candidateReal.startsWith(prefix);
}

function normalizeRelativePath(relativePath: string): string {
  if (typeof relativePath !== "string" || relativePath.includes("\0")) {
    throw new ContainedPathError("Path must stay inside the workspace.");
  }
  const trimmed = relativePath.trim();
  if (!trimmed) {
    throw new ContainedPathError("Path must stay inside the workspace.");
  }
  if (isAbsolute(trimmed) || trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new ContainedPathError("Absolute paths are not allowed inside the workspace.");
  }
  const cleaned = trimmed.replaceAll("\\", "/");
  if (!cleaned || cleaned.split("/").some((part) => part === ".." || part === "." || part === "")) {
    throw new ContainedPathError("Path must stay inside the workspace.");
  }
  return cleaned;
}

async function realRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch {
    throw new ContainedPathError("Workspace root could not be resolved.");
  }
}

function lexicalTarget(rootReal: string, cleaned: string): string {
  const abs = resolve(rootReal, cleaned);
  const rel = relative(rootReal, abs);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) {
    throw new ContainedPathError("Path must stay inside the workspace.");
  }
  return abs;
}

async function lstatOrNull(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Resolve an existing path. Uses `realpath` on both root and target, and
 * throws unless the target is the root or inside it.
 */
export async function resolveContainedExistingPath(
  root: string,
  relativePath: string
): Promise<string> {
  const cleaned = normalizeRelativePath(relativePath);
  const rootReal = await realRoot(root);
  const candidate = lexicalTarget(rootReal, cleaned);
  let targetReal: string;
  try {
    targetReal = await realpath(candidate);
  } catch {
    throw new ContainedPathError("Path must stay inside the workspace.");
  }
  if (!isInsideRoot(rootReal, targetReal)) {
    throw new ContainedPathError("Path must stay inside the workspace.");
  }
  return targetReal;
}

/**
 * Resolve a write target. Uses `realpath` on the closest parent folder that
 * exists, and throws if the target itself is a symbolic link.
 */
export async function resolveContainedWritePath(
  root: string,
  relativePath: string
): Promise<string> {
  const cleaned = normalizeRelativePath(relativePath);
  const rootReal = await realRoot(root);
  const candidate = lexicalTarget(rootReal, cleaned);
  const existing = await lstatOrNull(candidate);
  if (existing?.isSymbolicLink()) {
    throw new ContainedPathError("Refusing to write onto a symbolic link.");
  }

  let parent = dirname(candidate);
  while (true) {
    const parentStat = await lstatOrNull(parent);
    if (parentStat) {
      let parentReal: string;
      try {
        parentReal = await realpath(parent);
      } catch {
        throw new ContainedPathError("Path must stay inside the workspace.");
      }
      if (!isInsideRoot(rootReal, parentReal)) {
        throw new ContainedPathError("Path must stay inside the workspace.");
      }
      const parentInfo = await stat(parentReal);
      if (!parentInfo.isDirectory()) {
        throw new ContainedPathError("Path must stay inside the workspace.");
      }
      const rest = relative(parent, candidate);
      if (!rest || rest.startsWith("..") || rest.includes(`..${sep}`)) {
        throw new ContainedPathError("Path must stay inside the workspace.");
      }
      const resolved = resolve(parentReal, rest);
      if (!isInsideRoot(rootReal, resolved)) {
        throw new ContainedPathError("Path must stay inside the workspace.");
      }
      if (resolved !== candidate) {
        const resolvedExisting = await lstatOrNull(resolved);
        if (resolvedExisting?.isSymbolicLink()) {
          throw new ContainedPathError("Refusing to write onto a symbolic link.");
        }
      }
      return resolved;
    }
    const next = dirname(parent);
    const parentResolved = resolve(parent);
    if (
      next === parent ||
      (!isInsideRoot(rootReal, parentResolved) && parentResolved !== rootReal)
    ) {
      throw new ContainedPathError("Path must stay inside the workspace.");
    }
    parent = next;
  }
}

async function openNoFollow(
  path: string,
  flags: number,
  mode?: number
): Promise<Awaited<ReturnType<typeof open>>> {
  try {
    return mode === undefined ? await open(path, flags) : await open(path, flags, mode);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === "ELOOP") {
      throw new ContainedPathError("Path must stay inside the workspace.");
    }
    throw error;
  }
}

async function lstatRegularCandidate(path: string): Promise<Awaited<ReturnType<typeof lstat>>> {
  try {
    return await lstat(path);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === "ENOENT") {
      throw new ContainedPathError("Path must stay inside the workspace.");
    }
    throw error;
  }
}

async function lstatWriteCandidate(
  path: string
): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === "ENOENT") return null;
    throw error;
  }
}

async function openRegularFileNoFollow(path: string): Promise<Awaited<ReturnType<typeof open>>> {
  const before = await lstatRegularCandidate(path);
  if (!before.isFile()) {
    throw new ContainedPathError("Not a file.");
  }
  const handle = await openNoFollow(path, regularFileReadFlags());
  try {
    const after = await handle.stat();
    if (!after.isFile()) {
      throw new ContainedPathError("Not a file.");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function openRegularFileForWrite(
  path: string,
  mode: number
): Promise<Awaited<ReturnType<typeof open>>> {
  const before = await lstatWriteCandidate(path);
  if (before !== null && !before.isFile()) {
    throw new ContainedPathError("Not a file.");
  }
  const handle = await openNoFollow(path, regularFileWriteFlags(), mode);
  try {
    const after = await handle.stat();
    if (!after.isFile()) {
      throw new ContainedPathError("Not a file.");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readContainedUtf8File(root: string, relativePath: string): Promise<string> {
  const real = await resolveContainedExistingPath(root, relativePath);
  const handle = await openRegularFileNoFollow(real);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export async function statContainedExistingPath(
  root: string,
  relativePath: string
): Promise<{ readonly size: number; readonly isFile: boolean }> {
  const real = await resolveContainedExistingPath(root, relativePath);
  const before = await lstatRegularCandidate(real);
  if (!before.isFile()) {
    return { size: Number(before.size), isFile: false };
  }
  const handle = await openRegularFileNoFollow(real);
  try {
    const info = await handle.stat();
    return { size: info.size, isFile: info.isFile() };
  } finally {
    await handle.close();
  }
}

export async function writeContainedUtf8File(
  root: string,
  relativePath: string,
  content: string
): Promise<void> {
  const target = await resolveContainedWritePath(root, relativePath);
  await mkdir(dirname(target), { recursive: true });
  const afterMkdir = await resolveContainedWritePath(root, relativePath);
  const handle = await openRegularFileForWrite(afterMkdir, 0o644);
  try {
    await handle.truncate(0);
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

export async function listContainedWorkspaceFiles(
  root: string,
  options?: { readonly skipNames?: readonly string[]; readonly limit?: number }
): Promise<readonly string[]> {
  const rootReal = await realRoot(root);
  const skip = new Set(options?.skipNames ?? []);
  const limit = options?.limit ?? Number.POSITIVE_INFINITY;
  const found: string[] = [];

  async function walk(dir: string): Promise<void> {
    if (found.length >= limit) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (found.length >= limit) return;
      if (skip.has(entry.name)) continue;
      const abs = join(dir, entry.name);
      const rel = relative(rootReal, abs).split(sep).join("/");
      if (!rel || rel.startsWith("..")) continue;
      if (entry.isSymbolicLink()) {
        found.push(rel);
        continue;
      }
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) found.push(rel);
    }
  }

  await walk(rootReal);
  return found.sort();
}

export type ContainedWorkspaceListing = {
  readonly dir: string;
  readonly query: string;
  readonly directories: readonly string[];
  readonly paths: readonly string[];
  readonly truncated: boolean;
  readonly totalSeen: number;
};

const DEFAULT_BROWSE_LIMIT = 200;
const DEFAULT_MAX_WALK_ENTRIES = 50_000;

/**
 * Browse or search files inside `root`, one folder (`dir`) at a time or across
 * its subtree, returning explicit truncation and count metadata so callers
 * never suffer a silent cutoff.
 */
export async function browseContainedWorkspaceFiles(
  root: string,
  options?: {
    readonly dir?: string;
    readonly query?: string;
    readonly skipNames?: readonly string[];
    readonly limit?: number;
    readonly maxWalkEntries?: number;
  }
): Promise<ContainedWorkspaceListing> {
  const rootReal = await realRoot(root);
  const skip = new Set(options?.skipNames ?? []);
  const limit =
    options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_BROWSE_LIMIT;
  const maxWalkEntries =
    options?.maxWalkEntries !== undefined &&
    Number.isFinite(options.maxWalkEntries) &&
    options.maxWalkEntries > 0
      ? Math.floor(options.maxWalkEntries)
      : DEFAULT_MAX_WALK_ENTRIES;

  const rawDir = options?.dir?.trim() ?? "";
  let startDir = rootReal;
  let normalizedDir = "";
  if (rawDir && rawDir !== ".") {
    startDir = await resolveContainedExistingPath(root, rawDir);
    const info = await stat(startDir);
    if (!info.isDirectory()) {
      throw new ContainedPathError("Not a directory.");
    }
    normalizedDir = relative(rootReal, startDir).split(sep).join("/");
  }

  const query = options?.query?.trim() ?? "";
  const queryLower = query.toLowerCase();

  // When not searching, list ONLY this folder's direct subdirectories and direct files
  // (non-recursive) so large subdirectories never hide top-level sibling files.
  if (!queryLower) {
    const entries = await readdir(startDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const allDirs: string[] = [];
    const allFiles: string[] = [];
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const abs = join(startDir, entry.name);
      const rel = relative(rootReal, abs).split(sep).join("/");
      if (!rel || rel.startsWith("..")) continue;
      if (entry.isSymbolicLink()) {
        allFiles.push(rel);
      } else if (entry.isDirectory()) {
        allDirs.push(rel);
      } else if (entry.isFile()) {
        allFiles.push(rel);
      }
    }
    const totalSeen = allDirs.length + allFiles.length;
    const truncated = totalSeen > limit;
    const directories = allDirs.slice(0, limit);
    const fileBudget = Math.max(0, limit - directories.length);
    const paths = allFiles.slice(0, fileBudget);
    return {
      dir: normalizedDir,
      query,
      directories,
      paths,
      truncated,
      totalSeen,
    };
  }

  const paths: string[] = [];
  let truncated = false;
  let totalSeen = 0;
  let walkedEntries = 0;

  async function walk(dir: string): Promise<void> {
    if (walkedEntries >= maxWalkEntries) {
      truncated = true;
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      walkedEntries += 1;
      if (walkedEntries > maxWalkEntries) {
        truncated = true;
        return;
      }
      const abs = join(dir, entry.name);
      const rel = relative(rootReal, abs).split(sep).join("/");
      if (!rel || rel.startsWith("..")) continue;
      if (entry.isSymbolicLink()) {
        if (rel.toLowerCase().includes(queryLower)) {
          totalSeen += 1;
          if (paths.length < limit) paths.push(rel);
          else truncated = true;
        }
        continue;
      }
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile()) {
        if (rel.toLowerCase().includes(queryLower)) {
          totalSeen += 1;
          if (paths.length < limit) paths.push(rel);
          else truncated = true;
        }
      }
    }
  }

  await walk(startDir);
  return {
    dir: normalizedDir,
    query,
    directories: [],
    paths,
    truncated,
    totalSeen,
  };
}
