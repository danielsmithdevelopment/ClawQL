import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  isDiskOnlySecretStatePath,
  isPostgresAllowlistedStatePath,
} from "../utils/postgres-json-state.js";
import {
  COMPANY_DATA_REGISTRY,
  COMPANY_DATA_REGISTRY_VERSION,
  assertRegisteredCompanyDataStoreIds,
  findCompanyDataStoreForStatePath,
  getCompanyDataStoreEntry,
  getExportAllowedStatePrefixes,
  getKeptOnOrgDeleteDisclosureItems,
  getRegistryCoverageForMemberRemoval,
  getRegistryCoverageForNoteErasure,
  getRegistryCoverageForOrgDelete,
  isPathAllowedForCompanyExport,
  renderCompanyDataInventoryMarkdown,
  type CompanyDataStorageKind,
} from "./company-data-registry.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../../..");
const POSTGRES_STATE_SRC_PATH = join(
  REPO_ROOT,
  "packages/clawql-core/src/utils/postgres-json-state.ts"
);
const INVENTORY_DOC_PATH = join(REPO_ROOT, "docs/privacy/company-data-inventory.md");

function parsePostgresStateSource(): {
  readonly tables: readonly string[];
  readonly stateFiles: readonly string[];
  readonly allowlistRegexStrings: readonly string[];
  readonly diskSecretBasenames: readonly string[];
  readonly diskSecretPrefixes: readonly string[];
} {
  const src = readFileSync(POSTGRES_STATE_SRC_PATH, "utf8");

  // 1. Resolve table name constants (`export const CLAWQL_*_TABLE = "..."`)
  const tableConsts = new Map<string, string>();
  for (const m of src.matchAll(/export const (CLAWQL_[A-Z0-9_]+_TABLE)\s*=\s*"([^"]+)"/g)) {
    if (m[1] && m[2]) tableConsts.set(m[1], m[2]);
  }

  // Extract every `CREATE TABLE [IF NOT EXISTS] ...`
  const tables = new Set<string>();
  for (const m of src.matchAll(
    /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\$\{([A-Z0-9_]+)\}|(?:public\.)?([a-z0-9_]+))/gi
  )) {
    if (m[1]) {
      const resolved = tableConsts.get(m[1]);
      if (!resolved) {
        throw new Error(`Unable to resolve CREATE TABLE constant: ${m[1]}`);
      }
      tables.add(resolved);
    } else if (m[2]) {
      tables.add(m[2]);
    }
  }

  // 2. Extract every literal entry in `const POSTGRES_STATE_FILES = new Set([...])`
  const setMatch = src.match(/const POSTGRES_STATE_FILES\s*=\s*new Set\(\[([\s\S]*?)\]\);/);
  if (!setMatch?.[1]) {
    throw new Error("Could not find POSTGRES_STATE_FILES in postgres-json-state.ts");
  }
  const stateFiles = [...setMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]!);

  // 3. Extract every regex in `function matchesAllowlistedPattern`
  const fnMatch = src.match(/function matchesAllowlistedPattern\([\s\S]*?\n\}/);
  if (!fnMatch?.[0]) {
    throw new Error("Could not find matchesAllowlistedPattern in postgres-json-state.ts");
  }
  const allowlistRegexStrings = [...fnMatch[0].matchAll(/if\s*\(\/(.+?)\/\.test\(rel\)\)/g)].map(
    (m) => m[1]!
  );

  // 4. Extract basenames and directory prefixes in `isDiskOnlySecretStatePath`
  const secretFnMatch = src.match(/export function isDiskOnlySecretStatePath[\s\S]*?\n\}/);
  if (!secretFnMatch?.[0]) {
    throw new Error("Could not find isDiskOnlySecretStatePath in postgres-json-state.ts");
  }
  const diskSecretBasenames = [...secretFnMatch[0].matchAll(/base\s*===\s*"([^"]+)"/g)].map(
    (m) => m[1]!
  );
  const diskSecretPrefixes = [...secretFnMatch[0].matchAll(/rel\.startsWith\("([^"]+\/)"\)/g)].map(
    (m) => m[1]!
  );

  return {
    tables: [...tables].sort(),
    stateFiles,
    allowlistRegexStrings,
    diskSecretBasenames,
    diskSecretPrefixes,
  };
}

/**
 * Turn a regex from `matchesAllowlistedPattern` into concrete sample path(s)
 * so adding any new allowlisted regex immediately forces registry coverage.
 */
function samplePathsForAllowlistRegex(regexSource: string): readonly string[] {
  const cleaned = regexSource
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/\\\//g, "/")
    .replace(/\\\./g, ".");

  // Expand simple `(a|b|c)` alternations into one sample per branch.
  const altMatch = cleaned.match(/\(([^()|]+(?:\|[^()|]+)+)\)/);
  if (altMatch?.[1]) {
    return altMatch[1]
      .split("|")
      .map((branch) => cleaned.replace(altMatch[0], branch).replace(/\[\^\/\]\+/g, "sample_id"));
  }
  return [cleaned.replace(/\[\^\/\]\+/g, "sample_id")];
}

describe("COMPANY_DATA_REGISTRY integrity (T35-2)", () => {
  it("has unique non-empty IDs and covers all 12 storage kinds", () => {
    const ids = COMPANY_DATA_REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of COMPANY_DATA_REGISTRY) {
      expect(entry.id.trim().length).toBeGreaterThan(0);
      expect(entry.name.trim().length).toBeGreaterThan(0);
      expect(entry.location.trim().length).toBeGreaterThan(0);
      expect(entry.retentionDescription.trim().length).toBeGreaterThan(0);
      expect(entry.onMemberRemoval.detail.trim().length).toBeGreaterThan(0);
      expect(entry.onNoteErasure.detail.trim().length).toBeGreaterThan(0);
      if (entry.containsDocText) {
        expect(entry.containsPersonalOrDocText).toBe(true);
      }
    }

    const expectedKinds: readonly CompanyDataStorageKind[] = [
      "postgres_table",
      "clawql_state_org",
      "clawql_state_system",
      "filesystem",
      "object_store",
      "vault",
      "external",
      "nats",
      "customer_computer",
      "browser",
      "telemetry",
      "ephemeral_processor",
    ];
    const presentKinds = new Set(COMPANY_DATA_REGISTRY.map((e) => e.storageKind));
    for (const kind of expectedKinds) {
      expect(presentKinds.has(kind), `missing storageKind: ${kind}`).toBe(true);
    }
  });

  it("registers every CREATE TABLE in postgres-json-state.ts", () => {
    const parsed = parsePostgresStateSource();
    expect(parsed.tables.length).toBeGreaterThanOrEqual(6);

    const registeredTables = new Set<string>();
    for (const entry of COMPANY_DATA_REGISTRY) {
      for (const tbl of entry.postgresTables ?? []) {
        registeredTables.add(tbl);
      }
    }

    const missing = parsed.tables.filter((t) => !registeredTables.has(t));
    expect(missing, `unregistered Postgres tables: ${missing.join(", ")}`).toEqual([]);
  });

  it("registers every file in POSTGRES_STATE_FILES and every regex in matchesAllowlistedPattern", () => {
    const parsed = parsePostgresStateSource();
    const fakeHome = "/tmp/clawql-registry-test-home";

    const missingFiles: string[] = [];
    for (const rel of parsed.stateFiles) {
      expect(isPostgresAllowlistedStatePath(join(fakeHome, rel), fakeHome)).toBe(true);
      if (!findCompanyDataStoreForStatePath(rel)) {
        missingFiles.push(rel);
      }
    }
    expect(missingFiles, `unregistered POSTGRES_STATE_FILES: ${missingFiles.join(", ")}`).toEqual(
      []
    );

    const missingPatterns: string[] = [];
    for (const rx of parsed.allowlistRegexStrings) {
      const samples = samplePathsForAllowlistRegex(rx);
      for (const sample of samples) {
        expect(
          isPostgresAllowlistedStatePath(join(fakeHome, sample), fakeHome),
          `sample ${sample} should match allowlist regex /${rx}/`
        ).toBe(true);
        if (!findCompanyDataStoreForStatePath(sample)) {
          missingPatterns.push(`${sample} (/${rx}/)`);
        }
      }
    }
    expect(
      missingPatterns,
      `unregistered allowlisted patterns: ${missingPatterns.join(", ")}`
    ).toEqual([]);
  });

  it("registers every disk-only secret store in isDiskOnlySecretStatePath and marks all as never_export", () => {
    const parsed = parsePostgresStateSource();
    const fakeHome = "/tmp/clawql-registry-test-home";

    for (const base of parsed.diskSecretBasenames) {
      const sample = `orgs/org_test/${base}`;
      expect(isDiskOnlySecretStatePath(join(fakeHome, sample), fakeHome)).toBe(true);
      const entry = findCompanyDataStoreForStatePath(sample);
      expect(entry, `disk-only secret file ${base} must be registered`).toBeDefined();
      expect(entry?.exportPolicy, `secret file ${base} must be never_export`).toBe("never_export");
      expect(isPathAllowedForCompanyExport(sample)).toBe(false);
    }

    for (const prefix of parsed.diskSecretPrefixes) {
      const sample = `${prefix}item-1.json`;
      expect(isDiskOnlySecretStatePath(join(fakeHome, sample), fakeHome)).toBe(true);
      const entry = findCompanyDataStoreForStatePath(sample);
      expect(entry, `disk-only secret prefix ${prefix} must be registered`).toBeDefined();
      expect(entry?.exportPolicy, `secret prefix ${prefix} must be never_export`).toBe(
        "never_export"
      );
      expect(isPathAllowedForCompanyExport(sample)).toBe(false);
    }

    // `vault/*.json` catch-all in isDiskOnlySecretStatePath
    for (const vaultSample of [
      "vault/connection-secrets.json",
      "vault/providers.json",
      "vault/secrets-manager.json",
      "vault/custom-secret.json",
    ]) {
      expect(isDiskOnlySecretStatePath(join(fakeHome, vaultSample), fakeHome)).toBe(true);
      const entry = findCompanyDataStoreForStatePath(vaultSample);
      expect(entry).toBeDefined();
      expect(entry?.exportPolicy).toBe("never_export");
      expect(isPathAllowedForCompanyExport(vaultSample)).toBe(false);
    }
  });

  it("enforces keptReason and containsDocText === false on every kept_with_disclosure entry", () => {
    const keptEntries = COMPANY_DATA_REGISTRY.filter(
      (e) => e.onOrgDelete === "kept_with_disclosure"
    );
    expect(keptEntries.length).toBeGreaterThan(0);
    for (const entry of keptEntries) {
      expect(
        entry.keptReason && entry.keptReason.trim().length > 0,
        `${entry.id} must declare a non-empty keptReason`
      ).toBe(true);
      expect(
        entry.containsDocText,
        `${entry.id} is kept_with_disclosure and MUST NOT hold document text`
      ).toBe(false);
    }

    const immutableEntries = COMPANY_DATA_REGISTRY.filter(
      (e) => e.onOrgDelete === "immutable_tombstone_replay"
    );
    expect(immutableEntries.length).toBeGreaterThanOrEqual(2);
    for (const entry of immutableEntries) {
      expect(
        entry.keptReason && entry.keptReason.trim().length > 0,
        `${entry.id} must declare a non-empty keptReason`
      ).toBe(true);
    }

    const cryptoShredAuditDisclosureEntries = COMPANY_DATA_REGISTRY.filter(
      (e) => e.onOrgDelete === "crypto_shred_key" && Boolean(e.keptReason?.trim())
    );
    expect(cryptoShredAuditDisclosureEntries.length).toBeGreaterThanOrEqual(4);
    for (const entry of cryptoShredAuditDisclosureEntries) {
      expect(
        entry.containsDocText,
        `${entry.id} is crypto-shredded audit and MUST NOT hold document text`
      ).toBe(false);
    }

    const disclosureItems = getKeptOnOrgDeleteDisclosureItems();
    expect(disclosureItems.length).toBe(
      keptEntries.length + immutableEntries.length + cryptoShredAuditDisclosureEntries.length
    );
    for (const item of disclosureItems) {
      expect(item.keptReason.trim().length).toBeGreaterThan(0);
      if (item.onOrgDelete === "kept_with_disclosure" || item.onOrgDelete === "crypto_shred_key") {
        expect(item.containsDocText).toBe(false);
      }
    }
  });

  it("forbids exportPolicy === allow on all secret, DB, staging, terminal, preview, partial, command, export-artifact, and workspace entries", () => {
    const cleanedIds = [
      "pg.clawql_document_jobs",
      "fs.document_jobs_disk",
      "state.org.org_credits",
      "state.org.api_keys",
      "state.org.runners",
    ];
    for (const id of cleanedIds) {
      const entry = getCompanyDataStoreEntry(id);
      expect(entry, `missing cleaned export entry ${id}`).toBeDefined();
      expect(entry?.exportPolicy, `${id} must be exportPolicy: allow_cleaned`).toBe(
        "allow_cleaned"
      );
    }

    const forbiddenIds = [
      "pg.clawql_document_staging",
      "pg.clawql_preview_frames",
      "state.org.org_exports",
      "fs.org_export_artifacts",
      "state.org.agent_chat_terminals",
      "state.org.agent_chat_terminal_chunks",
      "state.org.agent_chat_terminal_cleanup",
      "state.org.agent_chat_previews",
      "state.org.agent_chat_partials",
      "state.org.agent_chat_cloud_turn",
      "state.org.agent_chat_control_results",
      "state.org.runner_channel",
      "state.org.webauthn_and_passkey_recovery",
      "state.org.inference_virtual_keys",
      "fs.documents_staging",
      "fs.crypto_shred_keys_and_path_map",
      "fs.local_sqlite_and_duckdb",
      "fs.vault_connection_and_provider_secrets",
      "fs.push_devices",
      "fs.console_sessions_and_challenges",
      "fs.automations_and_repos_and_acp",
      "fs.pending_and_density_bags",
      "fs.agent_checkpoints_and_workspaces",
      "vault.hashicorp_connection_secrets",
      "vault.hashicorp_audit_key",
    ];
    for (const id of forbiddenIds) {
      const entry = getCompanyDataStoreEntry(id);
      expect(entry, `missing expected entry ${id}`).toBeDefined();
      expect(entry?.exportPolicy, `${id} must be never_export`).toBe("never_export");
    }

    expect(getCompanyDataStoreEntry("state.org.org_exports")?.retention).toBe("24h_ttl");
    expect(getCompanyDataStoreEntry("state.org.org_exports")?.onOrgDelete).toBe("delete");
    expect(getCompanyDataStoreEntry("fs.org_export_artifacts")?.retention).toBe("24h_ttl");
    expect(getCompanyDataStoreEntry("fs.org_export_artifacts")?.onOrgDelete).toBe("delete");

    // Strict allowlist path checks
    const forbiddenPaths = [
      ".clawql/path-map.json",
      ".clawql/note-keys/note_123.key",
      ".clawql/worm-hmac/vault.key",
      "vault/connection-secrets.json",
      "vault/providers.json",
      "vault/secrets-manager.json",
      "Connections/oauth-pending.json",
      "Auth/push-devices.json",
      "Auth/document-jobs/.queue.lock",
      "Documents/.staging/job_1.pdf",
      "Documents/.staging/job_1-pages/page-1.png",
      "memory.db",
      "Memory/memory.db-wal",
      "ontology.db",
      "catalog.sqlite",
      "schedule.db",
      "lab/matters.duckdb",
      "Dashboard/agent-chat-partials/acs_1.json",
      "Dashboard/agent-chat-cloud-turn/acs_1.json",
      "Dashboard/agent-chat-control-results/req_1.json",
      "Dashboard/runner-channel/run_1/commands.json",
      "Dashboard/agent-chat-terminals/acs_1.json",
      "Dashboard/agent-chat-terminal-chunks/acs_1/pty1_0.json",
      "Dashboard/agent-chat-terminal-cleanup/acs_1.json",
      "Dashboard/agent-chat-previews/acs_1.json",
      "Dashboard/agent-checkpoints/acs_1/ckpt_1.json",
      "Dashboard/agent-workspaces/acs_1/README.md",
      "Dashboard/repo-bases/repo_1/HEAD",
      "Dashboard/pi-agent/state.json",
      "Dashboard/console-sessions/user_1.json",
      "Dashboard/approve-challenges/abc.json",
      "Dashboard/agent-chat-automations.json",
      "Dashboard/org-exports/exp_123.json",
      ".exports/exp_123.zip.enc",
      "../etc/passwd",
      "unknown-unregistered-file.json",
    ];
    for (const p of forbiddenPaths) {
      expect(isPathAllowedForCompanyExport(p), `${p} must be rejected by export allowlist`).toBe(
        false
      );
      expect(
        isPathAllowedForCompanyExport(`orgs/org_acme/${p}`),
        `orgs/org_acme/${p} must be rejected by export allowlist`
      ).toBe(false);
    }

    const allowedPaths = [
      "Memory/eng/architecture.md",
      "Memory/index.md",
      "Memory/log.md",
      `Documents/${"a".repeat(64)}.pdf`,
      `Documents/pages/${"b".repeat(64)}/page-1.png`,
      "Auth/memory-uploads.json",
      "Auth/review-evidence.json",
      "Auth/api-keys.json",
      "Auth/document-jobs/job_1.json",
      "Payments/org-credits.json",
      "Dashboard/runners.json",
      "Dashboard/agent-sessions.json",
      "Dashboard/agent-sessions/acs_123.json",
      "Dashboard/settings.json",
      "Dashboard/data-policy.json",
      "Dashboard/usage-limits.json",
      "Dashboard/agent-models.json",
      "Dashboard/local-inference.json",
      "Connections/accounts.json",
      "sources/stripe/openapi.json",
    ];
    for (const p of allowedPaths) {
      expect(isPathAllowedForCompanyExport(p), `${p} should be allowed by export allowlist`).toBe(
        true
      );
      expect(
        isPathAllowedForCompanyExport(`orgs/org_acme/${p}`),
        `orgs/org_acme/${p} should be allowed by export allowlist`
      ).toBe(true);
    }

    const prefixes = getExportAllowedStatePrefixes();
    expect(prefixes).toContain("Memory/");
    expect(prefixes).toContain("Documents/");
    expect(prefixes).toContain("Dashboard/agent-sessions/");
    expect(prefixes).toContain("Auth/api-keys.json");
    expect(prefixes).toContain("Payments/org-credits.json");
    expect(prefixes).toContain("Dashboard/runners.json");
    expect(prefixes).toContain("Auth/document-jobs/");
    expect(prefixes).not.toContain(".clawql/path-map.json");
    expect(prefixes).not.toContain("Dashboard/org-exports/");
  });

  it("includes all 6 previously missing categories plus #1951 preview stores", () => {
    expect(getCompanyDataStoreEntry("nats.clawql_events")?.storageKind).toBe("nats");
    expect(getCompanyDataStoreEntry("nats.clawql_events")?.retention).toBe("7d_nats_stream");
    expect(getCompanyDataStoreEntry("runner.customer_computer_files")?.storageKind).toBe(
      "customer_computer"
    );
    expect(getCompanyDataStoreEntry("runner.customer_computer_files")?.onOrgDelete).toBe(
      "send_runner_command"
    );
    expect(getCompanyDataStoreEntry("telemetry.server_logs_traces_errors")?.storageKind).toBe(
      "telemetry"
    );
    expect(getCompanyDataStoreEntry("comms.transactional_emails")?.storageKind).toBe("external");
    expect(getCompanyDataStoreEntry("browser.client_storage")?.storageKind).toBe("browser");
    expect(getCompanyDataStoreEntry("ephemeral.docling_tmp")?.storageKind).toBe(
      "ephemeral_processor"
    );
    expect(getCompanyDataStoreEntry("pg.clawql_preview_frames")?.retention).toBe("30s_ttl");
    expect(getCompanyDataStoreEntry("state.org.agent_chat_previews")?.exportPolicy).toBe(
      "never_export"
    );
  });

  it("exposes coverage helpers and validates store IDs", () => {
    const orgCov = getRegistryCoverageForOrgDelete();
    expect(orgCov.registryVersion).toBe(COMPANY_DATA_REGISTRY_VERSION);
    expect(orgCov.totalStores).toBe(COMPANY_DATA_REGISTRY.length);
    const totalPartitioned =
      orgCov.deleteIds.length +
      orgCov.scrubOrgEntryIds.length +
      orgCov.cryptoShredKeyIds.length +
      orgCov.sendRunnerCommandIds.length +
      orgCov.keptWithDisclosureIds.length +
      orgCov.immutableTombstoneReplayIds.length +
      orgCov.clientManagedIds.length;
    expect(totalPartitioned).toBe(orgCov.totalStores);

    const memberCov = getRegistryCoverageForMemberRemoval();
    expect(memberCov.revokeCredentialIds).toContain("state.org.api_keys");
    expect(memberCov.revokeCredentialIds).toContain("state.org.runners");
    expect(memberCov.revokeCredentialIds).toContain("fs.push_devices");
    expect(memberCov.revokeCredentialIds).toContain("fs.console_sessions_and_challenges");
    expect(memberCov.detachMembershipIds).toContain("state.sys.identities");
    expect(memberCov.detachMembershipIds).toContain("state.org.org_credits");
    expect(memberCov.preservedAuditIds).toContain("pg.clawql_audit_chain");

    const noteCov = getRegistryCoverageForNoteErasure();
    expect(noteCov.deleteNoteAndArtifactIds).toContain("fs.memory_notes");
    expect(noteCov.markErasedAndGcIds).toContain("fs.documents_originals");
    expect(noteCov.markErasedAndGcIds).toContain("fs.documents_page_images");
    expect(noteCov.deleteJobsAndStagingIds).toContain("pg.clawql_document_jobs");
    expect(noteCov.deleteJobsAndStagingIds).toContain("pg.clawql_document_staging");
    expect(noteCov.destroyCryptoShredKeyIds).toContain("fs.crypto_shred_keys_and_path_map");
    expect(noteCov.recordTombstoneOrDenyIds).toContain("pg.clawql_erasure_tombstones");

    expect(
      assertRegisteredCompanyDataStoreIds(["fs.memory_notes", "fs.memory_notes", "pg.clawql_state"])
    ).toEqual(["fs.memory_notes", "pg.clawql_state"]);
    expect(() => assertRegisteredCompanyDataStoreIds(["not.a.real.store"])).toThrow(
      /Unregistered company data store/
    );
  });

  it("keeps docs/privacy/company-data-inventory.md synchronized with COMPANY_DATA_REGISTRY", () => {
    const onDisk = readFileSync(INVENTORY_DOC_PATH, "utf8");
    expect(onDisk).toBe(renderCompanyDataInventoryMarkdown());
  });
});
