/**
 * Payments JSON store lock — thin alias over clawql-core `withWxFileLock`
 * (stale-lock recovery + mkdir before wx).
 */

import { withWxFileLock, type WxFileLockOptions } from "clawql-core";

export type { WxFileLockOptions };

export async function withPaymentsJsonFileLock<A>(
  path: string,
  fn: () => Promise<A>,
  opts?: WxFileLockOptions
): Promise<A> {
  return withWxFileLock(path, fn, { label: path, ...opts });
}
