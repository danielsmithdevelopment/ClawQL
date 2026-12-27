import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION, type ManagedSession } from "@/lib/managed/session";

import {
  buildOrgDataExportZipEffect,
  classifyOmittedExportPath,
  exportKeyMetadataFields,
  getOrgExportJobEffect,
  isExportPathAllowed,
  isPathContainedInOrgHome,
  looksLikeRawApiKeySecret,
  openOrgExportDownloadEffect,
  OrgExportError,
  redactSecretFields,
  resolveOrgExportRootEffect,
  sanitizeConnectionAccountsForExport,
  sanitizeOrgCreditsForExport,
  sanitizeRunnersForExport,
  shouldSkipExportPath,
  startOrgExportJobEffect,
  waitForOrgExportJobForTests,
  type OrgExportReport,
} from "./org-export";

function fakeAccessToken(authTimeSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ auth_time: authTimeSec })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeSession(overrides: Partial<ManagedSession> = {}): ManagedSession {
  return {
    ...MOCK_MANAGED_SESSION,
    mode: "supabase",
    accessToken: fakeAccessToken(Math.floor(Date.now() / 1000)),
    ...overrides,
  };
}

describe("org-export allow-list and sanitizers", () => {
  it("enforces strict allow-list by path and scope", () => {
    expect(isExportPathAllowed("Memory/uploads/report.md", "org")).toBe(true);
    expect(isExportPathAllowed("Memory/index.md", "self")).toBe(true);
    expect(isExportPathAllowed("Dashboard/agent-sessions.json", "self")).toBe(true);
    expect(isExportPathAllowed("Dashboard/agent-sessions/acs_123.json", "self")).toBe(true);
    expect(isExportPathAllowed("Auth/memory-uploads.json", "self")).toBe(true);
    expect(isExportPathAllowed(`Documents/${"a".repeat(64)}.pdf`, "self")).toBe(true);
    expect(isExportPathAllowed(`Documents/pages/${"a".repeat(64)}/page-1.png`, "self")).toBe(true);

    // Admin-only paths are allowed for org scope, excluded for self scope
    expect(isExportPathAllowed("Dashboard/settings.json", "org")).toBe(true);
    expect(isExportPathAllowed("Dashboard/settings.json", "self")).toBe(false);
    expect(isExportPathAllowed("Connections/accounts.json", "org")).toBe(true);
    expect(isExportPathAllowed("Connections/accounts.json", "self")).toBe(false);
    expect(isExportPathAllowed("Payments/org-credits.json", "org")).toBe(true);
    expect(isExportPathAllowed("Payments/org-credits.json", "self")).toBe(false);
    expect(isExportPathAllowed("Auth/api-keys.json", "org")).toBe(true);
    expect(isExportPathAllowed("Auth/api-keys.json", "self")).toBe(false);
    expect(isExportPathAllowed("Dashboard/runners.json", "org")).toBe(true);
    expect(isExportPathAllowed("Dashboard/runners.json", "self")).toBe(false);

    // Never allowlisted in any scope
    const forbidden = [
      "vault/connection-secrets.json",
      "Connections/oauth-pending.json",
      ".clawql/note-keys/k1.key",
      ".clawql/worm-hmac/vault.key",
      ".clawql/path-map.json",
      "Auth/push-devices.json",
      "memory.db",
      "Memory/memory.db-wal",
      "ontology.db",
      "catalog.sqlite",
      "schedule.db",
      "analytics.duckdb",
      "Documents/.staging/job1.pdf",
      "Dashboard/agent-chat-partials/t1.json",
      "Dashboard/agent-chat-cloud-turn/t1.json",
      "Dashboard/runner-channel/r1/commands.json",
      "Dashboard/agent-chat-control-results/c1.json",
      "Dashboard/agent-chat-automations.json",
      "Dashboard/approve-challenges/ch1.json",
      "Dashboard/console-sessions/s1.json",
      "Dashboard/agent-chat-terminals/t1.json",
      "Dashboard/agent-chat-terminal-chunks/t1/1.json",
      "Dashboard/agent-chat-terminal-cleanup/t1.json",
      "Dashboard/agent-chat-previews/p1.json",
      "Dashboard/agent-workspaces/w1/index.ts",
      "Dashboard/repo-bases/r1/README.md",
      "Dashboard/pi-agent/auth.json",
      "Dashboard/agent-checkpoints/cp1.json",
      "Auth/.env",
      "certs/tls.pem",
      "random-unallowlisted.bin",
    ];
    for (const rel of forbidden) {
      expect(isExportPathAllowed(rel, "org"), rel).toBe(false);
      expect(isExportPathAllowed(rel, "self"), rel).toBe(false);
      expect(shouldSkipExportPath(rel, "org"), rel).toBe(true);
    }
  });

  it("categorizes omitted paths with redacted patterns", () => {
    expect(classifyOmittedExportPath(".clawql/path-map.json")).toEqual({
      category: "secrets",
      redactedPattern: ".clawql/path-map.json",
    });
    expect(classifyOmittedExportPath("vault/connection-secrets.json")).toEqual({
      category: "secrets",
      redactedPattern: "vault/*",
    });
    expect(classifyOmittedExportPath("Auth/push-devices.json")).toEqual({
      category: "push_devices",
      redactedPattern: "Auth/push-devices.json",
    });
    expect(classifyOmittedExportPath("Documents/.staging/job_1.pdf")).toEqual({
      category: "staging",
      redactedPattern: "Documents/.staging/*",
    });
    expect(classifyOmittedExportPath("Dashboard/agent-chat-terminal-chunks/s1/1.json")).toEqual({
      category: "terminals",
      redactedPattern: "Dashboard/agent-chat-terminal-chunks/*",
    });
    expect(classifyOmittedExportPath("Dashboard/agent-workspaces/w1/src/secret.ts")).toEqual({
      category: "workspaces",
      redactedPattern: "Dashboard/agent-workspaces/*",
    });
  });

  it("redacts secret fields, omits hashes/salt/purchase tokens, keeps prefixes", () => {
    const stats = { redacted: 0 };
    const out = redactSecretFields(
      {
        id: "cqk_abc",
        secret: "cqk_abc_plainsecretvalue",
        secretHash: "deadbeef",
        salt: "s1",
        keyPrefix: "cqk_abc",
        OPENAI_API_KEY: "sk-live-xxx",
        hmacKey: "hmac-secret-never-export",
        label: "ops",
      },
      stats
    ) as Record<string, unknown>;
    expect(out.secret).toBe("[REDACTED]");
    expect(out.OPENAI_API_KEY).toBe("[REDACTED]");
    expect(out.secretHash).toBeUndefined();
    expect(out.salt).toBeUndefined();
    expect(out.hmacKey).toBeUndefined();
    expect(out.keyPrefix).toBe("cqk_abc");
    expect(out.label).toBe("ops");
    expect(stats.redacted).toBeGreaterThanOrEqual(4);
    expect(looksLikeRawApiKeySecret("cqk_abcd1234_supersecretpart")).toBe(true);
    expect(looksLikeRawApiKeySecret("cqk_abcd1234")).toBe(false);
  });

  it("strips secrets from API keys, connections, org credits, and runners", () => {
    const meta = exportKeyMetadataFields({
      id: "cqk_exporttest01",
      secretHash: "abc123hash",
      salt: "salty",
      subjectId: "user-1",
      role: "member",
      scope: ["execute"],
      label: "CI",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-02-01T00:00:00.000Z",
      keyPrefix: "cqk_export",
      secret: "cqk_exporttest01_SHOULD_NOT_APPEAR",
    });
    expect(meta.id).toBe("cqk_exporttest01");
    expect(meta.secretHash).toBeUndefined();
    expect(meta.salt).toBeUndefined();
    expect(meta.secret).toBeUndefined();

    const stats = { redacted: 0 };
    const accounts = sanitizeConnectionAccountsForExport(
      {
        version: 1,
        accounts: [
          {
            id: "acc_1",
            connectionId: "github",
            providerId: "github",
            label: "GitHub Ops",
            handle: "octocat",
            scopes: ["repo:read"],
            status: "connected",
            lastFour: "9876",
            accessToken: "ghp_SHOULD_NEVER_EXPORT",
            refreshToken: "ghr_SHOULD_NEVER_EXPORT",
          },
        ],
      },
      stats
    );
    expect(JSON.stringify(accounts)).toContain("GitHub Ops");
    expect(JSON.stringify(accounts)).toContain("repo:read");
    expect(JSON.stringify(accounts)).not.toContain("ghp_SHOULD_NEVER_EXPORT");
    expect(JSON.stringify(accounts)).not.toContain("ghr_SHOULD_NEVER_EXPORT");

    const credits = sanitizeOrgCreditsForExport(
      {
        version: 1,
        orgs: {
          org_a: {
            orgId: "org_a",
            planId: "team",
            storeOriginalTransactionId: "purchase-tok-secret-999",
            stripeCheckoutSessionId: "cs_live_secret_888",
            purchaseToken: "raw-purchase-tok-777",
            encryptedBlob: "enc:v1:abc:def:ghi",
          },
        },
      },
      stats
    );
    expect(JSON.stringify(credits)).toContain("team");
    expect(JSON.stringify(credits)).not.toContain("purchase-tok-secret-999");
    expect(JSON.stringify(credits)).not.toContain("cs_live_secret_888");
    expect(JSON.stringify(credits)).not.toContain("raw-purchase-tok-777");
    expect(JSON.stringify(credits)).not.toContain("enc:v1:");

    const runners = sanitizeRunnersForExport(
      {
        runners: [
          {
            id: "rnr_1",
            ownerUserId: "user-1",
            label: "MacBook Pro",
            platform: "darwin",
            tokenHash: "runner-token-hash-secret",
            secretHash: "runner-secret-hash",
            salt: "runner-salt",
            code: "PAIR-CODE-123",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        pairingCodes: [
          { codeHash: "pair-code-hash-secret", ownerUserId: "user-1", expiresAt: "2026-01-01T01:00:00.000Z", usedAt: null },
        ],
      },
      stats
    );
    expect(JSON.stringify(runners)).toContain("MacBook Pro");
    expect(JSON.stringify(runners)).not.toContain("runner-token-hash-secret");
    expect(JSON.stringify(runners)).not.toContain("runner-secret-hash");
    expect(JSON.stringify(runners)).not.toContain("runner-salt");
    expect(JSON.stringify(runners)).not.toContain("PAIR-CODE-123");
    expect(JSON.stringify(runners)).not.toContain("pair-code-hash-secret");
  });

  it("enforces path containment", () => {
    const root = "/tmp/clawql/orgs/org_acme";
    expect(isPathContainedInOrgHome(root, "/tmp/clawql/orgs/org_acme/Auth/x.json")).toBe(true);
    expect(isPathContainedInOrgHome(root, "/tmp/clawql/orgs/org_other/x.json")).toBe(false);
    expect(isPathContainedInOrgHome(root, "/tmp/clawql/orgs/org_acme/../org_other")).toBe(false);
  });
});

describe("buildOrgDataExportZipEffect — allow-list, negative leaks, T43 privacy, streaming, expiry", () => {
  const prevHome = process.env.CLAWQL_HOME;
  const prevSource = process.env.CLAWQL_MANAGED_DATA_SOURCE;
  const prevStateUrl = process.env.CLAWQL_STATE_DATABASE_URL;
  const tempDirs: string[] = [];

  async function makeHome(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    delete process.env.CLAWQL_STATE_DATABASE_URL;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevSource === undefined) delete process.env.CLAWQL_MANAGED_DATA_SOURCE;
    else process.env.CLAWQL_MANAGED_DATA_SOURCE = prevSource;
    if (prevStateUrl === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
    else process.env.CLAWQL_STATE_DATABASE_URL = prevStateUrl;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("rejects path-escape org ids via sanitize/containment", async () => {
    process.env.CLAWQL_HOME = await makeHome("clawql-export-escape-");
    const err = await Effect.runPromise(
      resolveOrgExportRootEffect({ orgId: "../etc", env: process.env }).pipe(Effect.flip)
    );
    expect(err).toBeInstanceOf(OrgExportError);
    expect(err.code).toMatch(/org_invalid|path_escape/);
  });

  it("NEVER exports secrets, path-map hmacKey, databases, staging, partials, terminals, previews, workspaces, or batchProgress — and reports them in export-report.json", async () => {
    const home = await makeHome("clawql-export-neg-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_negative";
    const orgRoot = join(home, "orgs", orgId);

    // Create forbidden files across every prohibited category with unique sentinel tokens
    const forbiddenFiles: Array<[string, string]> = [
      [".clawql/path-map.json", JSON.stringify({ hmacKey: "LEAK_HMAC_KEY_9911", map: {} })],
      [".clawql/note-keys/k1.key", "LEAK_NOTE_KEY_9912"],
      [".clawql/worm-hmac/vault.key", "LEAK_WORM_HMAC_9913"],
      ["vault/connection-secrets.json", JSON.stringify({ github: "ghp_LEAK_VAULT_9914" })],
      ["Connections/oauth-pending.json", JSON.stringify({ state: "LEAK_OAUTH_PENDING_9915" })],
      ["Auth/push-devices.json", JSON.stringify({ devices: [{ endpoint: "LEAK_PUSH_9916" }] })],
      ["memory.db", "LEAK_MEMORY_DB_9917"],
      ["ontology.db", "LEAK_ONTOLOGY_DB_9918"],
      ["catalog.sqlite", "LEAK_CATALOG_SQLITE_9919"],
      ["schedule.db", "LEAK_SCHEDULE_DB_9920"],
      ["analytics.duckdb", "LEAK_DUCKDB_9921"],
      ["Documents/.staging/job_1.pdf", "LEAK_STAGING_PDF_9922"],
      ["Dashboard/agent-chat-partials/t1.json", JSON.stringify({ partial: "LEAK_PARTIAL_9923" })],
      ["Dashboard/agent-chat-cloud-turn/t1.json", JSON.stringify({ turn: "LEAK_CLOUD_TURN_9924" })],
      ["Dashboard/runner-channel/r1/commands.json", JSON.stringify({ cmd: "LEAK_RPC_CMD_9925" })],
      ["Dashboard/agent-chat-control-results/c1.json", JSON.stringify({ out: "LEAK_CTRL_9926" })],
      ["Dashboard/agent-chat-automations.json", JSON.stringify({ secret: "LEAK_AUTO_9927" })],
      ["Dashboard/approve-challenges/ch1.json", JSON.stringify({ challenge: "LEAK_CHAL_9928" })],
      ["Dashboard/console-sessions/s1.json", JSON.stringify({ cookie: "LEAK_CSESS_9929" })],
      ["Dashboard/agent-chat-terminals/t1.json", JSON.stringify({ term: "LEAK_TERM_9930" })],
      ["Dashboard/agent-chat-terminal-chunks/t1/1.json", JSON.stringify({ chunk: "LEAK_TERM_CHUNK_9931" })],
      ["Dashboard/agent-chat-terminal-cleanup/t1.json", JSON.stringify({ clean: "LEAK_TERM_CLEAN_9932" })],
      ["Dashboard/agent-chat-previews/p1.json", JSON.stringify({ preview: "LEAK_PREVIEW_9933" })],
      ["Dashboard/agent-workspaces/w1/main.ts", "export const x = 'LEAK_WORKSPACE_9934';"],
      ["Dashboard/repo-bases/r1/README.md", "LEAK_REPO_BASE_9935"],
      ["Dashboard/pi-agent/auth.json", JSON.stringify({ token: "LEAK_PI_AGENT_9936" })],
      ["Dashboard/agent-checkpoints/cp1.json", JSON.stringify({ diff: "LEAK_CHECKPOINT_9937" })],
      ["Auth/.env", "SECRET=LEAK_DOTENV_9938"],
    ];

    for (const [rel, body] of forbiddenFiles) {
      const abs = join(orgRoot, rel);
      await mkdir(join(abs, ".."), { recursive: true });
      await writeFile(abs, body, "utf8");
    }

    // Create allowlisted files including a document job containing sensitive batchProgress text
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await writeFile(join(orgRoot, "Memory", "shared-note.md"), "# Shared Note\n\nSafe org content.\n", "utf8");
    await mkdir(join(orgRoot, "Auth", "document-jobs"), { recursive: true });
    await writeFile(
      join(orgRoot, "Auth", "document-jobs", "docjob_shared.json"),
      JSON.stringify({
        id: "docjob_shared",
        orgId,
        filename: "handbook.pdf",
        ext: ".pdf",
        contentType: "application/pdf",
        sizeBytes: 1024,
        uploaderUserId: "user-admin",
        uploaderEmail: "admin@example.com",
        uploaderDisplayName: "Admin",
        visibility: "org",
        localOnly: false,
        status: "reading",
        retries: 0,
        attempts: 1,
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
        leaseOwner: "worker-host-1",
        leaseExpiresAt: "2026-12-26T00:01:00.000Z",
        stagingRelPath: "Documents/.staging/docjob_shared.pdf",
        batchProgress: {
          pagesProcessed: 1,
          totalPages: 5,
          pages: [{ page: 1, text: "LEAK_BATCH_PROGRESS_PAGE_TEXT_9939" }],
        },
      }),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "settings.json"),
      JSON.stringify({ name: "Negative Leak Org", token: "LEAK_SETTINGS_TOKEN_9940" }),
      "utf8"
    );

    const session = makeSession({ userId: "user-admin", orgId, orgName: "Negative Leak Org", role: "Billing admin" });
    const result = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, scope: "org", env: process.env })
    );

    const unzipped = unzipSync(result.bytes);
    const names = Object.keys(unzipped).sort();
    expect(names).toContain("export-report.json");
    expect(names).toContain("notes/shared-note.md");
    expect(names).toContain("documents/jobs.json");
    expect(names).toContain("settings/settings.json");

    // ZERO forbidden sentinel strings anywhere in the entire zip
    const allText = Object.values(unzipped)
      .map((u8) => strFromU8(u8))
      .join("\n");
    for (let code = 9911; code <= 9940; code += 1) {
      expect(allText, `Sentinel ${code} must never appear in zip`).not.toContain(String(code));
    }
    expect(allText).not.toContain("batchProgress");
    expect(allText).not.toContain("stagingRelPath");
    expect(allText).not.toContain("leaseOwner");

    const report = JSON.parse(strFromU8(unzipped["export-report.json"]!)) as OrgExportReport;
    expect(report.omittedPaths).toContain(".clawql/path-map.json");
    expect(report.omittedPaths).toContain("vault/*");
    expect(report.omittedPaths).toContain("Connections/oauth-pending.json");
    expect(report.omittedPaths).toContain("Auth/push-devices.json");
    expect(report.omittedPaths).toContain("Documents/.staging/*");
    expect(report.omittedPaths).toContain("memory.db");
    expect(report.omittedPaths).toContain("ontology.db");
    expect(report.omittedPaths).toContain("Dashboard/agent-chat-partials/*");
    expect(report.omittedPaths).toContain("Dashboard/agent-chat-terminal-chunks/*");
    expect(report.omittedPaths).toContain("Dashboard/agent-workspaces/*");
    expect(report.omittedCategories.secrets).toBeGreaterThanOrEqual(5);
    expect(report.omittedCategories.databases).toBeGreaterThanOrEqual(5);
    expect(report.omittedCategories.staging).toBeGreaterThanOrEqual(1);
    expect(report.omittedCategories.terminals).toBeGreaterThanOrEqual(3);
    expect(report.omittedCategories.workspaces).toBeGreaterThanOrEqual(4);
  });

  it("enforces T43 privacy on admin org export AND allows Alice member self-export with her own private items (without admin settings)", async () => {
    const home = await makeHome("clawql-export-t43-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_t43";
    const orgRoot = join(home, "orgs", orgId);

    const alicePdf = Buffer.from("%PDF-1.4 ALICE-PRIVATE-PDF-BYTES-7771");
    const aliceSha = sha256Hex(alicePdf);
    const alicePagePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb]);

    const sharedPdf = Buffer.from("%PDF-1.4 SHARED-ORG-PDF-BYTES-8882");
    const sharedSha = sha256Hex(sharedPdf);
    const sharedPagePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22]);

    await mkdir(join(orgRoot, "Memory", "uploads"), { recursive: true });
    await mkdir(join(orgRoot, "Documents", "pages", aliceSha), { recursive: true });
    await mkdir(join(orgRoot, "Documents", "pages", sharedSha), { recursive: true });
    await mkdir(join(orgRoot, "Auth", "document-jobs"), { recursive: true });
    await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
    await mkdir(join(orgRoot, "Connections"), { recursive: true });
    await mkdir(join(orgRoot, "Payments"), { recursive: true });

    // Alice's private note, original, page picture, upload record, thread, and job
    const aliceTitle = "Alice Confidential Salary Review";
    const aliceSecret = "alice-private-body-secret-5551";
    await writeFile(
      join(orgRoot, "Memory", "uploads", "alice-secret.md"),
      `---\ntitle: ${JSON.stringify(aliceTitle)}\nownerUserId: "user-alice"\nvisibility: "private"\nsha256: ${aliceSha}\noriginal_path: Documents/${aliceSha}.pdf\n---\n# ${aliceTitle}\n\n${aliceSecret}\n`,
      "utf8"
    );
    await writeFile(join(orgRoot, "Documents", `${aliceSha}.pdf`), alicePdf);
    await writeFile(join(orgRoot, "Documents", "pages", aliceSha, "page-1.png"), alicePagePng);

    // Shared org note, original, page picture
    await writeFile(
      join(orgRoot, "Memory", "uploads", "company-handbook.md"),
      `---\ntitle: "Company Handbook"\nownerUserId: "user-bob"\nvisibility: "org"\nsha256: ${sharedSha}\noriginal_path: Documents/${sharedSha}.pdf\n---\n# Company Handbook\n\nShared handbook text.\n`,
      "utf8"
    );
    await writeFile(join(orgRoot, "Documents", `${sharedSha}.pdf`), sharedPdf);
    await writeFile(join(orgRoot, "Documents", "pages", sharedSha, "page-1.png"), sharedPagePng);

    // Shared catalog mentioning both notes
    await writeFile(
      join(orgRoot, "Memory", "index.md"),
      `---\ntype: "index"\ntitle: "Memory index"\n---\n# Memory index\n\n- [[${aliceTitle}]] (\`Memory/uploads/alice-secret.md\`)\n- [[Company Handbook]] (\`Memory/uploads/company-handbook.md\`)\n`,
      "utf8"
    );

    // Upload records
    await writeFile(
      join(orgRoot, "Auth", "memory-uploads.json"),
      JSON.stringify({
        version: 1,
        uploads: [
          {
            id: "upl_alice",
            file: "alice-secret.pdf",
            uploaderUserId: "user-alice",
            notePath: "Memory/uploads/alice-secret.md",
            originalPath: `Documents/${aliceSha}.pdf`,
            sha256: aliceSha,
            visibility: "private",
          },
          {
            id: "upl_shared",
            file: "handbook.pdf",
            uploaderUserId: "user-bob",
            notePath: "Memory/uploads/company-handbook.md",
            originalPath: `Documents/${sharedSha}.pdf`,
            sha256: sharedSha,
            visibility: "org",
          },
        ],
      }),
      "utf8"
    );

    // Document jobs
    await writeFile(
      join(orgRoot, "Auth", "document-jobs", "docjob_alice.json"),
      JSON.stringify({
        id: "docjob_alice",
        orgId,
        filename: "alice-secret.pdf",
        ext: ".pdf",
        contentType: "application/pdf",
        sizeBytes: alicePdf.byteLength,
        uploaderUserId: "user-alice",
        uploaderEmail: "alice@example.com",
        uploaderDisplayName: "Alice",
        visibility: "private",
        localOnly: false,
        status: "ready",
        retries: 0,
        attempts: 1,
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
        notePath: "Memory/uploads/alice-secret.md",
      }),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Auth", "document-jobs", "docjob_shared.json"),
      JSON.stringify({
        id: "docjob_shared",
        orgId,
        filename: "handbook.pdf",
        ext: ".pdf",
        contentType: "application/pdf",
        sizeBytes: sharedPdf.byteLength,
        uploaderUserId: "user-bob",
        uploaderEmail: "bob@example.com",
        uploaderDisplayName: "Bob",
        visibility: "org",
        localOnly: false,
        status: "ready",
        retries: 0,
        attempts: 1,
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
        notePath: "Memory/uploads/company-handbook.md",
      }),
      "utf8"
    );

    // Threads
    await writeFile(
      join(orgRoot, "Dashboard", "agent-sessions.json"),
      JSON.stringify({
        version: 2,
        sessions: [
          {
            id: "acs_alice_private",
            title: "Alice private thread",
            createdByUserId: "user-alice",
            usedPrivateNote: true,
            messages: [{ id: "m1", role: "agent", text: aliceSecret, at: "2026-12-26T00:00:00.000Z" }],
          },
          {
            id: "acs_shared",
            title: "Shared team thread",
            createdByUserId: "user-bob",
            usedPrivateNote: false,
            messages: [{ id: "m2", role: "agent", text: "Shared team answer.", at: "2026-12-26T00:00:00.000Z" }],
          },
        ],
      }),
      "utf8"
    );

    // Org-wide admin stores
    await writeFile(join(orgRoot, "Dashboard", "settings.json"), JSON.stringify({ name: "T43 Org", securityContact: "sec@example.com" }), "utf8");
    await writeFile(join(orgRoot, "Connections", "accounts.json"), JSON.stringify({ version: 1, accounts: [{ id: "acc_1", providerId: "github", label: "Org GitHub", status: "connected" }] }), "utf8");
    await writeFile(join(orgRoot, "Payments", "org-credits.json"), JSON.stringify({ version: 1, orgs: { [orgId]: { planId: "team" } } }), "utf8");

    // 1) Admin org export: EXCLUDES all of Alice's private items & reports exact counts!
    const adminSession = makeSession({ userId: "user-admin", orgId, role: "Billing admin" });
    const adminExport = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: adminSession, scope: "org", env: process.env })
    );
    const adminZip = unzipSync(adminExport.bytes);
    const adminText = Object.values(adminZip)
      .map((u8) => strFromU8(u8))
      .join("\n");

    expect(adminZip["notes/uploads/alice-secret.md"]).toBeUndefined();
    expect(adminZip[`documents/originals/${aliceSha}.pdf`]).toBeUndefined();
    expect(adminZip[`documents/pages/${aliceSha}/page-1.png`]).toBeUndefined();
    expect(adminZip["threads/acs_alice_private.json"]).toBeUndefined();
    expect(adminText).not.toContain(aliceTitle);
    expect(adminText).not.toContain(aliceSecret);
    expect(adminText).not.toContain("ALICE-PRIVATE-PDF-BYTES-7771");
    expect(adminText).not.toContain("docjob_alice");

    // Shared items + admin stores ARE present
    expect(adminZip["notes/uploads/company-handbook.md"]).toBeDefined();
    expect(Buffer.from(adminZip[`documents/originals/${sharedSha}.pdf`]!)).toEqual(sharedPdf);
    expect(Buffer.from(adminZip[`documents/pages/${sharedSha}/page-1.png`]!)).toEqual(sharedPagePng);
    expect(adminZip["threads/acs_shared.json"]).toBeDefined();
    expect(adminZip["settings/settings.json"]).toBeDefined();
    expect(adminZip["connections/accounts.json"]).toBeDefined();
    expect(adminZip["organization/org-credits.json"]).toBeDefined();

    expect(adminExport.report.omittedOtherMembersPrivateItems).toEqual({
      notes: 1,
      threads: 1,
      documents: 1,
      originals: 1,
      pageImages: 1,
      jobs: 1,
      total: 6,
    });

    // 2) Alice as a regular Member is REFUSED `scope: "org"` (403)
    const aliceMember = makeSession({ userId: "user-alice", email: "alice@example.com", orgId, role: "Member" });
    const refusedOrgScope = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: aliceMember, scope: "org", env: process.env }).pipe(
        Effect.flip
      )
    );
    expect(refusedOrgScope).toBeInstanceOf(OrgExportError);
    expect(refusedOrgScope.status).toBe(403);
    expect(refusedOrgScope.code).toBe("admin_required");

    // 3) Alice's member self-export (`scope: "self"`): INCLUDES her private items + readable shared items, EXCLUDES admin settings!
    const aliceSelf = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: aliceMember, scope: "self", env: process.env })
    );
    const aliceZip = unzipSync(aliceSelf.bytes);
    expect(aliceZip["notes/uploads/alice-secret.md"]).toBeDefined();
    expect(Buffer.from(aliceZip[`documents/originals/${aliceSha}.pdf`]!)).toEqual(alicePdf);
    expect(Buffer.from(aliceZip[`documents/pages/${aliceSha}/page-1.png`]!)).toEqual(alicePagePng);
    expect(aliceZip["threads/acs_alice_private.json"]).toBeDefined();
    expect(strFromU8(aliceZip["documents/jobs.json"]!)).toContain("docjob_alice");

    // Shared org items she can read are also included
    expect(aliceZip["notes/uploads/company-handbook.md"]).toBeDefined();
    expect(aliceZip["threads/acs_shared.json"]).toBeDefined();

    // Org-wide admin/billing settings are NEVER included in member self-export!
    expect(aliceZip["settings/settings.json"]).toBeUndefined();
    expect(aliceZip["connections/accounts.json"]).toBeUndefined();
    expect(aliceZip["organization/org-credits.json"]).toBeUndefined();
    expect(aliceZip["metadata/api-keys.json"]).toBeUndefined();
    expect(aliceZip["metadata/audit-view.json"]).toBeUndefined();
    expect(aliceSelf.report.omittedOtherMembersPrivateItems.total).toBe(0);
  });

  it("shared-hash original rule: admin exports original when Bob has a shared upload of same SHA-256, but NOT when only Alice's private upload uses it", async () => {
    const home = await makeHome("clawql-export-shared-hash-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_shared_hash";
    const orgRoot = join(home, "orgs", orgId);

    const sharedHashPdf = Buffer.from("%PDF-1.4 SHARED-HASH-DUPLICATE-FILE");
    const sharedHash = sha256Hex(sharedHashPdf);
    const privateOnlyPdf = Buffer.from("%PDF-1.4 PRIVATE-ONLY-FILE");
    const privateOnlyHash = sha256Hex(privateOnlyPdf);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    await mkdir(join(orgRoot, "Memory", "uploads"), { recursive: true });
    await mkdir(join(orgRoot, "Documents", "pages", sharedHash), { recursive: true });
    await mkdir(join(orgRoot, "Documents", "pages", privateOnlyHash), { recursive: true });
    await mkdir(join(orgRoot, "Auth"), { recursive: true });

    await writeFile(join(orgRoot, "Documents", `${sharedHash}.pdf`), sharedHashPdf);
    await writeFile(join(orgRoot, "Documents", "pages", sharedHash, "page-1.png"), pngBytes);
    await writeFile(join(orgRoot, "Documents", `${privateOnlyHash}.pdf`), privateOnlyPdf);
    await writeFile(join(orgRoot, "Documents", "pages", privateOnlyHash, "page-1.png"), pngBytes);

    // Alice private note + Bob shared note BOTH reference `sharedHash`
    await writeFile(
      join(orgRoot, "Memory", "uploads", "alice-dup.md"),
      `---\ntitle: "Alice Private Dup"\nownerUserId: "user-alice"\nvisibility: "private"\nsha256: ${sharedHash}\n---\n# Alice Private Dup\n\nAlice-only commentary.\n`,
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Memory", "uploads", "bob-dup.md"),
      `---\ntitle: "Bob Shared Dup"\nownerUserId: "user-bob"\nvisibility: "org"\nsha256: ${sharedHash}\n---\n# Bob Shared Dup\n\nShared commentary.\n`,
      "utf8"
    );
    // Only Alice private note references `privateOnlyHash`
    await writeFile(
      join(orgRoot, "Memory", "uploads", "alice-only.md"),
      `---\ntitle: "Alice Only"\nownerUserId: "user-alice"\nvisibility: "private"\nsha256: ${privateOnlyHash}\n---\n# Alice Only\n\nPrivate only.\n`,
      "utf8"
    );

    await writeFile(
      join(orgRoot, "Auth", "memory-uploads.json"),
      JSON.stringify({
        version: 1,
        uploads: [
          {
            id: "upl_a1",
            file: "dup.pdf",
            uploaderUserId: "user-alice",
            notePath: "Memory/uploads/alice-dup.md",
            originalPath: `Documents/${sharedHash}.pdf`,
            sha256: sharedHash,
            visibility: "private",
          },
          {
            id: "upl_b1",
            file: "dup.pdf",
            uploaderUserId: "user-bob",
            notePath: "Memory/uploads/bob-dup.md",
            originalPath: `Documents/${sharedHash}.pdf`,
            sha256: sharedHash,
            visibility: "org",
          },
          {
            id: "upl_a2",
            file: "only.pdf",
            uploaderUserId: "user-alice",
            notePath: "Memory/uploads/alice-only.md",
            originalPath: `Documents/${privateOnlyHash}.pdf`,
            sha256: privateOnlyHash,
            visibility: "private",
          },
        ],
      }),
      "utf8"
    );

    const adminSession = makeSession({ userId: "user-admin", orgId, role: "Billing admin" });
    const res = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: adminSession, scope: "org", env: process.env })
    );
    const zip = unzipSync(res.bytes);

    // Admin CAN export `sharedHash` (via Bob's shared non-erased note), CANNOT export `privateOnlyHash`
    expect(Buffer.from(zip[`documents/originals/${sharedHash}.pdf`]!)).toEqual(sharedHashPdf);
    expect(Buffer.from(zip[`documents/pages/${sharedHash}/page-1.png`]!)).toEqual(pngBytes);
    expect(zip[`documents/originals/${privateOnlyHash}.pdf`]).toBeUndefined();
    expect(zip[`documents/pages/${privateOnlyHash}/page-1.png`]).toBeUndefined();
    expect(zip["notes/uploads/alice-dup.md"]).toBeUndefined();
    expect(zip["notes/uploads/bob-dup.md"]).toBeDefined();
    expect(res.report.omittedOtherMembersPrivateItems.originals).toBe(1);
    expect(res.report.omittedOtherMembersPrivateItems.pageImages).toBe(1);
  });

  it("streams more than 5,000 files without hitting the removed 5,000-file / 100 MiB zipSync cap", async () => {
    const home = await makeHome("clawql-export-stream-5k-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_stream_5k";
    const orgRoot = join(home, "orgs", orgId);
    const notesDir = join(orgRoot, "Memory", "bulk");
    await mkdir(notesDir, { recursive: true });

    const totalNotes = 5_100;
    const writes: Promise<void>[] = [];
    for (let i = 0; i < totalNotes; i += 1) {
      writes.push(writeFile(join(notesDir, `n-${String(i).padStart(5, "0")}.md`), `# Note ${i}\n`, "utf8"));
      if (writes.length >= 200) {
        await Promise.all(writes.splice(0));
      }
    }
    if (writes.length > 0) await Promise.all(writes);

    const session = makeSession({ userId: "user-admin", orgId, role: "Org admin" });
    const res = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, scope: "org", env: process.env })
    );
    expect(res.report.includedCounts.notes).toBe(totalNotes);
    expect(res.fileCount).toBeGreaterThan(5_000);

    const zip = unzipSync(res.bytes);
    expect(strFromU8(zip["notes/bulk/n-00000.md"]!)).toBe("# Note 0\n");
    expect(strFromU8(zip["notes/bulk/n-05099.md"]!)).toBe("# Note 5099\n");
  }, 30_000);

  it("enforces background job lifecycle, 24-hour expiry (410 + cleanup), fresh sign-in on download, and cross-user/cross-org isolation", async () => {
    const home = await makeHome("clawql-export-bg-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_bg";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await writeFile(join(orgRoot, "Memory", "hello.md"), "# Hello\n", "utf8");

    const nowMs = Date.now();
    const ownerSession = makeSession({ userId: "user-owner", orgId, role: "Org admin" });

    // Stale sign-in refused at start
    const staleSession = makeSession({
      userId: "user-owner",
      orgId,
      role: "Org admin",
      accessToken: fakeAccessToken(Math.floor(nowMs / 1000) - 600),
    });
    const staleStartErr = await Effect.runPromise(
      startOrgExportJobEffect({ session: staleSession, scope: "org", env: process.env, nowMs }).pipe(
        Effect.flip
      )
    );
    expect(staleStartErr.status).toBe(401);
    expect(staleStartErr.code).toBe("reauthentication_required");

    // Start background job with fresh sign-in
    const queued = await Effect.runPromise(
      startOrgExportJobEffect({
        session: ownerSession,
        scope: "org",
        env: process.env,
        nowMs,
        runInBackground: true,
      })
    );
    expect(queued.status).toBe("queued");

    const completed = await waitForOrgExportJobForTests(queued.exportId);
    expect(completed?.status).toBe("ready");

    // Owner can poll status and open download
    const polled = await Effect.runPromise(
      getOrgExportJobEffect({ session: ownerSession, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 })
    );
    expect(polled.status).toBe("ready");
    expect(polled.report?.includedCounts.notes).toBe(1);

    const download = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: ownerSession, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 })
    );
    expect(download.sizeBytes).toBeGreaterThan(0);

    // Owner with stale sign-in is refused download (401)
    const staleDlErr = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: staleSession, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 }).pipe(
        Effect.flip
      )
    );
    expect(staleDlErr.status).toBe(401);
    expect(staleDlErr.code).toBe("reauthentication_required");

    // Another user in the SAME org is refused status & download (403)
    const otherSameOrg = makeSession({ userId: "user-other-admin", orgId, role: "Org admin" });
    const crossUserErr = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: otherSameOrg, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 }).pipe(
        Effect.flip
      )
    );
    expect(crossUserErr.status).toBe(403);
    expect(crossUserErr.code).toBe("export_forbidden");

    // User from ANOTHER org gets 404
    const otherOrg = makeSession({ userId: "user-owner", orgId: "org_other_company", role: "Org admin" });
    const crossOrgErr = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: otherOrg, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 }).pipe(
        Effect.flip
      )
    );
    expect(crossOrgErr.status).toBe(404);
    expect(crossOrgErr.code).toBe("export_not_found");

    // After 24 hours, download & status return 410 Gone AND delete the zip artifact from disk
    const after24h = nowMs + 24 * 60 * 60 * 1000 + 1;
    const expiredErr = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: ownerSession, exportId: queued.exportId, env: process.env, nowMs: after24h }).pipe(
        Effect.flip
      )
    );
    expect(expiredErr.status).toBe(410);
    expect(expiredErr.code).toBe("export_expired");
    await expect(access(download.artifactPath)).rejects.toThrow();
  });
});
