/**
 * SHA-256 content digest for native-archive integrity.
 * This hashes document bytes, not a password.
 */

import { createHash } from "node:crypto";

export function documentContentSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
