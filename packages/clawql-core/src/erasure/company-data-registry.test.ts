import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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
  getApprovedKeptOrgDeletePostgresTables,
  getCompanyDataStoreEntry,
  getExportAllowedStatePrefixes,
  getKeptOnOrgDeleteDisclosureItems,
  getRegisteredDatabaseTables,
  getRegisteredVaultOrgSecretNames,
  getRegistryCoverageForMemberRemoval,
  getRegistryCoverageForNoteErasure,
  getRegistryCoverageForOrgDelete,
  isOrgIdAllowedInStatePathAfterOrgDelete,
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

// =============================================================================
// T35-4: Repo-Wide Static & Runtime "New Store Without Registry Entry" Gate
// =============================================================================

type ScannedSourceFile = {
  readonly relPath: string;
  readonly content: string;
};

const REPO_SCAN_ROOTS = ["packages", "src", "apps/dashboard/src"] as const;
const REPO_SCAN_SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  "coverage",
  ".turbo",
  "artifacts",
  "testdata",
]);
const MANAGED_STATE_PREFIX_ROOTS = new Set([
  "Dashboard",
  "Auth",
  "Connections",
  "Documents",
  "Payments",
  "Memory",
  "vault",
]);

function collectRepoProductionSources(
  repoRoot: string,
  extraDirs: readonly string[] = []
): readonly ScannedSourceFile[] {
  const out: ScannedSourceFile[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (REPO_SCAN_SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        /\.(ts|tsx|mjs|js|sql|hcl)$/.test(entry.name) &&
        !/\.(test|spec)\.(ts|tsx|mjs|js)$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts")
      ) {
        out.push({
          relPath: relative(repoRoot, full).split("\\").join("/"),
          content: readFileSync(full, "utf8"),
        });
      }
    }
  };
  for (const relDir of [...REPO_SCAN_ROOTS, ...extraDirs]) {
    walk(join(repoRoot, relDir));
  }
  return out;
}

function findUnregisteredCreateTables(
  sources: readonly ScannedSourceFile[],
  registeredTables: ReadonlySet<string>
): {
  readonly discovered: ReadonlyMap<string, readonly string[]>;
  readonly unregistered: readonly { readonly table: string; readonly files: readonly string[] }[];
} {
  const tableConsts = new Map<string, string>();
  for (const file of sources) {
    for (const m of file.content.matchAll(
      /(?:export\s+)?const\s+([A-Z0-9_]+_TABLE)\s*=\s*["']([^"']+)["']/g
    )) {
      if (m[1] && m[2]) tableConsts.set(m[1], m[2]);
    }
  }

  const discovered = new Map<string, Set<string>>();
  for (const file of sources) {
    for (const m of file.content.matchAll(
      /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\$\{([A-Z0-9_]+)\}|(?:public\.)?([a-z][a-z0-9_]*))/gi
    )) {
      const table = m[1] ? (tableConsts.get(m[1]) ?? `UNRESOLVED_CONST:${m[1]}`) : m[2]!;
      let files = discovered.get(table);
      if (!files) {
        files = new Set<string>();
        discovered.set(table, files);
      }
      files.add(file.relPath);
    }
  }

  const discoveredMap = new Map<string, readonly string[]>(
    [...discovered.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([table, files]) => [table, [...files].sort()])
  );
  const unregistered = [...discoveredMap.entries()]
    .filter(([table]) => !registeredTables.has(table))
    .map(([table, files]) => ({ table, files }));

  return { discovered: discoveredMap, unregistered };
}

function resolveSegmentExpr(
  rawExpr: string,
  stringConsts: ReadonlyMap<string, string>
): { readonly value: string; readonly isLiteral: boolean } | null {
  const expr = rawExpr.trim();
  if (!expr || expr.startsWith("...")) return null;
  const lit = expr.match(/^["']([^"']+)["']$/);
  if (lit?.[1]) return { value: lit[1], isLiteral: true };
  if (/^[A-Z][A-Z0-9_]*$/.test(expr) && stringConsts.has(expr)) {
    return { value: stringConsts.get(expr)!, isLiteral: true };
  }
  const tpl = expr.match(/^`([^`]+)`$/);
  if (tpl?.[1]) {
    const replaced = tpl[1].replace(/\$\{[^}]+\}/g, "sample_id");
    return { value: replaced, isLiteral: false };
  }
  if (expr.includes(".json")) return { value: "sample_id.json", isLiteral: false };
  if (expr.includes(".jsonl")) return { value: "sample_id.jsonl", isLiteral: false };
  if (expr.includes(".md")) return { value: "sample_id.md", isLiteral: false };
  if (expr.includes(".png")) return { value: "page-1.png", isLiteral: false };
  return { value: "sample_id", isLiteral: false };
}

function normalizeCandidateStateSample(rawPath: string): string {
  const clean = rawPath.replace(/\/+/g, "/").replace(/^\/+/, "");
  if (/\.[a-z0-9][a-z0-9_-]{0,12}$/i.test(clean) && !clean.endsWith("/")) return clean;
  const base = clean.replace(/\/+$/, "");
  if (base === "Memory" || base.startsWith("Memory/")) return `${base}/sample_id.md`;
  if (base === "Documents") return `Documents/${"a".repeat(64)}.pdf`;
  if (base === "Payments/credits-history") {
    return "Payments/credits-history/sample_id/sample_id.json";
  }
  if (base === "Payments/tax-evidence/sample_id") {
    return "Payments/tax-evidence/sample_id/evidence.json";
  }
  if (base === "Dashboard/agent-chat-terminal-chunks/sample_id") {
    return "Dashboard/agent-chat-terminal-chunks/sample_id/pty1_1.json";
  }
  if (base === "Dashboard/runner-channel/sample_id/sample_id") {
    return "Dashboard/runner-channel/sample_id/commands.json";
  }
  if (
    base === "Dashboard/agent-workspaces/sample_id" ||
    base === "Dashboard/repo-bases/sample_id"
  ) {
    return `${base}/README.md`;
  }
  return `${base}/sample_id.json`;
}

function findUnregisteredManagedStatePaths(sources: readonly ScannedSourceFile[]): {
  readonly discovered: ReadonlyMap<string, readonly string[]>;
  readonly unregistered: readonly { readonly path: string; readonly files: readonly string[] }[];
} {
  const stringConsts = new Map<string, string>([
    ["PRIVATE_THREAD_FILE", "agent-chat-private-threads.json"],
  ]);
  for (const file of sources) {
    for (const m of file.content.matchAll(
      /(?:export\s+)?const\s+([A-Z][A-Z0-9_]+)\s*=\s*["']([A-Za-z0-9._/-]+)["']/g
    )) {
      if (m[1] && m[2]) stringConsts.set(m[1], m[2]);
    }
  }

  const discovered = new Map<string, Set<string>>();
  const record = (candidate: string, relPath: string): void => {
    const sample = normalizeCandidateStateSample(candidate);
    let files = discovered.get(sample);
    if (!files) {
      files = new Set<string>();
      discovered.set(sample, files);
    }
    files.add(relPath);
  };

  for (const file of sources) {
    const usesStateWriteHelper =
      /(resolveManagedStorePathEffect|writeJsonObjectFileAtomic|updateJsonObject)/.test(
        file.content
      ) || file.relPath === "packages/clawql-payments/src/config/paths.ts";
    if (!usesStateWriteHelper) continue;

    // 1. `resolveManagedStorePathEffect({ ..., segments: [...] })`
    for (const m of file.content.matchAll(
      /resolveManagedStorePathEffect\s*\(\s*\{[\s\S]*?segments\s*:\s*\[([\s\S]*?)\]/g
    )) {
      const rawSegs = (m[1] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (rawSegs.length === 0) continue;
      const first = resolveSegmentExpr(rawSegs[0]!, stringConsts);
      if (!first || !first.isLiteral || !MANAGED_STATE_PREFIX_ROOTS.has(first.value)) continue;
      const resolved = rawSegs
        .map((s) => resolveSegmentExpr(s, stringConsts))
        .filter((r): r is NonNullable<typeof r> => r !== null);
      if (resolved.length === 2 && !resolved[1]!.isLiteral && resolved[1]!.value === "sample_id") {
        // Generic helper like `segments: ["Dashboard", relPath]` has no concrete store prefix.
        continue;
      }
      record(resolved.map((r) => r.value).join("/"), file.relPath);
    }

    // 2. `join(..., "Dashboard" | "Auth" | ... , ...)` and `join(resolvePaymentsDir(...), ...)`
    for (const m of file.content.matchAll(/\bjoin\s*\(([^()]*?(?:\([^()]*\)[^()]*?)*)\)/g)) {
      const args = (m[1] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (args.length < 2) continue;

      if (/^resolvePaymentsDir\s*\(/.test(args[0]!)) {
        const tail = args
          .slice(1)
          .map((s) => resolveSegmentExpr(s, stringConsts))
          .filter((r): r is NonNullable<typeof r> => r !== null);
        if (tail.length > 0 && tail[0]!.isLiteral) {
          record(["Payments", ...tail.map((r) => r.value)].join("/"), file.relPath);
        }
        continue;
      }

      for (let i = 0; i < args.length; i++) {
        const seg = resolveSegmentExpr(args[i]!, stringConsts);
        if (!seg || !seg.isLiteral || !MANAGED_STATE_PREFIX_ROOTS.has(seg.value)) continue;
        const tail = args
          .slice(i)
          .map((s) => resolveSegmentExpr(s, stringConsts))
          .filter((r): r is NonNullable<typeof r> => r !== null);
        if (tail.length < 2) break;
        if (tail.length === 2 && !tail[1]!.isLiteral && tail[1]!.value === "sample_id") {
          break;
        }
        record(tail.map((r) => r.value).join("/"), file.relPath);
        break;
      }
    }

    // 3. Literal relative paths under the 7 managed roots
    for (const m of file.content.matchAll(
      /["'`]((?:Dashboard|Auth|Connections|Documents|Payments|Memory|vault)\/[A-Za-z0-9._/-]+(?:\.json|\.jsonl|\.md|\/))["'`]/g
    )) {
      if (m[1]) record(m[1], file.relPath);
    }
  }

  const discoveredMap = new Map<string, readonly string[]>(
    [...discovered.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, files]) => [path, [...files].sort()])
  );
  const unregistered = [...discoveredMap.entries()]
    .filter(([path]) => !findCompanyDataStoreForStatePath(path))
    .map(([path, files]) => ({ path, files }));

  return { discovered: discoveredMap, unregistered };
}

function findUnregisteredVaultOrgSecrets(
  sources: readonly ScannedSourceFile[],
  registeredSecretNames: ReadonlySet<string>
): {
  readonly discovered: ReadonlyMap<string, readonly string[]>;
  readonly unregistered: readonly {
    readonly secretName: string;
    readonly files: readonly string[];
  }[];
} {
  const discovered = new Map<string, Set<string>>();
  for (const file of sources) {
    for (const m of file.content.matchAll(
      /secret\/(?:data|metadata)\/clawql\/orgs\/[^/"'`\s]+\/([a-z0-9][a-z0-9_-]*)/gi
    )) {
      const secretName = m[1]!;
      let files = discovered.get(secretName);
      if (!files) {
        files = new Set<string>();
        discovered.set(secretName, files);
      }
      files.add(file.relPath);
    }
  }

  const discoveredMap = new Map<string, readonly string[]>(
    [...discovered.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([secretName, files]) => [secretName, [...files].sort()])
  );
  const unregistered = [...discoveredMap.entries()]
    .filter(([secretName]) => !registeredSecretNames.has(secretName))
    .map(([secretName, files]) => ({ secretName, files }));

  return { discovered: discoveredMap, unregistered };
}

describe("COMPANY_DATA_REGISTRY repo-wide new-store gate (T35-4)", () => {
  const repoSources = collectRepoProductionSources(REPO_ROOT, ["manifests/vault/policies"]);

  it("registers EVERY CREATE [UNLOGGED] TABLE across packages/, src/, and apps/dashboard/src/", () => {
    const registeredTables = getRegisteredDatabaseTables();
    const { discovered, unregistered } = findUnregisteredCreateTables(
      repoSources,
      registeredTables
    );

    expect(discovered.size).toBeGreaterThanOrEqual(40);
    expect(
      unregistered,
      `Unregistered CREATE TABLE statement(s) — add each table to COMPANY_DATA_REGISTRY:\n${unregistered
        .map((u) => `  - ${u.table} (${u.files.join(", ")})`)
        .join("\n")}`
    ).toEqual([]);
  });

  it("registers EVERY Dashboard/, Auth/, Connections/, Documents/, Payments/, Memory/, and vault/ managed state path written across the repo", () => {
    const { discovered, unregistered } = findUnregisteredManagedStatePaths(repoSources);

    expect(discovered.size).toBeGreaterThanOrEqual(60);
    expect(
      unregistered,
      `Unregistered managed state path(s) — add each store to COMPANY_DATA_REGISTRY:\n${unregistered
        .map((u) => `  - ${u.path} (${u.files.join(", ")})`)
        .join("\n")}`
    ).toEqual([]);
  });

  it("registers EVERY HashiCorp Vault secret path under secret/data/clawql/orgs/ across code and Vault policies", () => {
    const registeredNames = getRegisteredVaultOrgSecretNames();
    const { discovered, unregistered } = findUnregisteredVaultOrgSecrets(
      repoSources,
      registeredNames
    );

    expect([...discovered.keys()].sort()).toEqual(["audit-key", "connection-secrets"]);
    expect(
      unregistered,
      `Unregistered Vault org secret name(s) — add each secret to COMPANY_DATA_REGISTRY:\n${unregistered
        .map((u) => `  - secret/data/clawql/orgs/<orgId>/${u.secretName} (${u.files.join(", ")})`)
        .join("\n")}`
    ).toEqual([]);
  });

  it("exposes dynamic approved-kept Postgres table & state path helpers for post-deletion canary scans", () => {
    const keptTables = getApprovedKeptOrgDeletePostgresTables();
    expect(keptTables.has("clawql_audit_chain")).toBe(true);
    expect(keptTables.has("clawql_erasure_tombstones")).toBe(true);
    expect(keptTables.has("worm_entries")).toBe(true);
    expect(keptTables.has("clawql_payments_audit")).toBe(true);
    expect(keptTables.has("clawql_state")).toBe(false);
    expect(keptTables.has("clawql_document_jobs")).toBe(false);
    expect(keptTables.has("clawql_document_staging")).toBe(false);
    expect(keptTables.has("clawql_preview_frames")).toBe(false);
    expect(keptTables.has("pending_executions")).toBe(false);

    expect(isOrgIdAllowedInStatePathAfterOrgDelete("Auth/account-deletion-jobs.json")).toBe(true);
    expect(
      isOrgIdAllowedInStatePathAfterOrgDelete(
        "Dashboard/runner-pending-org-wipe/rnr_0123456789abcdef.json"
      )
    ).toBe(true);
    expect(getCompanyDataStoreEntry("state.sys.runner_pending_org_wipe")?.retention).toBe(
      "12m_ttl"
    );
    expect(getCompanyDataStoreEntry("state.sys.runner_pending_org_wipe")?.containsDocText).toBe(
      false
    );
    expect(
      getCompanyDataStoreEntry("state.sys.runner_pending_org_wipe")?.containsPersonalOrDocText
    ).toBe(false);
    expect(isOrgIdAllowedInStatePathAfterOrgDelete("Dashboard/audit-chain.jsonl")).toBe(true);
    expect(isOrgIdAllowedInStatePathAfterOrgDelete("Dashboard/settings.json")).toBe(false);
    expect(isOrgIdAllowedInStatePathAfterOrgDelete("Auth/identities.json")).toBe(false);
    expect(isOrgIdAllowedInStatePathAfterOrgDelete("Dashboard/unregistered-store.json")).toBe(
      false
    );
  });

  it("SELF-TEST: fails closed when a synthetic unregistered table, state path, or Vault secret is injected", () => {
    const syntheticSources: readonly ScannedSourceFile[] = [
      {
        relPath: "packages/clawql-future/src/db.ts",
        content: `
          const SQL = \`
            CREATE TABLE IF NOT EXISTS clawql_future_unregistered (id TEXT PRIMARY KEY);
            CREATE UNLOGGED TABLE clawql_future_ephemeral_cache (k TEXT PRIMARY KEY);
          \`;
        `,
      },
      {
        relPath: "apps/dashboard/src/lib/managed/live/future-feature.ts",
        content: `
          import { writeJsonObjectFileAtomic, updateJsonObject } from "clawql-core";
          import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
          const p1 = resolveManagedStorePathEffect({
            orgId,
            segments: ["Dashboard", "future-unregistered-store.json"],
          });
          await writeJsonObjectFileAtomic(join(home, "Auth", "future-unregistered-tokens.json"), {});
          await updateJsonObject(join(home, "Connections", "future-webhooks", \`\${id}.json\`), (c) => c);
        `,
      },
      {
        relPath: "src/provider-vault/future-vault-secret.ts",
        content: `
          export function path(orgId: string) {
            return \`secret/data/clawql/orgs/\${encodeURIComponent(orgId)}/future-signing-key\`;
          }
        `,
      },
    ];

    const tableCheck = findUnregisteredCreateTables(
      syntheticSources,
      getRegisteredDatabaseTables()
    );
    expect(tableCheck.unregistered.map((u) => u.table).sort()).toEqual([
      "clawql_future_ephemeral_cache",
      "clawql_future_unregistered",
    ]);

    const stateCheck = findUnregisteredManagedStatePaths(syntheticSources);
    expect(stateCheck.unregistered.map((u) => u.path).sort()).toEqual([
      "Auth/future-unregistered-tokens.json",
      "Connections/future-webhooks/sample_id.json",
      "Dashboard/future-unregistered-store.json",
    ]);

    const vaultCheck = findUnregisteredVaultOrgSecrets(
      syntheticSources,
      getRegisteredVaultOrgSecretNames()
    );
    expect(vaultCheck.unregistered.map((u) => u.secretName)).toEqual(["future-signing-key"]);

    // Runtime gate self-test
    expect(() => assertRegisteredCompanyDataStoreIds(["pg.clawql_future_unregistered"])).toThrow(
      /Unregistered company data store/
    );
    expect(
      findCompanyDataStoreForStatePath("Dashboard/future-unregistered-store.json")
    ).toBeUndefined();
    expect(isPathAllowedForCompanyExport("Dashboard/future-unregistered-store.json")).toBe(false);
  });
});
