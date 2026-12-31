/**
 * What stays after an organization is deleted, in plain words, for the delete screen.
 * `org-delete.test.ts` fails when a kept store in the company data list has no entry here.
 * Free of server imports so the Settings page can use it.
 */
export type KeptAfterOrgDelete = {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  /** Entries of the company data list that this line covers. */
  readonly storeIds: readonly string[];
};

export const KEPT_AFTER_ORG_DELETE: readonly KeptAfterOrgDelete[] = [
  {
    id: "audit",
    title: "Audit records",
    detail: "That an action took place, and when. The details in them can no longer be read.",
    storeIds: [
      "pg.clawql_audit_chain",
      "pg.gateway_worm",
      "state.sys.worm_audit_meta",
      "fs.audit_jsonl_and_host_worm",
      "obj.remote_audit_worm_bucket",
    ],
  },
  {
    id: "invoices",
    title: "Invoices and billing records",
    detail: "Past invoices and tax records. Your Stripe customer and subscriptions are deleted.",
    storeIds: ["ext.stripe_billing", "pg.payments_audit_worm"],
  },
  {
    id: "deletion-job",
    title: "The record of this deletion",
    detail:
      "The deletion job and its certificate, and a list of what was erased so that restoring a backup cannot bring it back.",
    storeIds: [
      "state.sys.account_deletion_jobs",
      "pg.clawql_erasure_tombstones",
      "obj.out_of_band_erasure_tombstones",
    ],
  },
  {
    id: "backups",
    title: "Encrypted backups, for up to 35 days",
    detail: "They expire on their own. These are the only copies that can still hold document text.",
    storeIds: ["obj.daily_encrypted_backups", "obj.postgres_wal_pitr"],
  },
  {
    id: "messages",
    title: "Event messages, server logs and sent emails",
    detail:
      "Event messages expire after 7 days. Logs and email delivery records expire on their own schedule. They hold no document text.",
    storeIds: [
      "nats.clawql_events",
      "telemetry.server_logs_traces_errors",
      "comms.transactional_emails",
    ],
  },
  {
    id: "connected-apps",
    title: "The app listing at connected services",
    detail:
      "We delete our access. A connected service may still list the app until you remove it there.",
    storeIds: ["ext.oauth_providers"],
  },
];
