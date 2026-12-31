/**
 * Customer-visible copy and limits for console audit chain export (T35-5).
 * Kept free of Effect / server imports so client components can share it.
 */

/** Match org-export / org-delete fresh sign-in window (5 minutes). */
export const AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS = 300;

/** Tool calls make up most of a busy company's log. The page lists this many of the newest. */
export const AUDIT_PAGE_TOOL_ENTRIES = 500;

/** A longer log is exported in parts of this many entries. */
export const AUDIT_EXPORT_PART_ENTRIES = 20_000;
/** Response header with the number of parts. */
export const AUDIT_EXPORT_PARTS_HEADER = "x-audit-export-parts";
export const AUDIT_EXPORT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB

/**
 * Exact pre-deletion confirmation wording (approved Dec 26; marked for legal review).
 */
export const ORG_DELETE_AUDIT_RETENTION_NOTICE =
  "We keep a record that actions took place and when. The names, emails, file names and details in it become permanently unreadable. Copies in backups expire within 35 days.";
