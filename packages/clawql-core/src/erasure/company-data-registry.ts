/**
 * Canonical per-company data store registry (T35-2).
 *
 * Single source of truth for every place company data lives across:
 *   - Dedicated Postgres and edge database tables
 *   - `clawql_state` org-scoped JSON prefixes (`orgs/<orgId>/...`)
 *   - `clawql_state` system-scoped (`org_id IS NULL`) and out-of-org-home stores
 *   - Disk-only filesystem, binary, secret, and local SQLite/DuckDB stores
 *   - Object storage (S3/R2), HashiCorp Vault, backups, and erasure tombstones
 *   - External third-party providers (Stripe, Supabase Auth, OAuth, GitHub, email)
 *   - NATS JetStream (`CLAWQL_EVENTS`), paired customer computers, browser client
 *     storage, server telemetry (logs/traces/errors), and ephemeral Docling `/tmp`
 *
 * Export, company deletion, member removal, note erasure, and
 * `docs/privacy/company-data-inventory.md` all derive from this registry.
 */

import { Context, Layer } from "effect";

import {
  CLAWQL_AUDIT_CHAIN_TABLE,
  CLAWQL_DOCUMENT_JOBS_TABLE,
  CLAWQL_DOCUMENT_STAGING_TABLE,
  CLAWQL_ERASURE_TOMBSTONES_TABLE,
  CLAWQL_RATE_LIMITS_TABLE,
  CLAWQL_STATE_TABLE,
} from "../utils/postgres-json-state.js";

export const COMPANY_DATA_REGISTRY_VERSION = "1.0.0" as const;

export type CompanyDataStorageKind =
  | "postgres_table"
  | "clawql_state_org"
  | "clawql_state_system"
  | "filesystem"
  | "object_store"
  | "vault"
  | "external"
  | "nats"
  | "customer_computer"
  | "browser"
  | "telemetry"
  | "ephemeral_processor";

export type CompanyDataCategory =
  | "postgres_core"
  | "postgres_derived"
  | "agent_chat"
  | "documents_and_memory"
  | "auth_and_security"
  | "connections_and_secrets"
  | "billing_and_payments"
  | "settings_and_config"
  | "audit_and_compliance"
  | "backups_and_tombstones"
  | "messaging_and_sync"
  | "customer_computer"
  | "browser_client"
  | "telemetry_and_comms"
  | "ephemeral_processing"
  | "external_providers";

export type CompanyDataExportPolicy =
  "allow" | "allow_cleaned" | "never_export" | "separate_audit_export";

export function isCompanyDataExportablePolicy(policy: CompanyDataExportPolicy): boolean {
  return policy === "allow" || policy === "allow_cleaned";
}

export type CompanyDataPrivateVisibility =
  "org_shared" | "t43_note_visibility" | "owner_only" | "not_applicable";

export type CompanyDataRetentionCode =
  | "until_org_delete"
  | "until_note_erasure"
  | "7d_failed_staging"
  | "24h_ttl"
  | "30s_ttl"
  | "5m_ttl"
  | "short_ttl_rate_limit"
  | "until_consumed_or_ttl"
  | "35d_object_lock_backup"
  | "14d_pitr"
  | "7d_nats_stream"
  | "30d_soft_deleted_thread"
  | "12m_ttl"
  | "pending_legal_audit_retention"
  | "statutory_financial_retention"
  | "until_backup_window_expires"
  | "per_request_ephemeral"
  | "platform_log_retention"
  | "email_provider_retention"
  | "browser_managed"
  | "customer_device_managed"
  | "external_provider_managed";

export type CompanyDataOrgDeleteAction =
  | "delete"
  | "scrub_org_entries"
  | "crypto_shred_key"
  | "kept_with_disclosure"
  | "immutable_tombstone_replay"
  | "send_runner_command"
  | "client_managed";

export type CompanyDataMemberRemovalAction =
  | "detach_membership"
  | "revoke_member_credentials"
  | "delete_or_transfer_private_items"
  | "preserve_company_data"
  | "preserve_audit_history"
  | "client_managed"
  | "not_applicable";

export type CompanyDataNoteErasureAction =
  | "delete_note_and_artifacts"
  | "scrub_catalog_or_index"
  | "mark_erased_and_gc_unreferenced"
  | "delete_jobs_and_staging"
  | "destroy_crypto_shred_key"
  | "record_tombstone_or_deny"
  | "append_opaque_audit"
  | "immutable_tombstone_replay"
  | "not_applicable";

export type CompanyDataMemberRemovalPolicy = {
  readonly action: CompanyDataMemberRemovalAction;
  readonly detail: string;
};

export type CompanyDataNoteErasurePolicy = {
  readonly action: CompanyDataNoteErasureAction;
  readonly detail: string;
};

export type CompanyDataStoreEntry = {
  readonly id: string;
  readonly name: string;
  readonly category: CompanyDataCategory;
  readonly storageKind: CompanyDataStorageKind;
  readonly location: string;
  /** Postgres tables represented by this entry (checked by integrity tests). */
  readonly postgresTables?: readonly string[];
  /** Local SQLite / DuckDB tables represented by this entry (checked by repo-wide table gate). */
  readonly sqliteTables?: readonly string[];
  /** Per-org HashiCorp Vault KV v2 secret names under `secret/data/clawql/orgs/<orgId>/<name>`. */
  readonly vaultSecretNames?: readonly string[];
  /** Exact relative paths (org-relative or home-relative) covered by this entry. */
  readonly statePaths?: readonly string[];
  /** Regex patterns matching relative paths (org-relative or home-relative) covered by this entry. */
  readonly statePathRegexes?: readonly RegExp[];
  /** Org-relative prefixes advertised by `getExportAllowedStatePrefixes()` when `exportPolicy === "allow"`. */
  readonly exportAllowedPrefixes?: readonly string[];
  readonly exportPolicy: CompanyDataExportPolicy;
  readonly privateVisibility: CompanyDataPrivateVisibility;
  readonly retention: CompanyDataRetentionCode;
  readonly retentionDescription: string;
  readonly onOrgDelete: CompanyDataOrgDeleteAction;
  /** Required whenever `onOrgDelete` is `"kept_with_disclosure"` or `"immutable_tombstone_replay"`. */
  readonly keptReason?: string;
  readonly onMemberRemoval: CompanyDataMemberRemovalPolicy;
  readonly onNoteErasure: CompanyDataNoteErasurePolicy;
  /** True iff this store holds customer document, note, or conversation body text. */
  readonly containsDocText: boolean;
  /** True if this store holds personal identifiers/data or document text. */
  readonly containsPersonalOrDocText: boolean;
  /** Optional clarification on personal data handling (e.g. T35-5 audit personal-detail crypto-shredding). */
  readonly personalDataNote?: string;
};

const PRESERVE_COMPANY_DEFAULT: CompanyDataMemberRemovalPolicy = {
  action: "preserve_company_data",
  detail: "Preserved as company data when one member is removed.",
};

const PRESERVE_AUDIT_DEFAULT: CompanyDataMemberRemovalPolicy = {
  action: "preserve_audit_history",
  detail: "Company audit history is preserved when one member is removed.",
};

const NOT_APPLICABLE_MEMBER: CompanyDataMemberRemovalPolicy = {
  action: "not_applicable",
  detail: "No per-member action required on single-member removal.",
};

const NOT_APPLICABLE_NOTE: CompanyDataNoteErasurePolicy = {
  action: "not_applicable",
  detail: "Not affected by single-note erasure.",
};

export const COMPANY_DATA_REGISTRY: readonly CompanyDataStoreEntry[] = [
  // =========================================================================
  // 1. Dedicated Postgres & Edge Database Tables
  // =========================================================================
  {
    id: "pg.clawql_state",
    name: "Postgres JSON state table",
    category: "postgres_core",
    storageKind: "postgres_table",
    location: `public.${CLAWQL_STATE_TABLE} (org-scoped rows org_id = <orgId> and system rows org_id IS NULL)`,
    postgresTables: [CLAWQL_STATE_TABLE],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Retained until organization deletion or per-prefix TTL expiry; individual prefixes are governed by their own registry entries.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: {
      action: "scrub_catalog_or_index",
      detail:
        "Updates org-scoped upload/erasure JSON rows (Auth/memory-uploads.json, Auth/memory-erasure.json, .clawql/erasure-*) via per-prefix handlers.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "pg.clawql_audit_chain",
    name: "Console hash-chained audit trail",
    category: "audit_and_compliance",
    storageKind: "postgres_table",
    location: `public.${CLAWQL_AUDIT_CHAIN_TABLE}`,
    postgresTables: [CLAWQL_AUDIT_CHAIN_TABLE],
    exportPolicy: "separate_audit_export",
    privateVisibility: "org_shared",
    retention: "pending_legal_audit_retention",
    retentionDescription:
      "Append-only (UPDATE/DELETE blocked by database triggers); names, emails, filenames, and free-text details are AES-256-GCM encrypted with the per-company HashiCorp Vault audit key and become permanently unreadable when that key is destroyed on organization deletion.",
    onOrgDelete: "crypto_shred_key",
    keptReason:
      "Append-only security and compliance audit trail (UPDATE/DELETE blocked by database triggers). Readable metadata keeps timestamps, fixed action names, and hash links; names, emails, filenames, and details are encrypted with the per-company Vault key and become permanently unreadable when the key is destroyed.",
    onMemberRemoval: PRESERVE_AUDIT_DEFAULT,
    onNoteErasure: {
      action: "append_opaque_audit",
      detail:
        'Append-only; references documents by opaque noteId/pathId inside encrypted details so erased documents display as "Deleted document" without mutating prior rows.',
    },
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "Names, emails, filenames, and free-text details are encrypted per organization with the Vault audit key (cryptoVersion v1) and permanently crypto-shredded on org deletion; no document text is ever stored.",
  },
  {
    id: "pg.clawql_rate_limits",
    name: "Shared console rate-limit counters",
    category: "postgres_core",
    storageKind: "postgres_table",
    location: `public.${CLAWQL_RATE_LIMITS_TABLE}`,
    postgresTables: [CLAWQL_RATE_LIMITS_TABLE],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "short_ttl_rate_limit",
    retentionDescription:
      "Short-lived rate-limit and failed-login windows (1 minute for route budgets; up to 15 minutes for failed sign-in counters), pruned automatically by expires_at_ms.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "Every console, webhook, and failed sign-in bucket key is a keyed HMAC-SHA256 digest. No plaintext email, IP address, user id, or runner token is stored.",
  },
  {
    id: "pg.clawql_erasure_tombstones",
    name: "Postgres erasure tombstones table",
    category: "backups_and_tombstones",
    storageKind: "postgres_table",
    location: `public.${CLAWQL_ERASURE_TOMBSTONES_TABLE}`,
    postgresTables: [CLAWQL_ERASURE_TOMBSTONES_TABLE],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_backup_window_expires",
    retentionDescription:
      "Retained past the 35-day backup retention and 14-day PITR windows so restored backups replay erasures; pruned once older than all active backups.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Deletion tombstones are retained across the 35-day backup window so deleted organizations and notes cannot resurrect after a disaster-recovery restore. Contains no document text.",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: {
      action: "record_tombstone_or_deny",
      detail:
        "Upserts a durable note erasure tombstone before deleting the note so post-restore replay keeps the note erased.",
    },
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "Stores organization IDs, opaque path IDs, deletion references, and timestamps; never stores document bodies.",
  },
  {
    id: "pg.clawql_document_jobs",
    name: "Postgres document conversion job queue",
    category: "documents_and_memory",
    storageKind: "postgres_table",
    location: `public.${CLAWQL_DOCUMENT_JOBS_TABLE}`,
    postgresTables: [CLAWQL_DOCUMENT_JOBS_TABLE],
    exportAllowedPrefixes: ["Auth/document-jobs/"],
    exportPolicy: "allow_cleaned",
    privateVisibility: "t43_note_visibility",
    retention: "7d_failed_staging",
    retentionDescription:
      "Active and completed job metadata kept until deletion; failed-job batchProgress and staging references are pruned after 7 days. Exported only via sanitizeDocumentJobForApi (zero batchProgress, staging paths, or lease metadata; T43-filtered).",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Private document jobs owned by the removed member follow the admin's private-item delete or transfer choice; shared org jobs stay with the company.",
    },
    onNoteErasure: {
      action: "delete_jobs_and_staging",
      detail:
        "Deletes matching document conversion job rows for the erased note/document and clears partial extracted page progress.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "pg.clawql_document_staging",
    name: "Postgres staged document bytes and batch page images",
    category: "documents_and_memory",
    storageKind: "postgres_table",
    location: `public.${CLAWQL_DOCUMENT_STAGING_TABLE} (keyed by <jobId> and <jobId>:page:<N>)`,
    postgresTables: [CLAWQL_DOCUMENT_STAGING_TABLE],
    exportPolicy: "never_export",
    privateVisibility: "t43_note_visibility",
    retention: "7d_failed_staging",
    retentionDescription:
      "Deleted immediately on job completion or cancellation; failed-job staged upload bytes and page PNGs expire after 7 days.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Staged uploads belonging to the removed member's private jobs are removed or transferred with their private items.",
    },
    onNoteErasure: {
      action: "delete_jobs_and_staging",
      detail:
        "Deletes staged original bytes (<jobId>) and staged per-batch scan PNG rows (<jobId>:page:<N>) for the erased document.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "pg.clawql_preview_frames",
    name: "Ephemeral hosted preview browser frames (UNLOGGED)",
    category: "agent_chat",
    storageKind: "postgres_table",
    location: "public.clawql_preview_frames (UNLOGGED; excluded from pg_dump backup data)",
    postgresTables: ["clawql_preview_frames"],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "30s_ttl",
    retentionDescription:
      "30-second TTL, deleted immediately on preview or thread close, truncated automatically on crash (UNLOGGED), and excluded from daily backups and Postgres WAL/PITR.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Active preview sessions for the removed member terminate on session/runner revocation and frames expire within 30 seconds.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "pg.gateway_worm",
    name: "Gateway WORM audit tables",
    category: "audit_and_compliance",
    storageKind: "postgres_table",
    location: "public.worm_entries, public.worm_outbox, public.worm_merkle_roots",
    postgresTables: ["worm_entries", "worm_outbox", "worm_merkle_roots"],
    exportPolicy: "separate_audit_export",
    privateVisibility: "org_shared",
    retention: "pending_legal_audit_retention",
    retentionDescription:
      "Append-only WORM entries (UPDATE/DELETE blocked by triggers); sensitive metadata is AES-256-GCM encrypted with the per-company Vault audit key and becomes permanently unreadable when that key is destroyed; worm_outbox clears after remote Object-Lock replication.",
    onOrgDelete: "crypto_shred_key",
    keptReason:
      "Append-only gateway WORM audit log retained for cryptographic chain verification. Names, emails, filenames, and free-text details are encrypted with the per-company Vault key and become permanently unreadable when the key is destroyed.",
    onMemberRemoval: PRESERVE_AUDIT_DEFAULT,
    onNoteErasure: {
      action: "append_opaque_audit",
      detail:
        "Appends opaque MEMORY_RETRACTED WORM record (pathId + contentHash only); never mutates existing WORM rows.",
    },
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "Sensitive metadata in WORM entries is encrypted per organization with the Vault audit key (cryptoVersion v1) and permanently crypto-shredded on org deletion; no document text is stored.",
  },
  {
    id: "pg.payments_audit_worm",
    name: "Payments WORM audit tables",
    category: "audit_and_compliance",
    storageKind: "postgres_table",
    location: "public.clawql_payments_audit, public.clawql_payments_audit_meta",
    postgresTables: ["clawql_payments_audit", "clawql_payments_audit_meta"],
    exportPolicy: "separate_audit_export",
    privateVisibility: "org_shared",
    retention: "statutory_financial_retention",
    retentionDescription:
      "Append-only financial and billing audit ledger retained for statutory tax and accounting periods; records opaque ACCOUNT_DELETED certificates.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Append-only financial and billing audit log (including the opaque ACCOUNT_DELETED completion certificate) retained for statutory accounting and tax compliance. Contains no document text.",
    onMemberRemoval: PRESERVE_AUDIT_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
    personalDataNote:
      "ACCOUNT_DELETED entries record only opaque deletion job IDs and counts with no user or organization PII.",
  },
  {
    id: "pg.pending_executions",
    name: "Parked high-impact API executions",
    category: "postgres_derived",
    storageKind: "postgres_table",
    location: "public.pending_executions (Postgres or SQLite backend)",
    postgresTables: ["pending_executions"],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_consumed_or_ttl",
    retentionDescription: "Expires automatically at expires_at or once consumed/rejected.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Parked executions initiated by a removed member cannot complete once their credentials and sessions are revoked.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "pg.memory_pgvector",
    name: "Postgres hybrid memory vector & Merkle indexes",
    category: "postgres_derived",
    storageKind: "postgres_table",
    location:
      "public.clawql_memory_chunk_vector, public.clawql_cuckoo_chunk_membership, public.clawql_vault_merkle",
    postgresTables: [
      "clawql_pg_schema_migrations",
      "clawql_memory_chunk_vector",
      "clawql_cuckoo_chunk_membership",
      "clawql_vault_merkle",
    ],
    exportPolicy: "never_export",
    privateVisibility: "t43_note_visibility",
    retention: "until_org_delete",
    retentionDescription:
      "Derived search/embedding index rebuildable from Markdown notes; deleted on note erasure or organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Vectors for a removed member's private notes are purged if deleted, or kept if transferred; shared org note vectors remain.",
    },
    onNoteErasure: {
      action: "scrub_catalog_or_index",
      detail: "Deletes chunk plaintext and embedding rows by vault document path.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "pg.inference_store",
    name: "Inference call telemetry and semantic cache tables",
    category: "postgres_derived",
    storageKind: "postgres_table",
    location: "public.clawql_inference_calls, public.clawql_inference_semantic_cache",
    postgresTables: [
      "clawql_inference_schema_migrations",
      "clawql_inference_calls",
      "clawql_inference_semantic_cache",
    ],
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Semantic cache entries expire at expires_at; inference call records are purged on organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "pg.ouroboros_events",
    name: "Ouroboros event log table",
    category: "postgres_derived",
    storageKind: "postgres_table",
    location: "public.clawql_ouroboros_events (opt-in subsystem)",
    postgresTables: ["clawql_ouroboros_events"],
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription: "Retained until organization deletion when Ouroboros tools are enabled.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "edge.cloudflare_d1",
    name: "Cloudflare D1 edge gateway tables",
    category: "postgres_derived",
    storageKind: "external",
    location: "Cloudflare D1 (tenants, audit_log, vault_index, demo_sessions)",
    postgresTables: ["tenants", "audit_log", "vault_index", "demo_sessions"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Edge gateway tenant index retained until organization deletion when Cloudflare edge gateway is deployed.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },

  // =========================================================================
  // 2. `clawql_state` Org-Scoped JSON Prefixes (`orgs/<orgId>/...`)
  // =========================================================================
  {
    id: "state.org.agent_sessions",
    name: "Agent Chat thread index and session journals",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location:
      "orgs/<orgId>/Dashboard/agent-sessions.json & Dashboard/agent-sessions/<sessionId>.json",
    statePaths: ["Dashboard/agent-sessions.json"],
    statePathRegexes: [/^Dashboard\/agent-sessions\/[^/]+\.json$/],
    exportAllowedPrefixes: ["Dashboard/agent-sessions.json", "Dashboard/agent-sessions/"],
    exportPolicy: "allow",
    privateVisibility: "t43_note_visibility",
    retention: "30d_soft_deleted_thread",
    retentionDescription:
      "Active threads retained until deleted or org deletion; soft-deleted threads expire after 30 days (hard-deleted immediately on org deletion).",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Threads that used a removed member's private notes follow their private-item disposition; shared company threads stay with the org.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.agent_chat_private_threads",
    name: "Agent Chat private-thread visibility index",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-private-threads.json",
    statePaths: ["Dashboard/agent-chat-private-threads.json"],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription: "Internal T43 access-control map retained until organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail: "Updated alongside private-thread disposition when a member is removed.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.agent_chat_terminals",
    name: "Hosted terminal session metadata",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-terminals/<sessionId>.json",
    statePathRegexes: [/^Dashboard\/agent-chat-terminals\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Hard-deleted immediately when the parent thread is deleted or on organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Owner-only terminal access ends immediately on member removal; terminal metadata is deleted with member thread cleanup.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.agent_chat_terminal_chunks",
    name: "Hosted terminal encrypted PTY output chunks",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-terminal-chunks/<sessionId>/<ptyId>_<seq>.json",
    statePathRegexes: [/^Dashboard\/agent-chat-terminal-chunks\/[^/]+\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Bounded scrollback (512 chunks / 256 KiB); hard-deleted on thread delete or organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Owner-only terminal buffers cannot be accessed by others once the member is removed.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.agent_chat_terminal_cleanup",
    name: "Org-scoped terminal cleanup tombstones",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-terminal-cleanup/<sessionId>.json",
    statePathRegexes: [/^Dashboard\/agent-chat-terminal-cleanup\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "5m_ttl",
    retentionDescription:
      "Cleared once terminal chunk sweep completes; orphan markers on live threads expire after 5 minutes.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.agent_chat_previews",
    name: "Hosted preview browser approval and lifecycle state",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-previews/<sessionId>.json",
    statePathRegexes: [/^Dashboard\/agent-chat-previews\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Lightweight approval and open/closed state cleared on preview or thread close; never stores frames, cookies, or page HTML.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail: "Owner-only preview state ends immediately when the member's sessions are revoked.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.agent_chat_partials",
    name: "Agent Chat streaming partial reply buffers",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-partials/<sessionId>.json",
    statePathRegexes: [/^Dashboard\/agent-chat-partials\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "t43_note_visibility",
    retention: "until_org_delete",
    retentionDescription:
      "Ephemeral streaming assistant reply cache overwritten per turn and deleted on thread/org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail: "Partials for private threads follow the member's private-item disposition.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.agent_chat_cloud_turn",
    name: "Agent Chat in-flight cloud turn control signals",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-cloud-turn/<sessionId>.json",
    statePathRegexes: [/^Dashboard\/agent-chat-cloud-turn\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_consumed_or_ttl",
    retentionDescription:
      "Transient runtime turn-control signal deleted on completion or org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.mcp_sessions",
    name: "Open MCP sessions shared by the gateways",
    category: "auth_and_security",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/mcp-sessions.json",
    statePathRegexes: [/^Dashboard\/mcp-sessions\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_consumed_or_ttl",
    retentionDescription:
      "Hashes of the session id and its owner, the session's data labels and its last use. Dropped when the client closes the session, and on the next write after the idle limit (30 minutes by default).",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail: "The removed member's API keys are revoked, so their sessions can no longer be used.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.agent_chat_control_results",
    name: "Encrypted single-read runner control results",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-control-results/<requestId>.json",
    statePathRegexes: [/^Dashboard\/agent-chat-control-results\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "5m_ttl",
    retentionDescription:
      "Deleted on first read (takeJsonObjectFile); unread encrypted RPC payloads expire after 5 minutes.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.runner_channel",
    name: "Console-to-runner command queue and event cursors",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/runner-channel/<runnerId>/(commands|events-cursor).json",
    statePathRegexes: [/^Dashboard\/runner-channel\/[^/]+\/(commands|events-cursor)\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_consumed_or_ttl",
    retentionDescription:
      "Transient command queue swept on expiry and deleted immediately on runner revocation or organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Pending commands for the removed member's paired computers stop on runner revocation.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.runners",
    name: "Paired runner devices and pairing credentials",
    category: "auth_and_security",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/runners.json & Dashboard/agent-chat-runners.json",
    statePaths: ["Dashboard/runners.json", "Dashboard/agent-chat-runners.json"],
    exportAllowedPrefixes: ["Dashboard/runners.json", "Dashboard/agent-chat-runners.json"],
    exportPolicy: "allow_cleaned",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Retained until runner revocation or organization deletion; exported only as non-secret computer labels and capabilities with secretHash, salt, tokenHash, code, codeHash, and pairingCodes stripped.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Revokes all paired computers owned by the removed member so they can no longer authenticate or poll commands.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.agent_chat_guest_links",
    name: "Agent Chat read-only guest share links",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-guest-links.json",
    statePaths: ["Dashboard/agent-chat-guest-links.json"],
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Retained until link expiry, revocation, or organization deletion; contains share token material.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.agent_chat_browser_local_handoffs",
    name: "Browser-local coding-agent handoff tokens",
    category: "agent_chat",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/agent-chat-browser-local-handoffs.json",
    statePaths: ["Dashboard/agent-chat-browser-local-handoffs.json"],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_consumed_or_ttl",
    retentionDescription: "Transient handoff state cleared on expiry or organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Pending browser-local handoffs for the removed member cannot be completed after removal.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.org_exports",
    name: "Background company and member export job records",
    category: "settings_and_config",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/org-exports/<exportId>.json",
    statePathRegexes: [/^Dashboard\/org-exports\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "24h_ttl",
    retentionDescription:
      "Export download links expire after 24 hours (swept hourly across all companies); tombstones pruned automatically and wiped on org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Removed member can no longer authenticate to download pending exports; expired export jobs are cleaned up automatically.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.dashboard_settings_and_policy",
    name: "Organization console settings, data policy, limits, models, and usage",
    category: "settings_and_config",
    storageKind: "clawql_state_org",
    location:
      "orgs/<orgId>/Dashboard/(settings|data-policy|usage-limits|agent-chat-usage|agent-models|local-inference).json",
    statePaths: [
      "Dashboard/settings.json",
      "Dashboard/data-policy.json",
      "Dashboard/usage-limits.json",
      "Dashboard/agent-chat-usage.json",
      "Dashboard/agent-models.json",
      "Dashboard/local-inference.json",
    ],
    exportAllowedPrefixes: [
      "Dashboard/settings.json",
      "Dashboard/data-policy.json",
      "Dashboard/usage-limits.json",
      "Dashboard/agent-chat-usage.json",
      "Dashboard/agent-models.json",
      "Dashboard/local-inference.json",
    ],
    exportPolicy: "allow",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Organization configuration and usage counters retained until organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.onboarding_dismissed",
    name: "First-run onboarding checklist dismissal state",
    category: "settings_and_config",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/onboarding-dismissed.json",
    statePaths: ["Dashboard/onboarding-dismissed.json"],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Per-user UI checklist dismissal timestamps retained until organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "preserve_company_data",
      detail:
        "Per-user dismissal map entries hold opaque user IDs and timestamps only; removed on organization deletion.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.chatgpt_settings",
    name: "Each person's settings for the ChatGPT app",
    category: "settings_and_config",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/chatgpt-settings.json",
    statePaths: ["Dashboard/chatgpt-settings.json"],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Display choices and an approval timeout per person, retained until organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "preserve_company_data",
      detail:
        "Entries hold an opaque user id and display choices only; removed on organization deletion.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.webauthn_and_passkey_recovery",
    name: "Passkey credentials and recovery records",
    category: "auth_and_security",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/(webauthn-credentials|passkey-recovery).json",
    statePaths: ["Dashboard/webauthn-credentials.json", "Dashboard/passkey-recovery.json"],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Authentication credentials and recovery hashes retained until revoked or organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Removed member's org-scoped passkey approvals are invalidated on membership removal.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.support_impersonation",
    name: "Support impersonation session records",
    category: "auth_and_security",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/support-impersonation.json",
    statePaths: ["Dashboard/support-impersonation.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Active/recent support impersonation tokens purged on organization deletion; permanent facts live in WORM audit.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.managed_audit_runtime",
    name: "Console audit feed runtime cache",
    category: "audit_and_compliance",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Dashboard/managed-audit-runtime.json",
    statePaths: ["Dashboard/managed-audit-runtime.json"],
    exportPolicy: "separate_audit_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Mutable console view cache deleted on organization deletion; immutable audit records live in clawql_audit_chain.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_AUDIT_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.legacy_chats",
    name: "Legacy local chat thread metadata",
    category: "agent_chat",
    storageKind: "filesystem",
    location: "orgs/<orgId>/Dashboard/chats/index.json & Dashboard/chats/threads/<id>/meta.json",
    statePaths: ["Dashboard/chats/index.json"],
    statePathRegexes: [/^Dashboard\/chats\/threads\/[^/]+\/meta\.json$/],
    exportAllowedPrefixes: ["Dashboard/chats/index.json", "Dashboard/chats/threads/"],
    exportPolicy: "allow",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription: "Retained until deleted or organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.connections_metadata",
    name: "Connected integration non-secret metadata",
    category: "connections_and_secrets",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Connections/(accounts|registry).json",
    statePaths: ["Connections/accounts.json", "Connections/registry.json"],
    exportAllowedPrefixes: ["Connections/accounts.json", "Connections/registry.json"],
    exportPolicy: "allow",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Non-secret provider labels, scopes, and lastFour metadata retained until disconnect or organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.connections_secrets_generation",
    name: "Connection secrets generation counter",
    category: "connections_and_secrets",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Connections/secrets-generation.json",
    statePaths: ["Connections/secrets-generation.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription: "Internal cache-invalidation counter deleted on organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.api_keys",
    name: "Issued API key store (hashes and salts)",
    category: "auth_and_security",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Auth/api-keys.json",
    statePaths: ["Auth/api-keys.json"],
    exportAllowedPrefixes: ["Auth/api-keys.json"],
    exportPolicy: "allow_cleaned",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Revoked and purged on organization deletion; exported only as sanitized key metadata (id, prefix, scopes, timestamps — secret, secretHash, and salt stripped).",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail: "Revokes all active issued API keys whose subjectId matches the removed member.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.memory_uploads",
    name: "Document upload catalog",
    category: "documents_and_memory",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Auth/memory-uploads.json",
    statePaths: ["Auth/memory-uploads.json"],
    exportAllowedPrefixes: ["Auth/memory-uploads.json"],
    exportPolicy: "allow",
    privateVisibility: "t43_note_visibility",
    retention: "until_org_delete",
    retentionDescription:
      "Retained until organization deletion; individual deleted uploads are marked erased: true and excluded from live exports.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Private upload rows owned by the removed member are deleted or transferred per admin choice; shared company uploads remain.",
    },
    onNoteErasure: {
      action: "mark_erased_and_gc_unreferenced",
      detail:
        "Marks matching upload record erased: true and triggers garbage collection of unreferenced originals and scan page pictures.",
    },
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.memory_erasure",
    name: "Erased note subject list",
    category: "documents_and_memory",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Auth/memory-erasure.json",
    statePaths: ["Auth/memory-erasure.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Internal list of previously erased note paths deleted on organization deletion; never exported so erased paths are not resurfaced.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: {
      action: "record_tombstone_or_deny",
      detail: "Records the erased note subject so UI surfaces treat it as erased.",
    },
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.review_evidence",
    name: "High-impact approval and review evidence",
    category: "audit_and_compliance",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Auth/review-evidence.json",
    statePaths: ["Auth/review-evidence.json"],
    exportAllowedPrefixes: ["Auth/review-evidence.json"],
    exportPolicy: "allow",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription: "Retained until organization deletion (exported with secret redaction).",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.org_credits",
    name: "Organization plan, roster, and billing record",
    category: "billing_and_payments",
    storageKind: "clawql_state_org",
    location:
      "orgs/<orgId>/Payments/org-credits.json (and file-mode root Payments/org-credits.json)",
    statePaths: ["Payments/org-credits.json"],
    exportAllowedPrefixes: ["Payments/org-credits.json"],
    exportPolicy: "allow_cleaned",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Deleted on organization deletion; exported only after stripping purchase tokens, checkout session IDs, and encrypted secret blobs.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "detach_membership",
      detail:
        "Marks the removed member detached/removed in org membership and removes them from billing admin lists.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.org.vault_erasure_and_sync_plumbing",
    name: "Vault erasure tombstones, export deny-list, and sync hash cache",
    category: "backups_and_tombstones",
    storageKind: "clawql_state_org",
    location:
      "orgs/<orgId>/.clawql/(erasure-deny|erasure-tombstones).json & Memory/.clawql/(erasure-deny|erasure-tombstones).json (rows in Postgres mode, files otherwise); .clawql/sync-local-hash-cache.v1.json (always a file on each machine)",
    statePaths: [
      ".clawql/erasure-deny.json",
      ".clawql/erasure-tombstones.json",
      ".clawql/sync-local-hash-cache.v1.json",
      "Memory/.clawql/erasure-deny.json",
      "Memory/.clawql/erasure-tombstones.json",
    ],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Paths and content hashes of deleted notes, kept so sync and exports refuse them. Deleted on organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: {
      action: "record_tombstone_or_deny",
      detail:
        "Records the content hash and the path before the note is removed, so exports leave it out and sync never resurrects it.",
    },
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.sources_specs",
    name: "Custom API source OpenAPI/GraphQL specs and introspection",
    category: "settings_and_config",
    storageKind: "filesystem",
    location: "orgs/<orgId>/sources/<id>/(spec|introspection|openapi).json",
    statePathRegexes: [/^sources\/[^/]+\/(spec|introspection|openapi)\.json$/],
    exportAllowedPrefixes: ["sources/"],
    exportPolicy: "allow",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Non-secret API schema definitions retained until source removal or org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.gateway_network_sandbox_config",
    name: "Gateway, risk, sync, network, sandbox, and inference routing config",
    category: "settings_and_config",
    storageKind: "clawql_state_org",
    location:
      "orgs/<orgId>/(ManagedGateway/gateway|operation-risk|sync|network/network|sandbox/config|sandbox/verify-last|Inference/pipeline|Inference/fallback-chains|Inference/tier-map|Inference/tier-map.adapters).json (Postgres mode moves only Inference/*)",
    statePaths: [
      "ManagedGateway/gateway.json",
      "operation-risk.json",
      "sync.json",
      "network/network.json",
      "sandbox/config.json",
      "sandbox/verify-last.json",
      "Inference/pipeline.json",
      "Inference/fallback-chains.json",
      "Inference/tier-map.json",
      "Inference/tier-map.adapters.json",
    ],
    exportAllowedPrefixes: [
      "ManagedGateway/gateway.json",
      "operation-risk.json",
      "sync.json",
      "network/network.json",
      "sandbox/config.json",
      "sandbox/verify-last.json",
      "Inference/pipeline.json",
      "Inference/fallback-chains.json",
      "Inference/tier-map.json",
      "Inference/tier-map.adapters.json",
    ],
    exportPolicy: "allow",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Organization gateway and routing configuration retained until org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.org.inference_virtual_keys",
    name: "Inference virtual API keys",
    category: "auth_and_security",
    storageKind: "clawql_state_org",
    location: "orgs/<orgId>/Inference/virtual-keys.json",
    statePaths: ["Inference/virtual-keys.json"],
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription: "Key material deleted on organization deletion; never exported.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },

  // =========================================================================
  // 3. `clawql_state` System-Scoped (`org_id IS NULL`) & Out-of-Org-Home Stores
  // =========================================================================
  {
    id: "state.sys.terminal_cleanup_index",
    name: "System-level hosted terminal cleanup index",
    category: "agent_chat",
    storageKind: "clawql_state_system",
    location: "Dashboard/agent-chat-terminal-cleanup-index/<sessionId>.json (org_id IS NULL)",
    statePathRegexes: [/^Dashboard\/agent-chat-terminal-cleanup-index\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "5m_ttl",
    retentionDescription:
      "Purged on terminal sweep or org deletion; orphan markers on live threads expire after 5 minutes.",
    onOrgDelete: "scrub_org_entries",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.runner_channel_watch",
    name: "System-level runner command expiry watch index",
    category: "agent_chat",
    storageKind: "clawql_state_system",
    location: "Dashboard/runner-channel-watch/<runnerId>.json (org_id IS NULL)",
    statePathRegexes: [/^Dashboard\/runner-channel-watch\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription: "Scrubbed by orgId on runner revocation or organization deletion.",
    onOrgDelete: "scrub_org_entries",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail: "Watch entries for the removed member's revoked runners are cleared.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.runner_pending_org_wipe",
    name: "Pending paired-computer local wipe commands",
    category: "agent_chat",
    storageKind: "clawql_state_system",
    location: "Dashboard/runner-pending-org-wipe/<runnerId>.json (org_id IS NULL)",
    statePathRegexes: [/^Dashboard\/runner-pending-org-wipe\/[^/]+\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "12m_ttl",
    retentionDescription:
      "Holds one-time org.purge_local wipe command + hashed runner token until an offline paired computer reconnects and confirms the exact commandId, or expires automatically after 12 months (365 days) via the hourly cleanup sweep (T35 step 4).",
    onOrgDelete: "send_runner_command",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.automation_index",
    name: "Global Agent Chat webhook automation routing index",
    category: "agent_chat",
    storageKind: "clawql_state_system",
    location: "Dashboard/agent-chat-automation-index.json (org_id IS NULL)",
    statePaths: ["Dashboard/agent-chat-automation-index.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Cross-org tokenHash -> orgId routing index; org entries are scrubbed on organization deletion.",
    onOrgDelete: "scrub_org_entries",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.identities",
    name: "Multi-org user identity directory",
    category: "auth_and_security",
    storageKind: "clawql_state_system",
    location: "Auth/identities.json (org_id IS NULL)",
    statePaths: ["Auth/identities.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Org deletion detaches orgId from every user without deleting identities belonging to other organizations; account deletion removes the user record.",
    onOrgDelete: "scrub_org_entries",
    onMemberRemoval: {
      action: "detach_membership",
      detail: "Detaches the organization ID from the removed member's identity record.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.sys.issued_api_key_orgs",
    name: "Global API key to organization lookup index",
    category: "auth_and_security",
    storageKind: "clawql_state_system",
    location: "Auth/issued-api-key-orgs.json (org_id IS NULL)",
    statePaths: ["Auth/issued-api-key-orgs.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "All entries referencing the erased organization are purged on org deletion.",
    onOrgDelete: "scrub_org_entries",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail: "Gateway lookup entries for revoked member keys cease authorizing requests.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.account_deletion_jobs",
    name: "Resumable account and organization deletion job log",
    category: "audit_and_compliance",
    storageKind: "clawql_state_system",
    location: "Auth/account-deletion-jobs.json (org_id IS NULL)",
    statePaths: ["Auth/account-deletion-jobs.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "statutory_financial_retention",
    retentionDescription:
      "Tracks resumable deletion step state and completion references; completed job records are retained for deletion verification/pruning policy.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Deletion job state and opaque completion reference are retained so interrupted deletions can resume and completion certificates remain verifiable. Contains no document text.",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "Contains job identifiers and step states; completed jobs hold no document text.",
  },
  {
    id: "state.sys.credits_per_org_files",
    name: "Per-organization credits balances, transfers, and history",
    category: "billing_and_payments",
    storageKind: "clawql_state_system",
    location:
      "Payments/credits-balances/<orgId>.json, Payments/credits-transfers/<orgId>.json, Payments/credits-history/<orgId>/*.json",
    statePathRegexes: [
      /^Payments\/credits-balances\/[^/]+\.json$/,
      /^Payments\/credits-transfers\/[^/]+\.json$/,
      /^Payments\/credits-history\/[^/]+\/[^/]+\.json$/,
    ],
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Deleted on organization deletion and post-restore tombstone replay; statutory financial audit remains in payments WORM and Stripe.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.payments_registries",
    name: "System-level billing, team invite, usage, and tax registries",
    category: "billing_and_payments",
    storageKind: "clawql_state_system",
    location:
      "Payments/(org-team-invites|usage|cancelled-org-reminder-claims|stripe-webhook-events|credits-ledger|acp-checkout-sessions|mpp-stripe-intents|ach-topup-intents|tax-profiles|accounting-map|payout-preferences|agent-accounts|contacts|directory|cloudflare-virtual-wallets|x402-gates|outbound-operator-approvals|outbound-pending-quotes|p4-fake-stripe-creates).json, Payments/tax-evidence/<id>/evidence.json, stripe-prices.clock.json",
    statePaths: [
      "Payments/org-team-invites.json",
      "Payments/usage.json",
      "Payments/cancelled-org-reminder-claims.json",
      "Payments/stripe-webhook-events.json",
      "Payments/credits-ledger.json",
      "Payments/acp-checkout-sessions.json",
      "Payments/mpp-stripe-intents.json",
      "Payments/ach-topup-intents.json",
      "Payments/tax-profiles.json",
      "Payments/accounting-map.json",
      "Payments/payout-preferences.json",
      "Payments/agent-accounts.json",
      "Payments/contacts.json",
      "Payments/directory.json",
      "Payments/cloudflare-virtual-wallets.json",
      "Payments/x402-gates.json",
      "Payments/outbound-operator-approvals.json",
      "Payments/outbound-pending-quotes.json",
      "Payments/p4-fake-stripe-creates.json",
      "Payments/deduction-outbox.jsonl",
      "stripe-prices.clock.json",
    ],
    statePathRegexes: [/^Payments\/tax-evidence\/[^/]+\/evidence\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "statutory_financial_retention",
    retentionDescription:
      "Pending team invites and cancellation reminder claims are scrubbed on org deletion; statutory tax and accounting records are retained per financial regulations without document text.",
    onOrgDelete: "scrub_org_entries",
    onMemberRemoval: {
      action: "detach_membership",
      detail:
        "Cancels any pending team invites for the removed member while preserving org billing history.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "state.sys.payments_used_forms",
    name: "IDs of dashboard forms that were already used",
    category: "auth_and_security",
    storageKind: "clawql_state_system",
    location: "Payments/used-forms.json",
    statePaths: ["Payments/used-forms.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "24h_ttl",
    retentionDescription:
      "The time a page was made and a random number, so that one form makes one API key. Names no company, person or key, so nothing can be matched to a deleted company: every entry is removed 24 hours after the page was made, by the next use of a form or an hourly cleanup.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.worm_audit_meta",
    name: "System WORM audit metadata",
    category: "audit_and_compliance",
    storageKind: "filesystem",
    location: "Web/audit.meta.json, Payments/audit.meta.json (beside each JSONL audit log)",
    statePaths: ["Web/audit.meta.json", "Payments/audit.meta.json"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "pending_legal_audit_retention",
    retentionDescription:
      "Append-only WORM chain head metadata retained alongside WORM audit logs.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Append-only WORM hash-chain head metadata retained to preserve cryptographic integrity of compliance audit logs. Contains no document text.",
    onMemberRemoval: PRESERVE_AUDIT_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.org_registries",
    name: "Agent instance and network gateway org registries",
    category: "settings_and_config",
    storageKind: "clawql_state_system",
    location:
      "agents/registry/orgs/<orgId>/instances.json & network/registry/orgs/<orgId>/gateways.json (org rows in Postgres mode, files otherwise)",
    statePathRegexes: [
      /^agents\/registry\/orgs\/[^/]+\/instances\.json$/,
      /^network\/registry\/orgs\/[^/]+\/gateways\.json$/,
    ],
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription: "Wiped on organization deletion and post-restore tombstone replay.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "state.sys.idp_archive",
    name: "IDP document archive store (out-of-org-home)",
    category: "documents_and_memory",
    storageKind: "clawql_state_system",
    location:
      "idp-archive/<orgId>/(inbox|processed|objects/<id>/(original|extracted.md|meta.json)|idempotency/<key>.json)",
    statePathRegexes: [
      /^idp-archive\/[^/]+\/objects\/[^/]+\/meta\.json$/,
      /^idp-archive\/[^/]+\/idempotency\/[^/]+\.json$/,
      /^idp-archive\/[^/]+\/.+$/,
    ],
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Retained until organization deletion when IDP archive endpoints are enabled; must be wiped on org deletion and tombstone replay.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },

  // =========================================================================
  // 4. Disk-Only Filesystem, Binary, Secret, & Local DB Stores
  // =========================================================================
  {
    id: "fs.memory_notes",
    name: "Vault Markdown notes and shared catalogs",
    category: "documents_and_memory",
    storageKind: "filesystem",
    location: "$ORG_HOME/Memory/**/*.md, Memory/index.md, Memory/log.md",
    statePathRegexes: [/^Memory\/.+\.(md|cqk)$/i],
    exportAllowedPrefixes: ["Memory/"],
    exportPolicy: "allow",
    privateVisibility: "t43_note_visibility",
    retention: "until_org_delete",
    retentionDescription:
      "Retained until individual note erasure or organization deletion; exported with T43 visibility filtering and catalog redaction.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Removed member's private notes are deleted or transferred per admin choice; company-shared notes remain intact.",
    },
    onNoteErasure: {
      action: "delete_note_and_artifacts",
      detail:
        "Unlinks the Markdown note file, scrubs references from Memory/log.md, and rebuilds Memory/index.md without the note.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.documents_originals",
    name: "Uploaded original document binaries",
    category: "documents_and_memory",
    storageKind: "filesystem",
    location: "$ORG_HOME/Documents/<sha256>.<ext>",
    statePathRegexes: [/^Documents\/[0-9a-f]{64}\.[a-z0-9]{1,12}$/i],
    exportAllowedPrefixes: ["Documents/"],
    exportPolicy: "allow",
    privateVisibility: "t43_note_visibility",
    retention: "until_org_delete",
    retentionDescription:
      "Content-addressed originals kept until unreferenced by any active upload/job or until organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Originals referenced only by a removed member's deleted private documents are garbage-collected; shared originals remain.",
    },
    onNoteErasure: {
      action: "mark_erased_and_gc_unreferenced",
      detail:
        "Deletes Documents/<sha256>.<ext> when no surviving non-erased upload or active conversion job references that SHA-256.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.documents_page_images",
    name: "Rendered scan page pictures",
    category: "documents_and_memory",
    storageKind: "filesystem",
    location: "$ORG_HOME/Documents/pages/<sha256>/page-<N>.png",
    statePathRegexes: [/^Documents\/pages\/[0-9a-f]{64}\/page-\d+\.png$/i],
    exportAllowedPrefixes: ["Documents/pages/"],
    exportPolicy: "allow",
    privateVisibility: "t43_note_visibility",
    retention: "until_org_delete",
    retentionDescription:
      "Retained while referenced by a surviving upload/job; garbage-collected on note erasure or wiped on organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Scan page pictures referenced only by a removed member's deleted private documents are removed; shared page pictures remain.",
    },
    onNoteErasure: {
      action: "mark_erased_and_gc_unreferenced",
      detail:
        "Deletes Documents/pages/<sha256>/ when no surviving non-erased upload or active job references that SHA-256.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.documents_staging",
    name: "File-mode staged uploads and per-batch page pictures",
    category: "documents_and_memory",
    storageKind: "filesystem",
    location:
      "$ORG_HOME/Documents/.staging/<jobId><ext> & Documents/.staging/<jobId>-pages/page-<N>.png",
    statePathRegexes: [/^Documents\/\.staging\/.+$/],
    exportPolicy: "never_export",
    privateVisibility: "t43_note_visibility",
    retention: "7d_failed_staging",
    retentionDescription:
      "Deleted on job completion or cancellation; failed-job staging bytes are swept after 7 days.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail: "Staging files for a removed member's private jobs follow private-item cleanup.",
    },
    onNoteErasure: {
      action: "delete_jobs_and_staging",
      detail:
        "Deletes staged upload files and staged per-batch PNG directories for the document's jobs.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.document_jobs_disk",
    name: "File-mode document conversion job records",
    category: "documents_and_memory",
    storageKind: "filesystem",
    location: "$ORG_HOME/Auth/document-jobs/<jobId>.json & .queue.lock",
    statePathRegexes: [/^Auth\/document-jobs\/[^/]+\.json$/],
    exportAllowedPrefixes: ["Auth/document-jobs/"],
    exportPolicy: "allow_cleaned",
    privateVisibility: "t43_note_visibility",
    retention: "7d_failed_staging",
    retentionDescription:
      "Failed-job batchProgress and staging references pruned after 7 days; job files deleted on doc/org deletion. Exported only via sanitizeDocumentJobForApi (zero batchProgress, staging paths, or lease metadata; T43-filtered).",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail: "Private document job files follow the removed member's private-item disposition.",
    },
    onNoteErasure: {
      action: "delete_jobs_and_staging",
      detail:
        "Deletes file-mode document conversion job JSON files associated with the erased note.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.crypto_shred_keys_and_path_map",
    name: "Per-note crypto-shred keys, WORM HMAC key, and path-map",
    category: "connections_and_secrets",
    storageKind: "filesystem",
    location:
      "$ORG_HOME/.clawql/note-keys/<noteId>.key, .clawql/worm-hmac/vault.key, .clawql/path-map.json",
    statePaths: [".clawql/path-map.json", ".clawql/worm-hmac/vault.key"],
    statePathRegexes: [/^\.clawql\/note-keys\/[^/]+\.key$/, /(^|\/)path-map\.json$/, /\.key$/i],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Per-note keys and path-map rows are destroyed immediately on note erasure; vault.key and all remaining keys are destroyed on organization deletion.",
    onOrgDelete: "crypto_shred_key",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: {
      action: "destroy_crypto_shred_key",
      detail:
        "Destroys .clawql/note-keys/<noteId>.key (making encrypted git/sync history unreadable) and deletes the readable row from .clawql/path-map.json.",
    },
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "fs.local_sqlite_and_duckdb",
    name: "Local derived SQLite and DuckDB databases",
    category: "documents_and_memory",
    storageKind: "filesystem",
    location:
      "$ORG_HOME/(memory.db*|Memory/memory.db*|ontology.db*|catalog.sqlite*|schedule.db*|lab/matters.duckdb|Layer 3 meta SQLite)",
    sqliteTables: [
      "schema_migrations",
      "vault_document",
      "vault_chunk",
      "wikilink_edge",
      "clawql_cuckoo_chunk_membership",
      "vault_merkle_snapshot",
      "matters",
      "clients",
      "attorneys",
      "documents",
      "matter_related_matters",
      "field_confidence",
      "dynamic_entities",
      "dynamic_records",
      "meta",
      "operations",
      "openapi_docs",
      "clawql_schedule_jobs",
      "clawql_schedule_runs",
      "open_facts",
      "matter_documents",
      "field_reliability",
      "query_patterns",
      "learned_entities",
      "failure_patterns",
    ],
    statePathRegexes: [
      /(^|\/)(memory|ontology|schedule)\.db(-wal|-shm|-journal)?$/i,
      /(^|\/)catalog\.sqlite(-wal|-shm|-journal)?$/i,
      /\.duckdb(\.wal)?$/i,
    ],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Derived local database caches rebuilt from Markdown notes and source configs; scrubbed and VACUUMed on note erasure, wiped on org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail: "Derived search and ontology rows for deleted private notes are purged and VACUUMed.",
    },
    onNoteErasure: {
      action: "scrub_catalog_or_index",
      detail:
        "Deletes note chunks from memory.db, deletes ontology.db rows by vault_note_path, resyncs scrubbed catalog files, and VACUUMs free pages.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.vault_connection_and_provider_secrets",
    name: "Disk-only connection, provider, and cloud model secrets",
    category: "connections_and_secrets",
    storageKind: "filesystem",
    location:
      "$ORG_HOME/vault/(connection-secrets.json|connection-secrets.generation|providers.json|secrets-manager.json), Connections/oauth-pending.json, sources.json, Dashboard/agent-chat-cloud-models.json",
    statePaths: [
      "vault/connection-secrets.json",
      "vault/connection-secrets.generation",
      "vault/providers.json",
      "vault/secrets-manager.json",
      "Connections/oauth-pending.json",
      "sources.json",
      "Dashboard/agent-chat-cloud-models.json",
    ],
    statePathRegexes: [
      /(^|\/)vault\/[^/]+\.json$/,
      /(^|\/)oauth-pending\.json$/,
      /(^|\/)sources\.json$/,
    ],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Plaintext OAuth tokens, provider API keys, and source secrets stay off Postgres and are wiped on disconnect or org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Marks member-associated outbound OAuth credentials as needing re-authentication when requested during offboarding; shared org connections stay.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "fs.push_devices",
    name: "Web Push / APNs / FCM device subscriptions",
    category: "auth_and_security",
    storageKind: "filesystem",
    location: "$ORG_HOME/Auth/push-devices.json",
    statePaths: ["Auth/push-devices.json"],
    statePathRegexes: [/(^|\/)push-devices\.json$/],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Contains push endpoint tokens and p256dh/auth secrets; removed on unregister, member removal, or org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail: "Revokes push device subscriptions belonging to the removed member.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.console_sessions_and_challenges",
    name: "Console sessions and WebAuthn approval challenges",
    category: "auth_and_security",
    storageKind: "filesystem",
    location:
      "$ORG_HOME/Dashboard/console-sessions/<userId>.json & Dashboard/approve-challenges/<hash>.json",
    statePathRegexes: [
      /^Dashboard\/console-sessions\/[^/]+\.json$/,
      /(^|\/)approve-challenges\/[^/]+\.json$/,
    ],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_consumed_or_ttl",
    retentionDescription:
      "WebAuthn challenges expire within minutes; console session records are ended on sign-out, member removal, or org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Ends all active console sessions and invalidates pending approval challenges for the removed member.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.automations_and_repos_and_acp",
    name: "Automations, repository commands, and ACP agent launch configs",
    category: "connections_and_secrets",
    storageKind: "filesystem",
    location: "$ORG_HOME/Dashboard/(agent-chat-automations|repositories|acp-agents).json",
    statePaths: [
      "Dashboard/agent-chat-automations.json",
      "Dashboard/repositories.json",
      "Dashboard/acp-agents.json",
    ],
    statePathRegexes: [
      /(^|\/)agent-chat-automations\.json$/,
      /(^|\/)repositories\.json$/,
      /(^|\/)acp-agents\.json$/,
    ],
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "until_org_delete",
    retentionDescription:
      "Disk-only secret-adjacent configs (webhook tokens, repo commands, ACP args) deleted on organization deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "fs.pending_and_density_bags",
    name: "Disk-only pending actions, executions, sources, density bags, and host payment/event secrets",
    category: "connections_and_secrets",
    storageKind: "filesystem",
    location:
      "pending-sources/*, pending-executions/*, pending-actions/*, Payments/pending-actions/*, density-bags/*, mcp-events/subscriptions.json, Payments/(payments|step-up-totp|money-requests).json",
    statePaths: [
      "mcp-events/subscriptions.json",
      "Payments/payments.json",
      "Payments/step-up-totp.json",
      "Payments/money-requests.json",
    ],
    statePathRegexes: [
      /(^|\/)pending-sources\/.+$/,
      /(^|\/)pending-executions\/.+$/,
      /(^|\/)pending-actions\/.+$/,
      /^Payments\/pending-actions\/.+$/,
      /(^|\/)density-bags\/.+$/,
      /(^|\/)(subscriptions|payments|step-up-totp|money-requests)\.json$/,
    ],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_consumed_or_ttl",
    retentionDescription:
      "Secret-bearing transient execution arguments, confirmation codes, TOTP secrets, and webhook subscriptions; never exported and purged on expiry or org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.agent_checkpoints_and_workspaces",
    name: "Agent Chat checkpoints, workspaces, repo copies, and Pi agent dir",
    category: "agent_chat",
    storageKind: "filesystem",
    location:
      "$ORG_HOME/Dashboard/(agent-checkpoints/<sessionId>/*|agent-workspaces/<sessionId>/*|repo-bases/<repoId>/*|pi-agent/*)",
    statePathRegexes: [
      /(^|\/)agent-checkpoints\/.+$/,
      /^Dashboard\/agent-workspaces\/.+$/,
      /^Dashboard\/repo-bases\/.+$/,
      /^Dashboard\/pi-agent\/.+$/,
    ],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Working copies, git repo mirrors, and workspace snapshots excluded from company export and wiped on thread/org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Workspace snapshots for removed member's private threads are cleaned up on thread deletion.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.org_export_artifacts",
    name: "Encrypted temporary company and member export archives",
    category: "settings_and_config",
    storageKind: "filesystem",
    location: "$ORG_HOME/.exports/<exportId>.zip.enc (and *.tmp-*)",
    statePathRegexes: [/^\.exports\/.+$/],
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "24h_ttl",
    retentionDescription:
      "AES-256-GCM encrypted archives excluded from backups and deleted automatically after 24 hours (leftover temp files swept after 10 minutes); wiped on org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Removed member cannot download pending export archives; expired archives are swept automatically.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "fs.audit_jsonl_and_host_worm",
    name: "File-mode JSONL and SQLite WORM audit logs",
    category: "audit_and_compliance",
    storageKind: "filesystem",
    location:
      "$ORG_HOME/Dashboard/(audit-chain|passkey-enrollments|local-inference-funnel).jsonl, support-impersonation-audit.jsonl, $CLAWQL_HOME/(auth-worm.sqlite|worm.sqlite|Web/audit.jsonl)",
    sqliteTables: [
      "auth_worm_meta",
      "auth_worm_entries",
      "worm_entries",
      "worm_outbox",
      "worm_merkle_roots",
    ],
    statePaths: [
      "Dashboard/audit-chain.jsonl",
      "support-impersonation-audit.jsonl",
      "Dashboard/passkey-enrollments.jsonl",
      "Dashboard/local-inference-funnel.jsonl",
      "auth-worm.sqlite",
      "worm.sqlite",
      "Web/audit.jsonl",
      "Payments/audit.jsonl",
    ],
    exportPolicy: "separate_audit_export",
    privateVisibility: "org_shared",
    retention: "pending_legal_audit_retention",
    retentionDescription:
      "Local WORM is enabled by default for append-only audit logs; names, emails, filenames, and details are encrypted with the per-company Vault key and become permanently unreadable when that key is destroyed on org deletion.",
    onOrgDelete: "crypto_shred_key",
    keptReason:
      "Local append-only WORM audit logs preserve hash-chain integrity while names, emails, filenames, and details are encrypted with the per-company Vault key and become permanently unreadable when the key is destroyed.",
    onMemberRemoval: PRESERVE_AUDIT_DEFAULT,
    onNoteErasure: {
      action: "append_opaque_audit",
      detail: "Appends opaque MEMORY_RETRACTED entry (pathId and contentHash only).",
    },
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "Names, emails, filenames, and free-text details in local JSONL/WORM audit logs are encrypted per organization with the Vault audit key (cryptoVersion v1) and permanently crypto-shredded on org deletion; no document text is recorded.",
  },
  {
    id: "fs.host_secrets_sqlite",
    name: "Host-level operator secrets store",
    category: "connections_and_secrets",
    storageKind: "filesystem",
    location: "$CLAWQL_HOME/secrets.sqlite & $CLAWQL_HOME/clawql.env",
    sqliteTables: ["secrets"],
    statePaths: ["secrets.sqlite", "clawql.env"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "Host/operator credential store; any org-scoped secret rows are scrubbed on org deletion.",
    onOrgDelete: "scrub_org_entries",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },

  // =========================================================================
  // 5. Object-Store (S3/R2), HashiCorp Vault, & Backup / Tombstone Artifacts
  // =========================================================================
  {
    id: "vault.hashicorp_connection_secrets",
    name: "HashiCorp Vault / OpenBao connection secrets",
    category: "connections_and_secrets",
    storageKind: "vault",
    location:
      "secret/data/clawql/orgs/<orgId>/connection-secrets & secret/metadata/clawql/orgs/<orgId>/connection-secrets",
    vaultSecretNames: ["connection-secrets"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "All KV v2 versions and metadata are permanently destroyed via DELETE /v1/secret/metadata/... on org deletion.",
    onOrgDelete: "delete",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "vault.hashicorp_audit_key",
    name: "HashiCorp Vault / OpenBao per-company audit encryption key",
    category: "connections_and_secrets",
    storageKind: "vault",
    location:
      "secret/data/clawql/orgs/<orgId>/audit-key & secret/metadata/clawql/orgs/<orgId>/audit-key",
    vaultSecretNames: ["audit-key"],
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_org_delete",
    retentionDescription:
      "One random 256-bit AES-GCM key per organization created lazily via cas: 0; all KV v2 versions and metadata are permanently destroyed via DELETE /v1/secret/metadata/... on organization deletion (and re-destroyed on post-restore tombstone replay), crypto-shredding all encrypted audit details.",
    onOrgDelete: "crypto_shred_key",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "obj.daily_encrypted_backups",
    name: "Daily encrypted disaster-recovery backups (S3/R2 Object Lock)",
    category: "backups_and_tombstones",
    storageKind: "object_store",
    location: "CLAWQL_BACKUP_BUCKET -> daily/clawql-backup-<TS>.tar.gz.enc (AES-256-GCM)",
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "35d_object_lock_backup",
    retentionDescription:
      "Immutable encrypted daily snapshots locked for 35 days via S3 Object Lock / R2 bucket lock; expires automatically after retention elapses.",
    onOrgDelete: "immutable_tombstone_replay",
    keptReason:
      "Encrypted disaster-recovery backups are immutable for 35 days to protect against ransomware and accidental loss. Any restore automatically replays out-of-band erasure tombstones so deleted organizations and notes stay deleted.",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: {
      action: "immutable_tombstone_replay",
      detail:
        "Historical encrypted backups stay locked for up to 35 days; post-restore tombstone replay removes the erased note, unreferenced original, and page pictures before the environment serves traffic.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "obj.postgres_wal_pitr",
    name: "Managed Postgres WAL / PITR recovery archives",
    category: "backups_and_tombstones",
    storageKind: "object_store",
    location: "Managed Postgres PITR WAL archive (backups.pitrDays default 14 days)",
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "14d_pitr",
    retentionDescription:
      "Immutable 14-day point-in-time recovery window; ages out automatically. Ephemeral preview frames (UNLOGGED) never enter WAL.",
    onOrgDelete: "immutable_tombstone_replay",
    keptReason:
      "Database point-in-time recovery logs age out after 14 days. Any point-in-time recovery replays out-of-band erasure tombstones so deleted organizations and notes remain erased.",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: {
      action: "immutable_tombstone_replay",
      detail:
        "Historical WAL ages out over 14 days; any PITR recovery replays out-of-band note erasure tombstones.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "obj.out_of_band_erasure_tombstones",
    name: "Out-of-band encrypted erasure tombstones (PVC & S3/R2 mirror)",
    category: "backups_and_tombstones",
    storageKind: "object_store",
    location:
      "CLAWQL_ERASURE_TOMBSTONES_PATH (RWX PVC outside CLAWQL_HOME) & CLAWQL_BACKUP_BUCKET tombstones/(entries/*.enc.json|snapshots/*.json)",
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "until_backup_window_expires",
    retentionDescription:
      "AES-256-GCM encrypted tombstones kept beyond the 35-day backup retention window so restored backups cannot resurrect erased organizations or notes.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Encrypted deletion tombstones are stored outside the main database and backups for the 35-day backup window so deleted organizations and notes stay deleted if a backup is restored. Contains no document text.",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: {
      action: "record_tombstone_or_deny",
      detail:
        "Writes encrypted note erasure tombstone to both the out-of-band PVC file and backup bucket before deleting the note.",
    },
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "Encrypted at rest; holds organization IDs, note path/opaque pathId, and erasure timestamps with no document text.",
  },
  {
    id: "obj.remote_audit_worm_bucket",
    name: "Remote Object-Lock audit WORM bucket",
    category: "audit_and_compliance",
    storageKind: "object_store",
    location:
      "CLAWQL_WORM_S3_BUCKET -> <prefix><chainIndex>/<entryId>.json (S3 Object Lock / R2 lock)",
    exportPolicy: "separate_audit_export",
    privateVisibility: "org_shared",
    retention: "pending_legal_audit_retention",
    retentionDescription:
      "Remote Object Lock defaults on Cloud paid and regulated deployments; sensitive metadata is encrypted with the per-company Vault audit key and becomes permanently unreadable when that key is destroyed, while locked objects remain immutable until Object Lock retention expires.",
    onOrgDelete: "crypto_shred_key",
    keptReason:
      "Immutable remote Object-Lock audit objects remain locked until retention expires, while names, emails, filenames, and details inside them are encrypted with the per-company Vault key and become permanently unreadable when the key is destroyed.",
    onMemberRemoval: PRESERVE_AUDIT_DEFAULT,
    onNoteErasure: {
      action: "append_opaque_audit",
      detail: "Replicates opaque MEMORY_RETRACTED WORM entry to remote Object-Lock bucket.",
    },
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "Sensitive metadata replicated to remote Object-Lock WORM is encrypted per organization with the Vault audit key (cryptoVersion v1) and permanently crypto-shredded on org deletion; no document text is ever replicated.",
  },
  {
    id: "obj.team_vault_sync_bucket",
    name: "Optional team vault object-storage sync mirror",
    category: "messaging_and_sync",
    storageKind: "object_store",
    location: "CLAWQL_SYNC_BUCKET -> <orgPrefix>/* & .clawql/sync/manifest.v1.json",
    exportPolicy: "never_export",
    privateVisibility: "t43_note_visibility",
    retention: "until_org_delete",
    retentionDescription:
      "Optional S3/R2/GCS mirror of encrypted vault notes; per-note keys are destroyed on note erasure and org prefixes/keys are wiped on org deletion.",
    onOrgDelete: "crypto_shred_key",
    onMemberRemoval: {
      action: "delete_or_transfer_private_items",
      detail:
        "Deleted private notes are tombstoned and crypto-shredded so remote mirror objects cannot be decrypted.",
    },
    onNoteErasure: {
      action: "destroy_crypto_shred_key",
      detail:
        "Destroys per-note encryption key and publishes an erasure tombstone so the next sync deletes the remote bucket object.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },

  // =========================================================================
  // 6. External Third-Party Providers
  // =========================================================================
  {
    id: "ext.stripe_billing",
    name: "Stripe customer, subscriptions, and invoices",
    category: "external_providers",
    storageKind: "external",
    location: "Stripe API (Customer, Subscriptions, Payment Methods, Invoices, Tax Records)",
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "statutory_financial_retention",
    retentionDescription:
      "Active subscriptions are cancelled and the Stripe Customer is deleted on org deletion; historical invoices and tax records are retained by Stripe under statutory financial rules.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Your Stripe Customer and active subscriptions are deleted on organization deletion, while historical invoices and tax records remain with Stripe as required by financial and tax law. Contains no document text.",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "ext.supabase_auth",
    name: "Supabase Auth identity provider accounts and sessions",
    category: "external_providers",
    storageKind: "external",
    location: "Supabase Auth (auth.users, refresh sessions, OAuth identities)",
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "until_org_delete",
    retentionDescription:
      "Organization deletion preserves user login identities so members can still access other organizations; full account deletion deletes the auth.users record.",
    onOrgDelete: "scrub_org_entries",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Clears the organization claim from the removed member's identity provider metadata and revokes active sessions.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "ext.oauth_providers",
    name: "Upstream third-party OAuth app grants",
    category: "external_providers",
    storageKind: "external",
    location: "Third-party OAuth providers (Google, GitHub, Slack, etc.)",
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "external_provider_managed",
    retentionDescription:
      "Stored OAuth tokens are deleted immediately on disconnect or org deletion; upstream app-authorization entries remain in the third-party provider until revoked there or expired.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "We delete all stored OAuth access and refresh tokens immediately, while the third-party provider may still list the app grant in your account settings until you revoke it upstream or it expires. Contains no document text.",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },
  {
    id: "ext.github_customer_repos",
    name: "Customer-owned GitHub repositories, branches, and pull requests",
    category: "external_providers",
    storageKind: "external",
    location: "Customer-owned GitHub repositories, branches, and pull requests",
    exportPolicy: "never_export",
    privateVisibility: "org_shared",
    retention: "external_provider_managed",
    retentionDescription:
      "Owned and controlled by the customer in GitHub; never modified or deleted by Ontologiql organization deletion.",
    onOrgDelete: "client_managed",
    onMemberRemoval: PRESERVE_COMPANY_DEFAULT,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: false,
  },

  // =========================================================================
  // 7. Six Previously Missing Categories (Dec 26 Review — T35-2)
  // =========================================================================
  {
    id: "nats.clawql_events",
    name: "NATS JetStream event stream (CLAWQL_EVENTS)",
    category: "messaging_and_sync",
    storageKind: "nats",
    location: "NATS JetStream stream CLAWQL_EVENTS (subjects: clawql.events.>)",
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "7d_nats_stream",
    retentionDescription:
      "Messages stay in the CLAWQL_EVENTS JetStream stream for 7 days before automatic stream expiry (T35 step 9: purge per-org subjects when configured, or disclose 7-day automatic expiry).",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Operational event messages in the CLAWQL_EVENTS JetStream stream expire automatically after 7 days (unless purged earlier by org subject). Events contain operational metadata and no document text.",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote: "Event envelopes carry organization/subject metadata only; no document text.",
  },
  {
    id: "runner.customer_computer_files",
    name: "Files on the customer's paired computer",
    category: "customer_computer",
    storageKind: "customer_computer",
    location:
      "~/.ClawQL/runner/ (credentials.json, projects.json, thread-memory.json, running-sessions.json, checkpoints/*, checkpoint-stores/*, outbox/*, outbox-aside/*, worktrees/*)",
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "customer_device_managed",
    retentionDescription:
      "Lives on the customer's own computer; cleared when the computer executes the remote cleanup command (or when offline, queued for next reconnect and reported to the admin per T35 step 4).",
    onOrgDelete: "send_runner_command",
    onMemberRemoval: {
      action: "revoke_member_credentials",
      detail:
        "Revokes the removed member's paired computer credentials and signals local runner cleanup for their saved runner files, outbox, and worktrees.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "telemetry.server_logs_traces_errors",
    name: "Server logs, traces, and error reports",
    category: "telemetry_and_comms",
    storageKind: "telemetry",
    location: "Structured server stdout logs, OpenTelemetry traces (OTLP), and error reports",
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "platform_log_retention",
    retentionDescription:
      "Operational logs, traces, and error reports roll off automatically on the platform log retention schedule; self-hosted deployments send no telemetry.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Operational server logs, traces, and error reports age out automatically on the platform log retention schedule. Logging policy forbids writing document text or secrets to logs, traces, or error reports.",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
    personalDataNote:
      "May contain request IDs, org/user IDs, and error diagnostics; document text and credentials are forbidden.",
  },
  {
    id: "comms.transactional_emails",
    name: "Transactional emails and email provider delivery logs",
    category: "telemetry_and_comms",
    storageKind: "external",
    location:
      "Transactional email provider delivery logs and sent emails (cancellation day 1/60/83 reminders, team invites)",
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "email_provider_retention",
    retentionDescription:
      "Sent messages live in recipients' inboxes and provider delivery logs follow the email provider's retention window; emails never include document text or secrets.",
    onOrgDelete: "kept_with_disclosure",
    keptReason:
      "Transactional emails already sent (such as team invites and cancellation reminders) and the email provider's delivery logs remain subject to the provider's retention window. Emails never contain document text or secrets.",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: false,
    containsPersonalOrDocText: true,
  },
  {
    id: "browser.client_storage",
    name: "Browser drafts, preferences, and local storage",
    category: "browser_client",
    storageKind: "browser",
    location:
      "Browser localStorage (chat drafts/threads, UI settings), sessionStorage (local completion tokens), and IndexedDB",
    exportPolicy: "never_export",
    privateVisibility: "owner_only",
    retention: "browser_managed",
    retentionDescription:
      "Stored locally in the user's web browser; cleared on sign-out or when the user clears site data in their browser.",
    onOrgDelete: "client_managed",
    onMemberRemoval: {
      action: "client_managed",
      detail: "Cleared on sign-out in the user's browser or via local browser site-data controls.",
    },
    onNoteErasure: NOT_APPLICABLE_NOTE,
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
  {
    id: "ephemeral.docling_tmp",
    name: "Docling document-converter temporary files",
    category: "ephemeral_processing",
    storageKind: "ephemeral_processor",
    location:
      "Docling Serve container /tmp (emptyDir/tmpfs volume docling-tmp inside --read-only container)",
    exportPolicy: "never_export",
    privateVisibility: "not_applicable",
    retention: "per_request_ephemeral",
    retentionDescription:
      "Ephemeral in-container /tmp scratch space cleared after each conversion request and wiped on every container restart; never persisted to disk or backups.",
    onOrgDelete: "delete",
    onMemberRemoval: NOT_APPLICABLE_MEMBER,
    onNoteErasure: {
      action: "not_applicable",
      detail:
        "Temporary conversion files are cleared per request and never persist after conversion.",
    },
    containsDocText: true,
    containsPersonalOrDocText: true,
  },
] as const;

export const COMPANY_DATA_REGISTRY_BY_ID: ReadonlyMap<string, CompanyDataStoreEntry> = new Map(
  COMPANY_DATA_REGISTRY.map((entry) => [entry.id, entry])
);

export function getCompanyDataStoreEntry(id: string): CompanyDataStoreEntry | undefined {
  return COMPANY_DATA_REGISTRY_BY_ID.get(id);
}

/**
 * Validates that every store ID exists in `COMPANY_DATA_REGISTRY` and returns
 * a deduplicated canonical list. Fails fast on unregistered or misspelled IDs.
 */
export function assertRegisteredCompanyDataStoreIds(ids: readonly string[]): readonly string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  const unknown: string[] = [];
  for (const id of ids) {
    if (!COMPANY_DATA_REGISTRY_BY_ID.has(id)) {
      unknown.push(id);
      continue;
    }
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unregistered company data store ID(s): ${unknown.join(", ")} (registry v${COMPANY_DATA_REGISTRY_VERSION})`
    );
  }
  return unique;
}

function normalizeRelativeStatePath(rawPath: string): string | null {
  const norm = rawPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm) return null;
  const segments = norm.split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".." || s.includes("\0"))) {
    return null;
  }
  return norm;
}

function stripOptionalOrgPrefix(normPath: string): string {
  const parts = normPath.split("/");
  if (parts[0] === "orgs" && parts.length > 2 && parts[1] && !parts[1].startsWith(".")) {
    return parts.slice(2).join("/");
  }
  return normPath;
}

function entryMatchesNormalizedPath(entry: CompanyDataStoreEntry, path: string): boolean {
  if (entry.statePaths?.includes(path)) return true;
  if (entry.statePathRegexes?.some((re) => re.test(path))) return true;
  return false;
}

/**
 * Locate the canonical registry entry matching a relative state or org-home path.
 * Checks exact path first (preserving `orgs/<orgId>/` or root prefixes), then strips
 * a leading `orgs/<orgId>/` segment if present.
 */
export function findCompanyDataStoreForStatePath(
  relPath: string
): CompanyDataStoreEntry | undefined {
  const norm = normalizeRelativeStatePath(relPath);
  if (!norm) return undefined;
  const stripped = stripOptionalOrgPrefix(norm);
  // Prefer exact `statePaths` match before regex fallback so specific entries win
  // over broader patterns (e.g. `Documents/.staging/*` vs `Documents/*`).
  for (const entry of COMPANY_DATA_REGISTRY) {
    if (entry.statePaths?.includes(norm) || entry.statePaths?.includes(stripped)) {
      return entry;
    }
  }
  // Check explicit `never_export` / `separate_audit_export` regexes before exportable regexes (fail-closed precedence).
  for (const entry of COMPANY_DATA_REGISTRY) {
    if (
      !isCompanyDataExportablePolicy(entry.exportPolicy) &&
      entry.statePathRegexes?.some((re) => re.test(norm) || re.test(stripped))
    ) {
      return entry;
    }
  }
  for (const entry of COMPANY_DATA_REGISTRY) {
    if (entryMatchesNormalizedPath(entry, norm) || entryMatchesNormalizedPath(entry, stripped)) {
      return entry;
    }
  }
  return undefined;
}

/**
 * Returns the canonical strict ALLOW-LIST of org-relative state/file prefixes
 * permitted in a customer company export (`GET /org/export`), including both
 * `"allow"` and `"allow_cleaned"` entries.
 */
export function getExportAllowedStatePrefixes(): readonly string[] {
  const prefixes = new Set<string>();
  for (const entry of COMPANY_DATA_REGISTRY) {
    if (!isCompanyDataExportablePolicy(entry.exportPolicy)) continue;
    for (const prefix of entry.exportAllowedPrefixes ?? entry.statePaths ?? []) {
      prefixes.add(prefix);
    }
  }
  return [...prefixes].sort();
}

/**
 * Strict ALLOW-LIST predicate for customer company export (`GET /org/export`).
 *
 * Returns `true` ONLY when `relPath` resolves cleanly (no traversal) to a
 * registered entry whose `exportPolicy` is `"allow"` or `"allow_cleaned"`. Any
 * secret, key, token, `path-map.json`, push device, DB, staging file, partial,
 * runner command, terminal output, preview state, workspace, repo copy,
 * export artifact/job, system-scoped file, or unregistered path returns `false`.
 */
export function isPathAllowedForCompanyExport(relPath: string): boolean {
  const norm = normalizeRelativeStatePath(relPath);
  if (!norm) return false;
  const entry = findCompanyDataStoreForStatePath(norm);
  if (!entry) return false;
  return isCompanyDataExportablePolicy(entry.exportPolicy);
}

export type KeptOnOrgDeleteDisclosureItem = {
  readonly id: string;
  readonly name: string;
  readonly category: CompanyDataCategory;
  readonly storageKind: CompanyDataStorageKind;
  readonly location: string;
  readonly retention: CompanyDataRetentionCode;
  readonly retentionDescription: string;
  readonly onOrgDelete: "kept_with_disclosure" | "immutable_tombstone_replay" | "crypto_shred_key";
  readonly keptReason: string;
  readonly containsDocText: boolean;
  readonly containsPersonalOrDocText: boolean;
  readonly personalDataNote?: string;
};

/**
 * Generates the exact customer-facing "what stays and why" disclosure list
 * shown before confirming company deletion (T35 step 6).
 */
export function getKeptOnOrgDeleteDisclosureItems(): readonly KeptOnOrgDeleteDisclosureItem[] {
  const items: KeptOnOrgDeleteDisclosureItem[] = [];
  for (const entry of COMPANY_DATA_REGISTRY) {
    const includeCryptoShredAudit =
      entry.onOrgDelete === "crypto_shred_key" &&
      Boolean(entry.keptReason && entry.keptReason.trim().length > 0);
    if (
      entry.onOrgDelete !== "kept_with_disclosure" &&
      entry.onOrgDelete !== "immutable_tombstone_replay" &&
      !includeCryptoShredAudit
    ) {
      continue;
    }
    items.push({
      id: entry.id,
      name: entry.name,
      category: entry.category,
      storageKind: entry.storageKind,
      location: entry.location,
      retention: entry.retention,
      retentionDescription: entry.retentionDescription,
      onOrgDelete: entry.onOrgDelete,
      keptReason: entry.keptReason ?? "",
      containsDocText: entry.containsDocText,
      containsPersonalOrDocText: entry.containsPersonalOrDocText,
      personalDataNote: entry.personalDataNote,
    });
  }
  return items;
}

export type CompanyDataOrgDeleteCoverage = {
  readonly registryVersion: typeof COMPANY_DATA_REGISTRY_VERSION;
  readonly totalStores: number;
  readonly deleteIds: readonly string[];
  readonly scrubOrgEntryIds: readonly string[];
  readonly cryptoShredKeyIds: readonly string[];
  readonly sendRunnerCommandIds: readonly string[];
  readonly keptWithDisclosureIds: readonly string[];
  readonly immutableTombstoneReplayIds: readonly string[];
  readonly clientManagedIds: readonly string[];
  readonly entries: readonly CompanyDataStoreEntry[];
};

export function getRegistryCoverageForOrgDelete(): CompanyDataOrgDeleteCoverage {
  const byAction = (action: CompanyDataOrgDeleteAction): readonly string[] =>
    COMPANY_DATA_REGISTRY.filter((e) => e.onOrgDelete === action).map((e) => e.id);
  return {
    registryVersion: COMPANY_DATA_REGISTRY_VERSION,
    totalStores: COMPANY_DATA_REGISTRY.length,
    deleteIds: byAction("delete"),
    scrubOrgEntryIds: byAction("scrub_org_entries"),
    cryptoShredKeyIds: byAction("crypto_shred_key"),
    sendRunnerCommandIds: byAction("send_runner_command"),
    keptWithDisclosureIds: byAction("kept_with_disclosure"),
    immutableTombstoneReplayIds: byAction("immutable_tombstone_replay"),
    clientManagedIds: byAction("client_managed"),
    entries: COMPANY_DATA_REGISTRY,
  };
}

export type CompanyDataMemberRemovalCoverage = {
  readonly registryVersion: typeof COMPANY_DATA_REGISTRY_VERSION;
  readonly totalStores: number;
  readonly detachMembershipIds: readonly string[];
  readonly revokeCredentialIds: readonly string[];
  readonly privateItemDispositionIds: readonly string[];
  readonly preservedCompanyDataIds: readonly string[];
  readonly preservedAuditIds: readonly string[];
  readonly clientManagedIds: readonly string[];
  readonly applicableEntryIds: readonly string[];
  readonly entries: readonly CompanyDataStoreEntry[];
};

export function getRegistryCoverageForMemberRemoval(): CompanyDataMemberRemovalCoverage {
  const byAction = (action: CompanyDataMemberRemovalAction): readonly string[] =>
    COMPANY_DATA_REGISTRY.filter((e) => e.onMemberRemoval.action === action).map((e) => e.id);
  const detachMembershipIds = byAction("detach_membership");
  const revokeCredentialIds = byAction("revoke_member_credentials");
  const privateItemDispositionIds = byAction("delete_or_transfer_private_items");
  const preservedCompanyDataIds = byAction("preserve_company_data");
  const preservedAuditIds = byAction("preserve_audit_history");
  const clientManagedIds = byAction("client_managed");
  const applicableEntryIds = [
    ...detachMembershipIds,
    ...revokeCredentialIds,
    ...privateItemDispositionIds,
    ...clientManagedIds,
  ];
  return {
    registryVersion: COMPANY_DATA_REGISTRY_VERSION,
    totalStores: COMPANY_DATA_REGISTRY.length,
    detachMembershipIds,
    revokeCredentialIds,
    privateItemDispositionIds,
    preservedCompanyDataIds,
    preservedAuditIds,
    clientManagedIds,
    applicableEntryIds,
    entries: COMPANY_DATA_REGISTRY,
  };
}

export type CompanyDataNoteErasureCoverage = {
  readonly registryVersion: typeof COMPANY_DATA_REGISTRY_VERSION;
  readonly totalStores: number;
  readonly deleteNoteAndArtifactIds: readonly string[];
  readonly scrubCatalogOrIndexIds: readonly string[];
  readonly markErasedAndGcIds: readonly string[];
  readonly deleteJobsAndStagingIds: readonly string[];
  readonly destroyCryptoShredKeyIds: readonly string[];
  readonly recordTombstoneOrDenyIds: readonly string[];
  readonly appendOpaqueAuditIds: readonly string[];
  readonly immutableTombstoneReplayIds: readonly string[];
  readonly applicableEntryIds: readonly string[];
  readonly entries: readonly CompanyDataStoreEntry[];
};

export function getRegistryCoverageForNoteErasure(): CompanyDataNoteErasureCoverage {
  const byAction = (action: CompanyDataNoteErasureAction): readonly string[] =>
    COMPANY_DATA_REGISTRY.filter((e) => e.onNoteErasure.action === action).map((e) => e.id);
  const deleteNoteAndArtifactIds = byAction("delete_note_and_artifacts");
  const scrubCatalogOrIndexIds = byAction("scrub_catalog_or_index");
  const markErasedAndGcIds = byAction("mark_erased_and_gc_unreferenced");
  const deleteJobsAndStagingIds = byAction("delete_jobs_and_staging");
  const destroyCryptoShredKeyIds = byAction("destroy_crypto_shred_key");
  const recordTombstoneOrDenyIds = byAction("record_tombstone_or_deny");
  const appendOpaqueAuditIds = byAction("append_opaque_audit");
  const immutableTombstoneReplayIds = byAction("immutable_tombstone_replay");
  const applicableEntryIds = [
    ...deleteNoteAndArtifactIds,
    ...scrubCatalogOrIndexIds,
    ...markErasedAndGcIds,
    ...deleteJobsAndStagingIds,
    ...destroyCryptoShredKeyIds,
    ...recordTombstoneOrDenyIds,
    ...appendOpaqueAuditIds,
    ...immutableTombstoneReplayIds,
  ];
  return {
    registryVersion: COMPANY_DATA_REGISTRY_VERSION,
    totalStores: COMPANY_DATA_REGISTRY.length,
    deleteNoteAndArtifactIds,
    scrubCatalogOrIndexIds,
    markErasedAndGcIds,
    deleteJobsAndStagingIds,
    destroyCryptoShredKeyIds,
    recordTombstoneOrDenyIds,
    appendOpaqueAuditIds,
    immutableTombstoneReplayIds,
    applicableEntryIds,
    entries: COMPANY_DATA_REGISTRY,
  };
}

function escapeMdCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function renderMdTable(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = headers.map((h, i) =>
    Math.max(3, h.length, ...rows.map((row) => (row[i] ?? "").length))
  );
  const padRow = (cells: readonly string[]): string =>
    `| ${cells.map((c, i) => c.padEnd(widths[i] ?? 3)).join(" | ")} |`;
  const sepRow = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;
  return [padRow(headers), sepRow, ...rows.map(padRow)];
}

/**
 * Deterministic Markdown renderer for `docs/privacy/company-data-inventory.md`.
 * Verified in `company-data-registry.test.ts` so documentation cannot drift from code.
 */
export function renderCompanyDataInventoryMarkdown(): string {
  const orgDelete = getRegistryCoverageForOrgDelete();
  const keptItems = getKeptOnOrgDeleteDisclosureItems();
  const exportAllowlist = getExportAllowedStatePrefixes();

  const keptTable = renderMdTable(
    ["Store ID", "Name", "Policy", "Retention", "Why It Stays"],
    keptItems.map((item) => [
      `\`${escapeMdCell(item.id)}\``,
      escapeMdCell(item.name),
      `\`${escapeMdCell(item.onOrgDelete)}\``,
      `\`${escapeMdCell(item.retention)}\``,
      escapeMdCell(item.keptReason),
    ])
  );

  const fullTable = renderMdTable(
    [
      "ID",
      "Name",
      "Storage Kind",
      "Location",
      "Export Policy",
      "Visibility",
      "Retention",
      "On Org Delete",
      "On Member Removal",
      "On Note Erasure",
      "Doc Text",
      "Personal/Doc",
    ],
    COMPANY_DATA_REGISTRY.map((e) => [
      `\`${escapeMdCell(e.id)}\``,
      escapeMdCell(e.name),
      `\`${escapeMdCell(e.storageKind)}\``,
      `\`${escapeMdCell(e.location)}\``,
      `\`${escapeMdCell(e.exportPolicy)}\``,
      `\`${escapeMdCell(e.privateVisibility)}\``,
      `\`${escapeMdCell(e.retention)}\``,
      `\`${escapeMdCell(e.onOrgDelete)}\``,
      `\`${escapeMdCell(e.onMemberRemoval.action)}\``,
      `\`${escapeMdCell(e.onNoteErasure.action)}\``,
      e.containsDocText ? "yes" : "no",
      e.containsPersonalOrDocText ? "yes" : "no",
    ])
  );

  const lines: string[] = [
    "# Company Data Store Inventory",
    "",
    `> Generated from \`packages/clawql-core/src/erasure/company-data-registry.ts\` (registry version \`${COMPANY_DATA_REGISTRY_VERSION}\`). Verified by \`company-data-registry.test.ts\` so this reference cannot drift from code.`,
    "",
    "## Summary",
    "",
    `- Total registered stores: **${orgDelete.totalStores}**`,
    `- Export allowlist entries (\`exportPolicy: "allow"\`): **${COMPANY_DATA_REGISTRY.filter((e) => e.exportPolicy === "allow").length}**`,
    `- Cleaned export entries (\`exportPolicy: "allow_cleaned"\`): **${COMPANY_DATA_REGISTRY.filter((e) => e.exportPolicy === "allow_cleaned").length}**`,
    `- Separate audit export entries (\`exportPolicy: "separate_audit_export"\`): **${COMPANY_DATA_REGISTRY.filter((e) => e.exportPolicy === "separate_audit_export").length}**`,
    `- Deleted or scrubbed on company deletion: **${orgDelete.deleteIds.length + orgDelete.scrubOrgEntryIds.length + orgDelete.cryptoShredKeyIds.length}**`,
    `- Remote paired-computer cleanup command: **${orgDelete.sendRunnerCommandIds.length}**`,
    `- Kept with pre-deletion disclosure (\`kept_with_disclosure\`, zero document text): **${orgDelete.keptWithDisclosureIds.length}**`,
    `- Immutable backup / PITR with post-restore tombstone replay: **${orgDelete.immutableTombstoneReplayIds.length}**`,
    `- Client-managed (browser / customer GitHub): **${orgDelete.clientManagedIds.length}**`,
    "",
    "## Company Export Allowlist",
    "",
    "Customer company exports (`POST /org/export` / `GET /org/export`) follow this registry as the single strict allowlist (`allow` plus `allow_cleaned` entries that strip secrets/hashes/purchase tokens/batchProgress). Secrets, keys, tokens, `path-map.json`, push devices, local databases, staging files, streaming partials, runner commands, terminal buffers, preview frames/state, workspaces, repository copies, and temporary export archives are never exported.",
    "",
    ...exportAllowlist.map((prefix) => `- \`${prefix}\``),
    "",
    "## What Stays After Company Deletion (Pre-Deletion Disclosure)",
    "",
    "Records marked `kept_with_disclosure` hold **no document text** (`containsDocText: false`). Immutable encrypted backups and Postgres PITR archives age out automatically and replay out-of-band erasure tombstones on any restore.",
    "",
    ...keptTable,
    "",
    "## Complete Registry",
    "",
    ...fullTable,
    "",
  ];

  return lines.join("\n");
}

export function isApprovedKeptOrgDeleteAction(action: CompanyDataOrgDeleteAction): boolean {
  return (
    action === "kept_with_disclosure" ||
    action === "crypto_shred_key" ||
    action === "immutable_tombstone_replay"
  );
}

/**
 * Returns every Postgres, SQLite, and DuckDB table name registered across
 * `COMPANY_DATA_REGISTRY` (`postgresTables` + `sqliteTables`).
 */
export function getRegisteredDatabaseTables(): ReadonlySet<string> {
  const tables = new Set<string>();
  for (const entry of COMPANY_DATA_REGISTRY) {
    for (const tbl of entry.postgresTables ?? []) tables.add(tbl);
    for (const tbl of entry.sqliteTables ?? []) tables.add(tbl);
  }
  return tables;
}

/**
 * Returns every per-org HashiCorp Vault KV v2 secret name registered under
 * `secret/data/clawql/orgs/<orgId>/<name>`.
 */
export function getRegisteredVaultOrgSecretNames(): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of COMPANY_DATA_REGISTRY) {
    for (const name of entry.vaultSecretNames ?? []) names.add(name);
  }
  return names;
}

/**
 * Returns Postgres table names explicitly approved in `COMPANY_DATA_REGISTRY`
 * to retain rows referencing an erased `orgId` (`kept_with_disclosure`,
 * `crypto_shred_key`, or `immutable_tombstone_replay`).
 */
export function getApprovedKeptOrgDeletePostgresTables(): ReadonlySet<string> {
  const tables = new Set<string>();
  for (const entry of COMPANY_DATA_REGISTRY) {
    if (!isApprovedKeptOrgDeleteAction(entry.onOrgDelete)) continue;
    for (const tbl of entry.postgresTables ?? []) tables.add(tbl);
  }
  return tables;
}

/**
 * Returns true iff a `clawql_state` or filesystem relative path maps to a
 * `COMPANY_DATA_REGISTRY` entry explicitly approved to retain an erased `orgId`
 * after organization deletion (e.g. `Auth/account-deletion-jobs.json`,
 * `Dashboard/runner-pending-org-wipe/<runnerId>.json`, `Dashboard/audit-chain.jsonl`,
 * `Payments/audit.meta.json`).
 */
export function isOrgIdAllowedInStatePathAfterOrgDelete(relPath: string): boolean {
  const entry = findCompanyDataStoreForStatePath(relPath);
  if (!entry) return false;
  return (
    isApprovedKeptOrgDeleteAction(entry.onOrgDelete) || entry.onOrgDelete === "send_runner_command"
  );
}

export class CompanyDataRegistryService extends Context.Service<
  CompanyDataRegistryService,
  {
    readonly version: typeof COMPANY_DATA_REGISTRY_VERSION;
    readonly entries: readonly CompanyDataStoreEntry[];
    readonly getEntry: typeof getCompanyDataStoreEntry;
    readonly assertRegisteredIds: typeof assertRegisteredCompanyDataStoreIds;
    readonly findForStatePath: typeof findCompanyDataStoreForStatePath;
    readonly getExportAllowedStatePrefixes: typeof getExportAllowedStatePrefixes;
    readonly isPathAllowedForCompanyExport: typeof isPathAllowedForCompanyExport;
    readonly getKeptOnOrgDeleteDisclosureItems: typeof getKeptOnOrgDeleteDisclosureItems;
    readonly getRegisteredDatabaseTables: typeof getRegisteredDatabaseTables;
    readonly getRegisteredVaultOrgSecretNames: typeof getRegisteredVaultOrgSecretNames;
    readonly getApprovedKeptOrgDeletePostgresTables: typeof getApprovedKeptOrgDeletePostgresTables;
    readonly isOrgIdAllowedInStatePathAfterOrgDelete: typeof isOrgIdAllowedInStatePathAfterOrgDelete;
    readonly getOrgDeleteCoverage: typeof getRegistryCoverageForOrgDelete;
    readonly getMemberRemovalCoverage: typeof getRegistryCoverageForMemberRemoval;
    readonly getNoteErasureCoverage: typeof getRegistryCoverageForNoteErasure;
  }
>()("clawql/CompanyDataRegistryService") {}

export const CompanyDataRegistryLive = Layer.succeed(CompanyDataRegistryService, {
  version: COMPANY_DATA_REGISTRY_VERSION,
  entries: COMPANY_DATA_REGISTRY,
  getEntry: getCompanyDataStoreEntry,
  assertRegisteredIds: assertRegisteredCompanyDataStoreIds,
  findForStatePath: findCompanyDataStoreForStatePath,
  getExportAllowedStatePrefixes,
  isPathAllowedForCompanyExport,
  getKeptOnOrgDeleteDisclosureItems,
  getRegisteredDatabaseTables,
  getRegisteredVaultOrgSecretNames,
  getApprovedKeptOrgDeletePostgresTables,
  isOrgIdAllowedInStatePathAfterOrgDelete,
  getOrgDeleteCoverage: getRegistryCoverageForOrgDelete,
  getMemberRemovalCoverage: getRegistryCoverageForMemberRemoval,
  getNoteErasureCoverage: getRegistryCoverageForNoteErasure,
});
