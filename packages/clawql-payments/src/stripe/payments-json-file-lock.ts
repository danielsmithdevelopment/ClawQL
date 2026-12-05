/**
 * Exclusive lock for JSON intent stores under $CLAWQL_HOME/Payments.
 * Open `path.lock` with `wx` so load→merge→save cannot interleave across processes.
 */

import { mkdir, open, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const LOCK_TIMEOUT_MS = 5_000;

export async function withPaymentsJsonFileLock<A>(path: string, fn: () => Promise<A>): Promise<A> {
  const lockPath = `${path}.lock`;
  await mkdir(dirname(lockPath), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      const fh = await open(lockPath, "wx");
      try {
        await fh.writeFile(`${process.pid}\n`);
        return await fn();
      } finally {
        await fh.close();
        try {
          await unlink(lockPath);
        } catch {
          /* ignore */
        }
      }
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error(`payments JSON lock timeout: ${path}`, { cause: e });
      }
      await new Promise((r) => setTimeout(r, 2 + Math.floor(Math.random() * 18)));
    }
  }
}
