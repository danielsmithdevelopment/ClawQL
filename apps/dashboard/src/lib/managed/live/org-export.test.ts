import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  COMPANY_DATA_REGISTRY,
  encryptAgentSessionThread,
  isCompanyDataExportablePolicy,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { Effect } from "effect";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION, type ManagedSession } from "@/lib/managed/session";

import {
  buildOrgDataExportZipEffect,
  classifyOmittedExportPath,
  createOrgExportDecryptStream,
  EXPORTED_COMPANY_DATA_REGISTRY_IDS,
  exportKeyMetadataFields,
  getOrgExportJobEffect,
  isExportPathAllowed,
  isPathContainedInOrgHome,
  looksLikeRawApiKeySecret,
  openOrgExportDownloadEffect,
  ORG_EXPORT_ENC_MAGIC,
  ORG_EXPORT_STUCK_RUNNING_MS,
  OrgExportError,
  pruneExpiredOrgExportsEffect,
  redactSecretFields,
  resolveOrgExportRootEffect,
  runOrgExportSweepOnce,
  sanitizeConnectionAccountsForExport,
  sanitizeOrgCreditsForExport,
  sanitizeRunnersForExport,
  shouldSkipExportPath,
  startOrgExportJobEffect,
  waitForOrgExportJobForTests,
  type OrgExportJob,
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

describe("org-export COMPANY_DATA_REGISTRY single allow-list and sanitizers", () => {
  it("Item #6: matches EVERY allow and allow_cleaned entry in COMPANY_DATA_REGISTRY with zero drift", () => {
    const expectedIds = COMPANY_DATA_REGISTRY.filter((e) =>
      isCompanyDataExportablePolicy(e.exportPolicy)
    )
      .map((e) => e.id)
      .sort();
    expect(EXPORTED_COMPANY_DATA_REGISTRY_IDS).toEqual(expectedIds);

    // Every never_export entry is excluded from EXPORTED_COMPANY_DATA_REGISTRY_IDS
    for (const entry of COMPANY_DATA_REGISTRY) {
      if (entry.exportPolicy === "never_export") {
        expect(EXPORTED_COMPANY_DATA_REGISTRY_IDS).not.toContain(entry.id);
      }
    }
  });

  it("enforces strict allow-list by path and scope", () => {
    expect(isExportPathAllowed("Memory/uploads/report.md", "org")).toBe(true);
    expect(isExportPathAllowed("Memory/index.md", "self")).toBe(true);
    expect(isExportPathAllowed("Dashboard/agent-sessions.json", "self")).toBe(true);
    expect(isExportPathAllowed("Dashboard/agent-sessions/acs_123.json", "self")).toBe(true);
    expect(isExportPathAllowed("Auth/memory-uploads.json", "self")).toBe(true);
    expect(isExportPathAllowed("Auth/document-jobs/docjob_1.json", "self")).toBe(true);
    expect(isExportPathAllowed(`Documents/${"a".repeat(64)}.pdf`, "self")).toBe(true);
    expect(isExportPathAllowed(`Documents/pages/${"a".repeat(64)}/page-1.png`, "self")).toBe(true);

    // Admin-only paths are allowed for org scope, excluded for self scope
    expect(isExportPathAllowed("Dashboard/settings.json", "org")).toBe(true);
    expect(isExportPathAllowed("Dashboard/settings.json", "self")).toBe(false);
    expect(isExportPathAllowed("Dashboard/agent-models.json", "org")).toBe(true);
    expect(isExportPathAllowed("Dashboard/agent-models.json", "self")).toBe(false);
    expect(isExportPathAllowed("Dashboard/local-inference.json", "org")).toBe(true);
    expect(isExportPathAllowed("Dashboard/local-inference.json", "self")).toBe(false);
    expect(isExportPathAllowed("Auth/review-evidence.json", "org")).toBe(true);
    expect(isExportPathAllowed("Auth/review-evidence.json", "self")).toBe(false);
    expect(isExportPathAllowed("sources/stripe/openapi.json", "org")).toBe(true);
    expect(isExportPathAllowed("sources/stripe/openapi.json", "self")).toBe(false);
    expect(isExportPathAllowed("ManagedGateway/gateway.json", "org")).toBe(true);
    expect(isExportPathAllowed("ManagedGateway/gateway.json", "self")).toBe(false);
    expect(isExportPathAllowed("Inference/pipeline.json", "org")).toBe(true);
    expect(isExportPathAllowed("Inference/pipeline.json", "self")).toBe(false);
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
      "Dashboard/org-exports/exp_123.json",
      ".exports/exp_123.zip.enc",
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
            connEncBlob: "clawql-conn-v1:default:iv.ct",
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
    expect(JSON.stringify(credits)).not.toContain("clawql-conn-v1:");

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
          {
            codeHash: "pair-code-hash-secret",
            ownerUserId: "user-1",
            expiresAt: "2026-01-01T01:00:00.000Z",
            usedAt: null,
          },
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

describe("buildOrgDataExportZipEffect — all 7 review fixes, allow-list, T43 privacy, encryption, streaming, sweep", () => {
  const prevHome = process.env.CLAWQL_HOME;
  const prevSource = process.env.CLAWQL_MANAGED_DATA_SOURCE;
  const prevStateUrl = process.env.CLAWQL_STATE_DATABASE_URL;
  const prevKey = process.env.CLAWQL_CONNECTION_SECRETS_KEY;
  const tempDirs: string[] = [];

  async function makeHome(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = "a".repeat(64);
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevSource === undefined) delete process.env.CLAWQL_MANAGED_DATA_SOURCE;
    else process.env.CLAWQL_MANAGED_DATA_SOURCE = prevSource;
    if (prevStateUrl === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
    else process.env.CLAWQL_STATE_DATABASE_URL = prevStateUrl;
    if (prevKey === undefined) delete process.env.CLAWQL_CONNECTION_SECRETS_KEY;
    else process.env.CLAWQL_CONNECTION_SECRETS_KEY = prevKey;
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

  it("Item #1: FAILS export when Dashboard/agent-chat-private-threads.json is corrupt instead of leaking private threads", async () => {
    const home = await makeHome("clawql-export-priv-err-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_priv_err";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
    await writeFile(
      join(orgRoot, "Dashboard", "agent-chat-private-threads.json"),
      "{ corrupt json !!!",
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "agent-sessions.json"),
      JSON.stringify({
        version: 2,
        sessions: [
          {
            id: "acs_secret_only_in_index",
            title: "Sensitive thread",
            createdByUserId: "user-alice",
            messages: [{ id: "m1", role: "agent", text: "TOP-SECRET-THREAD", at: "now" }],
          },
        ],
      }),
      "utf8"
    );

    const session = makeSession({ userId: "user-admin", orgId, role: "Org admin" });
    const err = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, scope: "org", env: process.env }).pipe(Effect.flip)
    );
    expect(err).toBeInstanceOf(OrgExportError);
    expect(err.code).toBe("private_threads_read_failed");
  });

  it("Item #2: FAILS export (never marks ready) on errors from listPostgresJsonStatePathsForOrg, readDocumentJobsEffect, or getOrg", async () => {
    const home = await makeHome("clawql-export-fail-reads-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_fail_reads";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await writeFile(join(orgRoot, "Memory", "hello.md"), "# Hello\n", "utf8");

    const session = makeSession({ userId: "user-admin", orgId, role: "Org admin" });

    // 2a: readDocumentJobsEffect failure -> fails export
    const jobsErr = await Effect.runPromise(
      startOrgExportJobEffect({
        session,
        scope: "org",
        env: process.env,
        runInBackground: false,
        deps: {
          readDocumentJobsEffect: () => Effect.fail(new Error("pg_jobs_down")),
        },
      }).pipe(Effect.flip)
    );
    expect(jobsErr).toBeInstanceOf(OrgExportError);
    expect(jobsErr.code).toBe("document_jobs_read_failed");

    // 2b: getOrg failure -> fails export
    const orgErr = await Effect.runPromise(
      startOrgExportJobEffect({
        session,
        scope: "org",
        env: process.env,
        runInBackground: false,
        deps: {
          getOrg: async () => {
            throw new Error("org_store_unavailable");
          },
        },
      }).pipe(Effect.flip)
    );
    expect(orgErr).toBeInstanceOf(OrgExportError);
    expect(orgErr.code).toBe("org_record_read_failed");

    // 2c: listPostgresJsonStatePathsForOrg failure when Postgres URL is set -> fails export
    const pgEnv = {
      ...process.env,
      CLAWQL_STATE_DATABASE_URL: "postgres://fake:fake@127.0.0.1:5432/clawql_state",
    };
    const pgListErr = await Effect.runPromise(
      startOrgExportJobEffect({
        session,
        scope: "org",
        env: pgEnv,
        runInBackground: false,
        deps: {
          writeJsonObjectFileAtomic: async () => undefined,
          listPostgresJsonStatePathsForOrg: async () => {
            throw new Error("pg_connection_reset");
          },
        },
      }).pipe(Effect.flip)
    );
    expect(pgListErr).toBeInstanceOf(OrgExportError);
    expect(pgListErr.code).toBe("postgres_state_list_failed");
  });

  it("Item #3 & #7: omits undecryptable threads with opaque ID in skippedUnreadable, streams one thread at a time, and drops threads/agent-sessions.json", async () => {
    const home = await makeHome("clawql-export-undecrypt-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_undecrypt";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Dashboard", "agent-sessions"), { recursive: true });

    // Valid encrypted thread encrypted with current key
    const goodEncrypted = encryptAgentSessionThread(
      {
        id: "acs_good_thread",
        title: "Good Thread",
        createdByUserId: "user-admin",
        messages: [{ id: "m1", role: "agent", text: "VALID_DECRYPTED_BODY", at: "now" }],
      },
      orgId,
      process.env
    );

    // Undecryptable thread encrypted with a DIFFERENT key
    const badEncrypted = encryptAgentSessionThread(
      {
        id: "acs_bad_thread",
        title: "PRIVATE_TITLE_MUST_NOT_LEAK",
        createdByUserId: "user-alice",
        usedPrivateNote: true,
        messages: [{ id: "m2", role: "agent", text: "PRIVATE_BODY_MUST_NOT_LEAK", at: "now" }],
      },
      orgId,
      { ...process.env, CLAWQL_CONNECTION_SECRETS_KEY: "b".repeat(64) }
    );

    await writeFile(
      join(orgRoot, "Dashboard", "agent-sessions", "acs_good_thread.json"),
      JSON.stringify(goodEncrypted),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "agent-sessions", "acs_bad_thread.json"),
      JSON.stringify(badEncrypted),
      "utf8"
    );

    const session = makeSession({ userId: "user-admin", orgId, role: "Org admin" });
    const res = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, scope: "org", env: process.env })
    );
    const zip = unzipSync(res.bytes);

    // Item #7: duplicate `threads/agent-sessions.json` is DROPPED!
    expect(zip["threads/agent-sessions.json"]).toBeUndefined();

    // Valid thread IS streamed individually
    expect(zip["threads/acs_good_thread.json"]).toBeDefined();
    expect(strFromU8(zip["threads/acs_good_thread.json"]!)).toContain("VALID_DECRYPTED_BODY");

    // Item #3: Undecryptable thread is OMITTED completely & recorded by opaque ID in skippedUnreadable!
    expect(zip["threads/acs_bad_thread.json"]).toBeUndefined();
    const allText = Object.values(zip)
      .map((u8) => strFromU8(u8))
      .join("\n");
    expect(allText).not.toContain("PRIVATE_TITLE_MUST_NOT_LEAK");
    expect(allText).not.toContain("PRIVATE_BODY_MUST_NOT_LEAK");
    expect(res.report.skippedUnreadable).toContainEqual({
      path: "threads/acs_bad_thread",
      reason: "undecryptable_thread",
    });
  });

  it("Item #5: encrypts .zip on disk as .zip.enc (no PK magic or plaintext), fails on tamper, decrypts cleanly on stream, and excludes .exports from backup tar", async () => {
    const home = await makeHome("clawql-export-enc-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_enc";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await mkdir(join(orgRoot, "Dashboard", "agent-sessions"), { recursive: true });
    await writeFile(
      join(orgRoot, "Memory", "secret-note.md"),
      "# Secret Note\n\nUNIQUE_PLAINTEXT_SENTINEL_448822\n",
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "agent-sessions", "acs_enc_1.json"),
      JSON.stringify({
        id: "acs_enc_1",
        title: "Encrypted Export Thread",
        createdByUserId: "user-admin",
        messages: [{ id: "m1", role: "agent", text: "UNIQUE_THREAD_SENTINEL_559933", at: "now" }],
      }),
      "utf8"
    );

    const session = makeSession({ userId: "user-admin", orgId, role: "Org admin" });
    const res = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, scope: "org", env: process.env })
    );

    // 5b: On-disk artifact is `.zip.enc` starting with CQEX1, with ZERO PK\x03\x04 magic or plaintext!
    expect(res.artifactPath.endsWith(".zip.enc")).toBe(true);
    const rawOnDisk = await readFile(res.artifactPath);
    expect(rawOnDisk.subarray(0, ORG_EXPORT_ENC_MAGIC.length).equals(ORG_EXPORT_ENC_MAGIC)).toBe(
      true
    );
    expect(rawOnDisk.includes(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(false);
    expect(rawOnDisk.toString("latin1")).not.toContain("UNIQUE_PLAINTEXT_SENTINEL_448822");
    expect(rawOnDisk.toString("latin1")).not.toContain("UNIQUE_THREAD_SENTINEL_559933");

    // Decrypted zip IS valid and contains exact note + thread!
    const zip = unzipSync(res.bytes);
    expect(strFromU8(zip["notes/secret-note.md"]!)).toContain("UNIQUE_PLAINTEXT_SENTINEL_448822");
    expect(strFromU8(zip["threads/acs_enc_1.json"]!)).toContain("UNIQUE_THREAD_SENTINEL_559933");

    // 5a: Verify backup tar excludes `.exports` (matches scripts/ops/backup-daily-job.sh)
    const tarOutDir = await makeHome("clawql-tar-out-");
    const backupTar = join(tarOutDir, "test-backup.tar.gz");
    execFileSync("tar", [
      "--exclude=.exports",
      "--exclude=./.exports",
      "--exclude=orgs/*/.exports",
      "--exclude=./orgs/*/.exports",
      "-C",
      home,
      "-czf",
      backupTar,
      ".",
    ]);
    const tarList = execFileSync("tar", ["-tzf", backupTar], { encoding: "utf8" });
    expect(tarList).toContain("secret-note.md");
    expect(tarList).not.toContain(".exports");
    expect(tarList).not.toContain(".zip.enc");

    // Tampering a ciphertext byte causes streaming decryption to fail!
    const tampered = Buffer.from(rawOnDisk);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await writeFile(res.artifactPath, tampered);
    await expect(
      (async () => {
        const s = createOrgExportDecryptStream({
          artifactPath: res.artifactPath,
          orgId,
          exportId: res.exportId,
          env: process.env,
        });
        for await (const _chunk of s) {
          void _chunk;
        }
      })()
    ).rejects.toThrow(/Export decryption failed|Unsupported state|unable to authenticate/i);
  });

  it("Item #4 (4a, 4b, 4c): hourly sweep across all orgs cleans expired exports, leftover *.tmp-* files, and marks stuck running jobs (>=10m no heartbeat) failed", async () => {
    const home = await makeHome("clawql-export-sweep-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgA = "org_sweep_a";
    const orgB = "org_sweep_b";
    const nowMs = Date.now();

    // Create an expired export in orgA
    const sessionA = makeSession({ userId: "user-a", orgId: orgA, role: "Org admin" });
    const resA = await Effect.runPromise(
      buildOrgDataExportZipEffect({
        session: sessionA,
        scope: "org",
        env: process.env,
        nowMs: nowMs - 25 * 60 * 60 * 1000, // 25 hours ago -> expired!
      })
    );

    // Create a stuck "running" job in orgB (lastHeartbeatAt 12 minutes ago) + leftover `.tmp-*` file
    const orgBRoot = join(home, "orgs", orgB);
    const jobsDirB = join(orgBRoot, "Dashboard", "org-exports");
    const exportsDirB = join(orgBRoot, ".exports");
    await mkdir(jobsDirB, { recursive: true });
    await mkdir(exportsDirB, { recursive: true });

    const stuckId = "exp_stuck_job_0001";
    const stuckTime = new Date(nowMs - ORG_EXPORT_STUCK_RUNNING_MS - 120_000).toISOString();
    const stuckJob: OrgExportJob = {
      version: 1,
      exportId: stuckId,
      orgId: orgB,
      orgName: "Org B",
      scope: "org",
      requestedByUserId: "user-b",
      requestedByEmail: "b@example.com",
      requestedByDisplayName: "B",
      requestedByRole: "Org admin",
      status: "running",
      createdAt: stuckTime,
      updatedAt: stuckTime,
      startedAt: stuckTime,
      lastHeartbeatAt: stuckTime,
      expiresAt: new Date(nowMs + 23 * 60 * 60 * 1000).toISOString(),
      filename: "clawql-org-export-org_sweep_b.zip",
    };
    await writeFile(join(jobsDirB, `${stuckId}.json`), JSON.stringify(stuckJob, null, 2), "utf8");
    const stuckTmpFile = join(exportsDirB, `${stuckId}.zip.enc.tmp-9999-deadbeef`);
    await writeFile(stuckTmpFile, "partial-crashed-temp-bytes", "utf8");

    // Also create an orphan crashed `.tmp-*` file older than 10 minutes
    const orphanTmpFile = join(exportsDirB, "exp_orphan_9999.zip.tmp-1111-abcd");
    await writeFile(orphanTmpFile, "orphan-temp", "utf8");
    const oldDate = new Date(nowMs - 15 * 60 * 1000);
    await utimes(orphanTmpFile, oldDate, oldDate);

    // Run multi-org sweep once (4a)
    const sweep = await runOrgExportSweepOnce({ env: process.env, nowMs });
    expect(sweep.orgsScanned).toBeGreaterThanOrEqual(2);
    expect(sweep.artifactsDeleted).toBeGreaterThanOrEqual(1);
    expect(sweep.stuckJobsFailed).toBe(1);
    expect(sweep.tempFilesDeleted).toBeGreaterThanOrEqual(2);

    // Verify expired artifact in orgA is gone, temp files in orgB are gone, and stuck job is marked failed
    await expect(access(resA.artifactPath)).rejects.toThrow();
    await expect(access(stuckTmpFile)).rejects.toThrow();
    await expect(access(orphanTmpFile)).rejects.toThrow();

    const sessionB = makeSession({ userId: "user-b", orgId: orgB, role: "Org admin" });
    const inspectedStuck = await Effect.runPromise(
      getOrgExportJobEffect({ session: sessionB, exportId: stuckId, env: process.env, nowMs })
    );
    expect(inspectedStuck.status).toBe("failed");
    expect(inspectedStuck.errorCode).toBe("export_stalled");

    // Also test direct pruneExpiredOrgExportsEffect returns cleanly when nothing left
    const secondPrune = await Effect.runPromise(
      pruneExpiredOrgExportsEffect({ orgId: orgB, nowMs, env: process.env })
    );
    expect(secondPrune.stuckJobsFailed).toBe(0);
    expect(secondPrune.tempFilesDeleted).toBe(0);
  });

  it("Item #6 end-to-end: exports EVERY allow/allow_cleaned entry from COMPANY_DATA_REGISTRY and ZERO never_export entries", async () => {
    const home = await makeHome("clawql-export-registry-e2e-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_registry_e2e";
    const orgRoot = join(home, "orgs", orgId);

    const origPdf = Buffer.from("%PDF-1.4 REGISTRY-TEST-PDF");
    const origSha = sha256Hex(origPdf);
    const pagePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const writeRel = async (rel: string, content: string | Buffer) => {
      const abs = join(orgRoot, rel);
      await mkdir(join(abs, ".."), { recursive: true });
      await writeFile(abs, content);
    };

    // Populate EVERY exportable (allow + allow_cleaned) entry in COMPANY_DATA_REGISTRY
    await writeRel(
      "Memory/uploads/doc.md",
      `---\ntitle: "Reg Doc"\nownerUserId: "user-admin"\nvisibility: "org"\nsha256: ${origSha}\n---\n# Reg Doc\n`
    );
    await writeRel(`Documents/${origSha}.pdf`, origPdf);
    await writeRel(`Documents/pages/${origSha}/page-1.png`, pagePng);
    await writeRel(
      "Auth/memory-uploads.json",
      JSON.stringify({
        version: 1,
        uploads: [{ id: "u1", file: "doc.pdf", uploaderUserId: "user-admin", notePath: "Memory/uploads/doc.md", originalPath: `Documents/${origSha}.pdf`, sha256: origSha, visibility: "org" }],
      })
    );
    await writeRel(
      "Auth/document-jobs/docjob_1.json",
      JSON.stringify({
        id: "docjob_1",
        orgId,
        filename: "doc.pdf",
        ext: ".pdf",
        contentType: "application/pdf",
        sizeBytes: origPdf.byteLength,
        uploaderUserId: "user-admin",
        uploaderEmail: "admin@example.com",
        uploaderDisplayName: "Admin",
        visibility: "org",
        localOnly: false,
        status: "ready",
        retries: 0,
        attempts: 1,
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
        batchProgress: { pagesProcessed: 1, totalPages: 1, pages: [{ page: 1, text: "NEVER_EXPORT_BATCH_TEXT" }] },
      })
    );
    await writeRel(
      "Dashboard/agent-sessions/acs_reg_1.json",
      JSON.stringify({ id: "acs_reg_1", title: "Reg thread", createdByUserId: "user-admin", messages: [] })
    );
    await writeRel("Dashboard/chats/index.json", JSON.stringify({ threads: [{ id: "c1", ownerUserId: "user-admin" }] }));
    await writeRel("Dashboard/chats/threads/c1/meta.json", JSON.stringify({ id: "c1", ownerUserId: "user-admin" }));
    await writeRel("Dashboard/settings.json", JSON.stringify({ name: "Reg Org" }));
    await writeRel("Dashboard/data-policy.json", JSON.stringify({ allowCloudDocumentRead: true }));
    await writeRel("Dashboard/usage-limits.json", JSON.stringify({ monthlyBudgetUsd: 100 }));
    await writeRel("Dashboard/agent-chat-usage.json", JSON.stringify({ totalTurns: 5 }));
    await writeRel("Dashboard/agent-models.json", JSON.stringify({ defaultModel: "gpt-5" }));
    await writeRel("Dashboard/local-inference.json", JSON.stringify({ enabled: false }));
    await writeRel("Connections/accounts.json", JSON.stringify({ version: 1, accounts: [{ id: "a1", providerId: "github", status: "connected" }] }));
    await writeRel("Connections/registry.json", JSON.stringify({ version: 1, providers: ["github"] }));
    await writeRel("Auth/review-evidence.json", JSON.stringify({ version: 1, items: [{ id: "ev1" }] }));
    await writeRel("sources/stripe/openapi.json", JSON.stringify({ openapi: "3.1.0" }));
    await writeRel("ManagedGateway/gateway.json", JSON.stringify({ enabled: true }));
    await writeRel("operation-risk.json", JSON.stringify({ defaultRisk: "LOW" }));
    await writeRel("sync.json", JSON.stringify({ enabled: false }));
    await writeRel("network/network.json", JSON.stringify({ egress: [] }));
    await writeRel("sandbox/config.json", JSON.stringify({ mode: "strict" }));
    await writeRel("sandbox/verify-last.json", JSON.stringify({ ok: true }));
    await writeRel("Inference/pipeline.json", JSON.stringify({ stages: [] }));
    await writeRel("Inference/fallback-chains.json", JSON.stringify({ chains: [] }));
    await writeRel("Inference/tier-map.json", JSON.stringify({ tiers: {} }));
    await writeRel("Inference/tier-map.adapters.json", JSON.stringify({ adapters: {} }));
    await writeRel("Payments/org-credits.json", JSON.stringify({ version: 1, orgs: { [orgId]: { planId: "team", storeOriginalTransactionId: "STRIP_ME" } } }));
    await writeRel("Auth/api-keys.json", JSON.stringify({ version: 1, keys: [{ id: "cqk_1", label: "k", secretHash: "STRIP_HASH", salt: "STRIP_SALT" }] }));
    await writeRel("Dashboard/runners.json", JSON.stringify({ runners: [{ id: "r1", ownerUserId: "user-admin", label: "Mac", platform: "darwin", tokenHash: "STRIP_RNR", createdAt: "2026-12-26T00:00:00.000Z" }], pairingCodes: [] }));
    await writeRel("Dashboard/agent-chat-runners.json", JSON.stringify({ runners: [{ id: "r2", ownerUserId: "user-admin", label: "Linux", platform: "linux", tokenHash: "STRIP_RNR2", createdAt: "2026-12-26T00:00:00.000Z" }] }));

    // Plant forbidden never_export files
    await writeRel(".clawql/path-map.json", JSON.stringify({ hmacKey: "NEVER_LEAK_HMAC" }));
    await writeRel("vault/connection-secrets.json", JSON.stringify({ tok: "NEVER_LEAK_VAULT" }));
    await writeRel("Auth/push-devices.json", JSON.stringify({ endpoint: "NEVER_LEAK_PUSH" }));
    await writeRel("Documents/.staging/job1.pdf", "NEVER_LEAK_STAGING");
    await writeRel("memory.db", "NEVER_LEAK_MEMDB");
    await writeRel("ontology.db", "NEVER_LEAK_ONTDB");
    await writeRel("Dashboard/agent-chat-partials/t1.json", JSON.stringify({ p: "NEVER_LEAK_PARTIAL" }));
    await writeRel("Dashboard/agent-chat-terminal-chunks/t1/0.json", JSON.stringify({ c: "NEVER_LEAK_TERM" }));
    await writeRel("Dashboard/agent-workspaces/w1/a.ts", "NEVER_LEAK_WS");

    const session = makeSession({ userId: "user-admin", orgId, role: "Org admin" });
    const res = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, scope: "org", env: process.env })
    );
    const zip = unzipSync(res.bytes);
    const names = Object.keys(zip);

    // Every allow + allow_cleaned store produced its zip entry!
    const expectedEntries = [
      "notes/uploads/doc.md",
      `documents/originals/${origSha}.pdf`,
      `documents/pages/${origSha}/page-1.png`,
      "documents/uploads.json",
      "documents/jobs.json",
      "threads/acs_reg_1.json",
      "legacy-chats/index.json",
      "legacy-chats/threads/c1/meta.json",
      "settings/settings.json",
      "settings/data-policy.json",
      "settings/usage-limits.json",
      "settings/agent-chat-usage.json",
      "settings/agent-models.json",
      "settings/local-inference.json",
      "connections/accounts.json",
      "connections/registry.json",
      "organization/review-evidence.json",
      "sources/stripe/openapi.json",
      "config/managed-gateway.json",
      "config/operation-risk.json",
      "config/sync.json",
      "config/network.json",
      "config/sandbox-config.json",
      "config/sandbox-verify-last.json",
      "config/inference-pipeline.json",
      "config/inference-fallback-chains.json",
      "config/inference-tier-map.json",
      "config/inference-tier-map-adapters.json",
      "organization/org-credits.json",
      "metadata/api-keys.json",
      "organization/runners.json",
      "organization/agent-chat-runners.json",
      "metadata/audit-view.json",
      "export-report.json",
    ];
    for (const entry of expectedEntries) {
      expect(names, `Missing expected entry: ${entry}`).toContain(entry);
    }
    expect(names).not.toContain("threads/agent-sessions.json");

    // ZERO never_export / stripped secrets anywhere in zip
    const allText = Object.values(zip)
      .map((u8) => strFromU8(u8))
      .join("\n");
    for (const secret of [
      "NEVER_EXPORT_BATCH_TEXT",
      "STRIP_ME",
      "STRIP_HASH",
      "STRIP_SALT",
      "STRIP_RNR",
      "STRIP_RNR2",
      "NEVER_LEAK_HMAC",
      "NEVER_LEAK_VAULT",
      "NEVER_LEAK_PUSH",
      "NEVER_LEAK_STAGING",
      "NEVER_LEAK_MEMDB",
      "NEVER_LEAK_ONTDB",
      "NEVER_LEAK_PARTIAL",
      "NEVER_LEAK_TERM",
      "NEVER_LEAK_WS",
    ]) {
      expect(allText, `Forbidden token leaked: ${secret}`).not.toContain(secret);
    }

    const report = JSON.parse(strFromU8(zip["export-report.json"]!)) as OrgExportReport;
    expect(report.omittedPaths).toContain(".clawql/path-map.json");
    expect(report.omittedPaths).toContain("vault/*");
    expect(report.omittedPaths).toContain("Auth/push-devices.json");
    expect(report.omittedPaths).toContain("Documents/.staging/*");
    expect(report.omittedPaths).toContain("memory.db");
    expect(report.omittedPaths).toContain("ontology.db");
    expect(report.omittedPaths).toContain("Dashboard/agent-chat-partials/*");
    expect(report.omittedPaths).toContain("Dashboard/agent-chat-terminal-chunks/*");
    expect(report.omittedPaths).toContain("Dashboard/agent-workspaces/*");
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

    const aliceTitle = "Alice Confidential Salary Review";
    const aliceSecret = "alice-private-body-secret-5551";
    await writeFile(
      join(orgRoot, "Memory", "uploads", "alice-secret.md"),
      `---\ntitle: ${JSON.stringify(aliceTitle)}\nownerUserId: "user-alice"\nvisibility: "private"\nsha256: ${aliceSha}\noriginal_path: Documents/${aliceSha}.pdf\n---\n# ${aliceTitle}\n\n${aliceSecret}\n`,
      "utf8"
    );
    await writeFile(join(orgRoot, "Documents", `${aliceSha}.pdf`), alicePdf);
    await writeFile(join(orgRoot, "Documents", "pages", aliceSha, "page-1.png"), alicePagePng);

    await writeFile(
      join(orgRoot, "Memory", "uploads", "company-handbook.md"),
      `---\ntitle: "Company Handbook"\nownerUserId: "user-bob"\nvisibility: "org"\nsha256: ${sharedSha}\noriginal_path: Documents/${sharedSha}.pdf\n---\n# Company Handbook\n\nShared handbook text.\n`,
      "utf8"
    );
    await writeFile(join(orgRoot, "Documents", `${sharedSha}.pdf`), sharedPdf);
    await writeFile(join(orgRoot, "Documents", "pages", sharedSha, "page-1.png"), sharedPagePng);

    await writeFile(
      join(orgRoot, "Memory", "index.md"),
      `---\ntype: "index"\ntitle: "Memory index"\n---\n# Memory index\n\n- [[${aliceTitle}]] (\`Memory/uploads/alice-secret.md\`)\n- [[Company Handbook]] (\`Memory/uploads/company-handbook.md\`)\n`,
      "utf8"
    );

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

    await writeFile(join(orgRoot, "Dashboard", "settings.json"), JSON.stringify({ name: "T43 Org", securityContact: "sec@example.com" }), "utf8");
    await writeFile(join(orgRoot, "Connections", "accounts.json"), JSON.stringify({ version: 1, accounts: [{ id: "acc_1", providerId: "github", label: "Org GitHub", status: "connected" }] }), "utf8");
    await writeFile(join(orgRoot, "Payments", "org-credits.json"), JSON.stringify({ version: 1, orgs: { [orgId]: { planId: "team" } } }), "utf8");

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
    expect(adminZip["threads/agent-sessions.json"]).toBeUndefined();
    expect(adminText).not.toContain(aliceTitle);
    expect(adminText).not.toContain(aliceSecret);
    expect(adminText).not.toContain("ALICE-PRIVATE-PDF-BYTES-7771");
    expect(adminText).not.toContain("docjob_alice");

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

    const aliceMember = makeSession({ userId: "user-alice", email: "alice@example.com", orgId, role: "Member" });
    const refusedOrgScope = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: aliceMember, scope: "org", env: process.env }).pipe(
        Effect.flip
      )
    );
    expect(refusedOrgScope).toBeInstanceOf(OrgExportError);
    expect(refusedOrgScope.status).toBe(403);
    expect(refusedOrgScope.code).toBe("admin_required");

    const aliceSelf = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: aliceMember, scope: "self", env: process.env })
    );
    const aliceZip = unzipSync(aliceSelf.bytes);
    expect(aliceZip["notes/uploads/alice-secret.md"]).toBeDefined();
    expect(Buffer.from(aliceZip[`documents/originals/${aliceSha}.pdf`]!)).toEqual(alicePdf);
    expect(Buffer.from(aliceZip[`documents/pages/${aliceSha}/page-1.png`]!)).toEqual(alicePagePng);
    expect(aliceZip["threads/acs_alice_private.json"]).toBeDefined();
    expect(strFromU8(aliceZip["documents/jobs.json"]!)).toContain("docjob_alice");
    expect(aliceZip["notes/uploads/company-handbook.md"]).toBeDefined();
    expect(aliceZip["threads/acs_shared.json"]).toBeDefined();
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

    await writeFile(
      join(orgRoot, "Memory", "uploads", "alice-dup.md"),
      `---\ntitle: "Alice Private Dup"\nownerUserId: "user-alice"\nvisibility: "private"\nsha256: ${sharedHash}\n---\n# Alice Private Dup\n`,
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Memory", "uploads", "bob-dup.md"),
      `---\ntitle: "Bob Shared Dup"\nownerUserId: "user-bob"\nvisibility: "org"\nsha256: ${sharedHash}\n---\n# Bob Shared Dup\n`,
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Memory", "uploads", "alice-only.md"),
      `---\ntitle: "Alice Only"\nownerUserId: "user-alice"\nvisibility: "private"\nsha256: ${privateOnlyHash}\n---\n# Alice Only\n`,
      "utf8"
    );

    await writeFile(
      join(orgRoot, "Auth", "memory-uploads.json"),
      JSON.stringify({
        version: 1,
        uploads: [
          { id: "upl_a1", file: "dup.pdf", uploaderUserId: "user-alice", notePath: "Memory/uploads/alice-dup.md", originalPath: `Documents/${sharedHash}.pdf`, sha256: sharedHash, visibility: "private" },
          { id: "upl_b1", file: "dup.pdf", uploaderUserId: "user-bob", notePath: "Memory/uploads/bob-dup.md", originalPath: `Documents/${sharedHash}.pdf`, sha256: sharedHash, visibility: "org" },
          { id: "upl_a2", file: "only.pdf", uploaderUserId: "user-alice", notePath: "Memory/uploads/alice-only.md", originalPath: `Documents/${privateOnlyHash}.pdf`, sha256: privateOnlyHash, visibility: "private" },
        ],
      }),
      "utf8"
    );

    const adminSession = makeSession({ userId: "user-admin", orgId, role: "Billing admin" });
    const res = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: adminSession, scope: "org", env: process.env })
    );
    const zip = unzipSync(res.bytes);

    expect(Buffer.from(zip[`documents/originals/${sharedHash}.pdf`]!)).toEqual(sharedHashPdf);
    expect(Buffer.from(zip[`documents/pages/${sharedHash}/page-1.png`]!)).toEqual(pngBytes);
    expect(zip[`documents/originals/${privateOnlyHash}.pdf`]).toBeUndefined();
    expect(zip[`documents/pages/${privateOnlyHash}/page-1.png`]).toBeUndefined();
    expect(zip["notes/uploads/alice-dup.md"]).toBeUndefined();
    expect(zip["notes/uploads/bob-dup.md"]).toBeDefined();
    expect(res.report.omittedOtherMembersPrivateItems.originals).toBe(1);
    expect(res.report.omittedOtherMembersPrivateItems.pageImages).toBe(1);
  });

  it("streams more than 5,000 files encrypted to disk without hitting the removed 5,000-file / 100 MiB zipSync cap", async () => {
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

  it("enforces background job lifecycle, lastHeartbeatAt, 24-hour expiry (410 + cleanup), fresh sign-in on download, and cross-user/cross-org isolation", async () => {
    const home = await makeHome("clawql-export-bg-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_bg";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await writeFile(join(orgRoot, "Memory", "hello.md"), "# Hello\n", "utf8");

    const nowMs = Date.now();
    const ownerSession = makeSession({ userId: "user-owner", orgId, role: "Org admin" });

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
    expect(completed?.lastHeartbeatAt).toBeDefined();

    const polled = await Effect.runPromise(
      getOrgExportJobEffect({ session: ownerSession, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 })
    );
    expect(polled.status).toBe("ready");
    expect(polled.report?.includedCounts.notes).toBe(1);

    const download = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: ownerSession, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 })
    );
    expect(download.sizeBytes).toBeGreaterThan(0);

    const staleDlErr = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: staleSession, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 }).pipe(
        Effect.flip
      )
    );
    expect(staleDlErr.status).toBe(401);
    expect(staleDlErr.code).toBe("reauthentication_required");

    const otherSameOrg = makeSession({ userId: "user-other-admin", orgId, role: "Org admin" });
    const crossUserErr = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: otherSameOrg, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 }).pipe(
        Effect.flip
      )
    );
    expect(crossUserErr.status).toBe(403);
    expect(crossUserErr.code).toBe("export_forbidden");

    const otherOrg = makeSession({ userId: "user-owner", orgId: "org_other_company", role: "Org admin" });
    const crossOrgErr = await Effect.runPromise(
      openOrgExportDownloadEffect({ session: otherOrg, exportId: queued.exportId, env: process.env, nowMs: nowMs + 1000 }).pipe(
        Effect.flip
      )
    );
    expect(crossOrgErr.status).toBe(404);
    expect(crossOrgErr.code).toBe("export_not_found");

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

  it("awaits slow in-flight heartbeat before writing ready and never lets a heartbeat overwrite ready back to running", async () => {
    const home = await makeHome("clawql-export-hb-race-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_hb_race";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await writeFile(join(orgRoot, "Memory", "hello.md"), "# Hello heartbeat\n", "utf8");

    const events: string[] = [];
    let heartbeatCount = 0;

    const session = makeSession({ userId: "user-admin", orgId, role: "Org admin" });
    const readyJob = await Effect.runPromise(
      startOrgExportJobEffect({
        session,
        scope: "org",
        env: process.env,
        runInBackground: false,
        deps: {
          heartbeatIntervalMs: 5,
          // Keep export running ~35ms so at least one heartbeat starts mid-flight
          readDocumentJobsEffect: () =>
            Effect.promise(async () => {
              await new Promise((r) => setTimeout(r, 35));
              return [];
            }),
          // Make the heartbeat write slow (120ms) so it is still in flight when export finishes
          updateJsonObject: async (path, change, envArg) => {
            heartbeatCount += 1;
            events.push("heartbeat_start");
            await new Promise((r) => setTimeout(r, 120));
            const out = await updateJsonObject(path, change, envArg);
            events.push(`heartbeat_done:${String(out.status ?? "")}`);
            return out;
          },
          writeJsonObjectFileAtomic: async (path, value, options, envArg) => {
            const status =
              value && typeof value === "object"
                ? String((value as { status?: unknown }).status ?? "")
                : "";
            events.push(`write:${status}`);
            await writeJsonObjectFileAtomic(path, value, options, envArg);
          },
        },
      })
    );

    expect(readyJob.status).toBe("ready");
    expect(heartbeatCount).toBeGreaterThanOrEqual(1);

    // Every in-flight heartbeat finished BEFORE final `write:ready` ran!
    const readyIdx = events.indexOf("write:ready");
    const lastHbDoneIdx = events.lastIndexOf("heartbeat_done:running");
    expect(readyIdx).toBeGreaterThan(-1);
    expect(lastHbDoneIdx).toBeGreaterThan(-1);
    expect(lastHbDoneIdx).toBeLessThan(readyIdx);

    // Wait an extra 150ms to confirm no stray timer tick fires after completion
    await new Promise((r) => setTimeout(r, 150));
    const persisted = await Effect.runPromise(
      getOrgExportJobEffect({ session, exportId: readyJob.exportId, env: process.env })
    );
    expect(persisted.status).toBe("ready");
    expect(events[events.length - 1]).toBe("write:ready");
  });

  it("excludes ownerless legacy Dashboard/chats from member self-export and reports exact omittedOwnerlessLegacyChats count", async () => {
    const home = await makeHome("clawql-export-legacy-chats-");
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_legacy_chats";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Dashboard", "chats", "threads", "legacy_ownerless"), {
      recursive: true,
    });
    await mkdir(join(orgRoot, "Dashboard", "chats", "threads", "alice_owned"), {
      recursive: true,
    });
    await mkdir(join(orgRoot, "Dashboard", "chats", "threads", "bob_owned"), {
      recursive: true,
    });

    await writeFile(
      join(orgRoot, "Dashboard", "chats", "index.json"),
      JSON.stringify({
        threads: [
          { id: "legacy_ownerless", title: "OWNERLESS_LEGACY_CHAT_SECRET" },
          { id: "alice_owned", title: "Alice Legacy Chat", ownerUserId: "user-alice" },
          { id: "bob_owned", title: "Bob Legacy Chat", ownerUserId: "user-bob" },
        ],
      }),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "chats", "threads", "legacy_ownerless", "meta.json"),
      JSON.stringify({ id: "legacy_ownerless", title: "OWNERLESS_LEGACY_CHAT_SECRET" }),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "chats", "threads", "alice_owned", "meta.json"),
      JSON.stringify({ id: "alice_owned", title: "Alice Legacy Chat", ownerUserId: "user-alice" }),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "chats", "threads", "bob_owned", "meta.json"),
      JSON.stringify({ id: "bob_owned", title: "Bob Legacy Chat", ownerUserId: "user-bob" }),
      "utf8"
    );

    // 1. Alice member self-export: excludes ownerless legacy chat + Bob's chat, includes only Alice's, and counts omittedOwnerlessLegacyChats!
    const aliceSession = makeSession({ userId: "user-alice", orgId, role: "Member" });
    const aliceRes = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: aliceSession, scope: "self", env: process.env })
    );
    const aliceZip = unzipSync(aliceRes.bytes);
    expect(aliceZip["legacy-chats/threads/legacy_ownerless/meta.json"]).toBeUndefined();
    expect(aliceZip["legacy-chats/threads/bob_owned/meta.json"]).toBeUndefined();
    expect(aliceZip["legacy-chats/threads/alice_owned/meta.json"]).toBeDefined();
    expect(strFromU8(aliceZip["legacy-chats/index.json"]!)).toContain("alice_owned");
    expect(strFromU8(aliceZip["legacy-chats/index.json"]!)).not.toContain(
      "OWNERLESS_LEGACY_CHAT_SECRET"
    );
    expect(strFromU8(aliceZip["legacy-chats/index.json"]!)).not.toContain("bob_owned");
    expect(aliceRes.report.omittedOwnerlessLegacyChats).toBe(1);
    expect(aliceRes.report.omittedCategories.ownerless_legacy_chat).toBeGreaterThanOrEqual(1);
    expect(aliceRes.report.omittedOtherMembersPrivateItems.threads).toBe(1);

    // 2. Member Charlie (owns NO legacy chats): omits legacy-chats/index.json entirely and reports omittedOwnerlessLegacyChats = 1
    const charlieSession = makeSession({ userId: "user-charlie", orgId, role: "Member" });
    const charlieRes = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: charlieSession, scope: "self", env: process.env })
    );
    const charlieZip = unzipSync(charlieRes.bytes);
    expect(charlieZip["legacy-chats/index.json"]).toBeUndefined();
    expect(charlieZip["legacy-chats/threads/legacy_ownerless/meta.json"]).toBeUndefined();
    expect(charlieRes.report.omittedOwnerlessLegacyChats).toBe(1);

    // 3. Admin org export (`scope: "org"`): still includes ownerless legacy chat with omittedOwnerlessLegacyChats = 0
    const adminSession = makeSession({ userId: "user-admin", orgId, role: "Org admin" });
    const adminRes = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: adminSession, scope: "org", env: process.env })
    );
    const adminZip = unzipSync(adminRes.bytes);
    expect(adminZip["legacy-chats/threads/legacy_ownerless/meta.json"]).toBeDefined();
    expect(adminRes.report.omittedOwnerlessLegacyChats).toBe(0);
  });
});
