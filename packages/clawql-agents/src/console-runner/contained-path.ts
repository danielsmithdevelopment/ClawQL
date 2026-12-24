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
