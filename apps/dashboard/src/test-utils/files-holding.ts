/**
 * Searches a store on disk while the console may still be writing to it.
 * No alias imports: Playwright helpers load this file too.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export type TreeFile = { readonly path: string; readonly bytes: Buffer };

/**
 * A lock or temporary file can go between the listing and the read. Any other error must
 * fail the test: an unread file would make "nothing is left" pass without looking.
 */
function nullWhenGone(cause: NodeJS.ErrnoException): null {
  if (cause.code === "ENOENT") return null;
  throw cause;
}

/** Every file under `dir`, with its bytes. Empty when `dir` does not exist. */
export async function readTree(dir: string): Promise<readonly TreeFile[]> {
  // Not `recursive: true`: one folder that goes mid-walk would fail the whole listing.
  const entries = (await readdir(dir, { withFileTypes: true }).catch(nullWhenGone)) ?? [];
  const found = await Promise.all(
    entries.map(async (entry): Promise<readonly TreeFile[]> => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return readTree(path);
      if (!entry.isFile()) return [];
      const bytes = await readFile(path).catch(nullWhenGone);
      return bytes ? [{ path, bytes }] : [];
    })
  );
  return found.flat();
}

/** Paths under `dir` whose name or bytes hold the text. */
export async function filesHolding(dir: string, text: string): Promise<string[]> {
  return (await readTree(dir))
    .filter((file) => file.path.includes(text) || file.bytes.includes(text))
    .map((file) => file.path);
}
