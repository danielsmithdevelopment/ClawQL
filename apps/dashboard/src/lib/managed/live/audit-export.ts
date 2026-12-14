/**
 * Managed console audit chain export — not shipped yet.
 *
 * A solid export must read the durable WORM trail with each entry's hash and
 * previous hash (JSONL and/or CSV), under the same gates as org data export
 * (billing admin, fresh sign-in, rate limit, audited, Cache-Control: no-store,
 * date-range + size caps). The console audit feed alone lacks those hashes and
 * must not be sold as a verifiable chain download.
 *
 * Until that path exists, every download request fails closed with 501.
 */
import { Effect } from "effect";

export {
  AUDIT_EXPORT_COMING_SOON_CODE,
  AUDIT_EXPORT_COMING_SOON_DETAIL,
  AUDIT_EXPORT_DISABLED_REASON,
  AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS,
  AUDIT_EXPORT_MAX_BYTES,
  AUDIT_EXPORT_MAX_ENTRIES,
} from "./audit-export-copy";

import {
  AUDIT_EXPORT_COMING_SOON_CODE,
  AUDIT_EXPORT_COMING_SOON_DETAIL,
} from "./audit-export-copy";

export class AuditExportError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "AuditExportError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Fail closed: never emit a download body for console audit chain export.
 */
export const refuseAuditExportEffect = (): Effect.Effect<never, AuditExportError> =>
  Effect.fail(
    new AuditExportError(
      AUDIT_EXPORT_COMING_SOON_DETAIL,
      501,
      AUDIT_EXPORT_COMING_SOON_CODE,
    ),
  );
