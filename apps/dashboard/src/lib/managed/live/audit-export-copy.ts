/**
 * Customer-visible copy for console audit chain export (coming soon).
 * Kept free of Effect / server imports so client components can share it.
 */

/** Match org-export / org-delete fresh sign-in window once export ships. */
export const AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS = 300;

/** Planned caps once export ships (documented for customers / future route). */
export const AUDIT_EXPORT_MAX_ENTRIES = 50_000;
export const AUDIT_EXPORT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB

export const AUDIT_EXPORT_COMING_SOON_CODE = "coming_soon" as const;

export const AUDIT_EXPORT_COMING_SOON_DETAIL =
  "Verifiable audit chain export (JSONL or CSV with each entry's hash and previous hash) is coming soon. It is not available as a console download yet.";

/** Customer-visible DisabledAction / title copy on the Audit page. */
export const AUDIT_EXPORT_DISABLED_REASON =
  "Coming soon — verifiable chain export with each entry's hash and previous hash is not available as a console download yet";
