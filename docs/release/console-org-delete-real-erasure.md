# Console org delete → real erasure (go-live)

**Scope:** Wire Settings → `POST /org/delete` to `clawql-payments` account-deletion job with server-side WebAuthn (`cursor/org-delete-real-erasure-f7e8`).

## Behavior

1. **Fresh sign-in** (default 5 minutes / `CLAWQL_ACCOUNT_DELETE_MAX_AUTH_AGE_SECONDS`) before the passkey challenge.
2. **`delete_challenge`** then WebAuthn assertion verified with `@simplewebauthn/server` via `approve-webauthn` store. Client `pinVerified` is ignored.
3. **Job:** `AccountDeletionService.deleteAccount` — keys → org → Stripe → vault → Supabase.
4. **Audit:** `Deletion requested` when the job starts; `Deletion complete` + `deletionCertificate` only when `status === completed` and WORM is written. Incomplete jobs stay resumable without a certificate.

## Privacy copy

`/privacy-policy` and `/data-handling` describe self-serve console erasure and support-assisted deletion via `hello@clawql.com`. The **5 business days** acknowledgment target from prior go-live copy is labeled **pending Human confirmation** (aspirational; not measured; not a contractual SLA). Managed region, audit retention, and transactional email provider are labeled **not configured / pre-GA** — no invented SLAs.

## Follow-ups (landed)

- Org delete unlinks `orgId` from **all** identities that list it (`removeOrgIdFromAll`).
- Account delete refuses when the user is in `billingAdminTenantIds` but has no `members[]` row.
- Job / API field rename: `vaultNotesErased` → `orgHomesErased` (legacy JSON migrated on load).

## Human follow-up

- Confirm whether **5 business days** should become a public acknowledgment commitment (no measured deletion turnaround was found in-repo; the phrase appears elsewhere for SoD review windows). Until confirmed, public pages must keep the pending-Human label — do not invent counsel answers.
- Confirm ops runbook for incomplete/resumable jobs (`POST /payments/account/delete/resume`).
- Publish managed region, audit retention window, and transactional email provider when configured (replace not-configured / pre-GA labels).
