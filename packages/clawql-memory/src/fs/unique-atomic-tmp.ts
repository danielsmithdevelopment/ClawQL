/**
 * Sibling temp path for write-then-rename. Pid plus random bytes so two
 * concurrent writers in the same process never share a temp name.
 */

import { randomBytes } from "node:crypto";

export function uniqueAtomicTmpPath(absPath: string): string {
  return `${absPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
}
