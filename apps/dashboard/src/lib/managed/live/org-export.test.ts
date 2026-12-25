import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { unzipSync, strFromU8 } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

import {
  buildOrgDataExportZipEffect,
  exportKeyMetadataFields,
  isPathContainedInOrgHome,
  looksLikeRawApiKeySecret,
  OrgExportError,
  redactSecretFields,
  resolveOrgExportRootEffect,
  shouldSkipExportPath,
} from "./org-export";

function fakeAccessToken(authTimeSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ auth_time: authTimeSec })).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("org-export helpers", () => {
  it("redacts secret fields, omits hashes/salt, keeps prefixes", () => {
    const stats = { redacted: 0 };
    const out = redactSecretFields(
      {
        id: "cqk_abc",
        secret: "cqk_abc_plainsecretvalue",
        secretHash: "deadbeef",
        salt: "s1",
        keyPrefix: "cqk_abc",
        OPENAI_API_KEY: "sk-live-xxx",
        label: "ops",
      },
      stats
    ) as Record<string, unknown>;
    expect(out.secret).toBe("[REDACTED]");
    expect(out.OPENAI_API_KEY).toBe("[REDACTED]");
    expect(out.secretHash).toBeUndefined();
    expect(out.salt).toBeUndefined();
    expect(out.keyPrefix).toBe("cqk_abc");
    expect(out.label).toBe("ops");
    expect(stats.redacted).toBeGreaterThanOrEqual(3);
  });

  it("omits secretHash and salt from key metadata projection", () => {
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
    expect(meta.keyPrefix).toBe("cqk_export");
    expect(meta.label).toBe("CI");
    expect(meta.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(meta.lastUsedAt).toBe("2026-02-01T00:00:00.000Z");
    expect(meta.secretHash).toBeUndefined();
    expect(meta.salt).toBeUndefined();
    expect(meta.secret).toBeUndefined();
    expect(JSON.stringify(meta)).not.toContain("SHOULD_NOT_APPEAR");
    expect(JSON.stringify(meta)).not.toContain("abc123hash");
  });

  it("detects raw cqk secrets and skip paths", () => {
    expect(looksLikeRawApiKeySecret("cqk_abcd1234_supersecretpart")).toBe(true);
    expect(looksLikeRawApiKeySecret("cqk_abcd1234")).toBe(false);
    expect(shouldSkipExportPath("Auth/.env")).toBe(true);
    expect(shouldSkipExportPath("certs/tls.pem")).toBe(true);
    expect(shouldSkipExportPath("Auth/api-keys.json")).toBe(false);
    expect(shouldSkipExportPath("memory.db")).toBe(true);
    expect(shouldSkipExportPath("Memory/memory.db-wal")).toBe(true);
  });

  it("enforces path containment", () => {
    const root = "/tmp/clawql/orgs/org_acme";
    expect(isPathContainedInOrgHome(root, "/tmp/clawql/orgs/org_acme/Auth/x.json")).toBe(true);
    expect(isPathContainedInOrgHome(root, "/tmp/clawql/orgs/org_other/x.json")).toBe(false);
    expect(isPathContainedInOrgHome(root, "/tmp/clawql/orgs/org_acme/../org_other")).toBe(false);
  });
});

describe("buildOrgDataExportZipEffect", () => {
  const prevHome = process.env.CLAWQL_HOME;
  const prevSource = process.env.CLAWQL_MANAGED_DATA_SOURCE;
  const prevStateUrl = process.env.CLAWQL_STATE_DATABASE_URL;
  let home: string;

  beforeEach(() => {
    // These cases write the journal and key files. A state database URL would
    // make export read Postgres and skip the files under test.
    delete process.env.CLAWQL_STATE_DATABASE_URL;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevSource === undefined) delete process.env.CLAWQL_MANAGED_DATA_SOURCE;
    else process.env.CLAWQL_MANAGED_DATA_SOURCE = prevSource;
    if (prevStateUrl === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
    else process.env.CLAWQL_STATE_DATABASE_URL = prevStateUrl;
  });

  it("rejects path-escape org ids via sanitize/containment", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-export-"));
    process.env.CLAWQL_HOME = home;
    const err = await Effect.runPromise(
      resolveOrgExportRootEffect({ orgId: "../etc", env: process.env }).pipe(Effect.flip)
    );
    expect(err).toBeInstanceOf(OrgExportError);
    expect(err.code).toMatch(/org_invalid|path_escape/);
  });

  it("refuses export when sign-in is not fresh", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-export-stale-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    const orgId = "org_export_stale";
    await mkdir(join(home, "orgs", orgId), { recursive: true });

    const staleAuth = Math.floor(Date.now() / 1000) - 600;
    const session = {
      ...MOCK_MANAGED_SESSION,
      mode: "supabase" as const,
      orgId,
      orgName: "Stale Org",
      role: "Billing admin",
      accessToken: fakeAccessToken(staleAuth),
    };

    const err = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, env: process.env }).pipe(Effect.flip)
    );
    expect(err).toBeInstanceOf(OrgExportError);
    expect(err.code).toBe("reauthentication_required");
    expect(err.status).toBe(401);
  });

  it("skips connection-secrets.json and oauth-pending.json entirely", () => {
    expect(shouldSkipExportPath("vault/connection-secrets.json")).toBe(true);
    expect(shouldSkipExportPath("Connections/oauth-pending.json")).toBe(true);
    expect(shouldSkipExportPath("Connections/accounts.json")).toBe(false);
  });

  it("skips corrupt JSON instead of copying raw buffers, omits hashes from metadata", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-export-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_acme";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Auth"), { recursive: true });
    await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
    await writeFile(
      join(orgRoot, "Auth", "api-keys.json"),
      JSON.stringify(
        {
          version: 1,
          keys: [
            {
              id: "cqk_exporttest01",
              secretHash: "abc123hash",
              salt: "salty",
              subjectId: "user-1",
              role: "member",
              scope: ["execute"],
              orgId,
              label: "CI",
              createdAt: "2026-01-01T00:00:00.000Z",
              secret: "cqk_exporttest01_SHOULD_NOT_APPEAR",
            },
          ],
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "settings.json"),
      JSON.stringify({ name: "Export Org", token: "session-token-xyz" }, null, 2),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Auth", "broken.json"),
      '{ "secret": "cqk_broken01_LEAKME_PLEASE", not-json',
      "utf8"
    );
    await writeFile(join(orgRoot, "Auth", ".env"), "RAW=supersecret\n", "utf8");
    await writeFile(join(orgRoot, "note.md"), "# hello\n", "utf8");

    const session = {
      ...MOCK_MANAGED_SESSION,
      orgId,
      orgName: "Export Org",
      role: "Billing admin",
    };

    const result = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, env: process.env })
    );

    expect(result.contentType).toBe("application/zip");
    expect(result.filename).toContain(orgId);
    expect(result.fileCount).toBeGreaterThanOrEqual(4);
    expect(result.skipped.some((s) => s.path === "org-home/Auth/broken.json")).toBe(true);
    expect(result.skipped.find((s) => s.path === "org-home/Auth/broken.json")?.reason).toBe(
      "unparseable_json"
    );

    const unzipped = unzipSync(result.bytes);
    const names = Object.keys(unzipped).sort();
    expect(names).toContain("metadata/export-manifest.json");
    expect(names).toContain("metadata/api-keys.json");
    expect(names).toContain("metadata/audit-view.json");
    expect(names).toContain("org-home/Auth/api-keys.json");
    expect(names).toContain("org-home/Dashboard/settings.json");
    expect(names).toContain("org-home/note.md");
    expect(names).not.toContain("org-home/Auth/broken.json");
    expect(names.some((n) => n.includes(".env"))).toBe(false);

    const manifest = JSON.parse(strFromU8(unzipped["metadata/export-manifest.json"]!)) as {
      skipped: Array<{ path: string; reason: string }>;
      limits: { maxFiles: number; maxUncompressedBytes: number };
    };
    expect(manifest.skipped.some((s) => s.path === "org-home/Auth/broken.json")).toBe(true);
    expect(manifest.limits.maxFiles).toBeGreaterThan(0);
    expect(manifest.limits.maxUncompressedBytes).toBeGreaterThan(0);

    const keysMeta = JSON.parse(strFromU8(unzipped["metadata/api-keys.json"]!)) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(keysMeta.keys[0]?.id).toBe("cqk_exporttest01");
    expect(keysMeta.keys[0]?.secretHash).toBeUndefined();
    expect(keysMeta.keys[0]?.salt).toBeUndefined();
    expect(keysMeta.keys[0]?.secret).toBeUndefined();
    expect(JSON.stringify(keysMeta)).not.toContain("SHOULD_NOT_APPEAR");
    expect(JSON.stringify(keysMeta)).not.toContain("abc123hash");

    const homeKeys = JSON.parse(strFromU8(unzipped["org-home/Auth/api-keys.json"]!)) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(homeKeys.keys[0]?.secret).toBe("[REDACTED]");
    expect(homeKeys.keys[0]?.secretHash).toBeUndefined();
    expect(homeKeys.keys[0]?.salt).toBeUndefined();

    const settings = JSON.parse(strFromU8(unzipped["org-home/Dashboard/settings.json"]!)) as {
      token: string;
    };
    expect(settings.token).toBe("[REDACTED]");

    const allText = Object.values(unzipped)
      .map((u8) => strFromU8(u8))
      .join("\n");
    expect(allText).not.toContain("SHOULD_NOT_APPEAR");
    expect(allText).not.toContain("session-token-xyz");
    expect(allText).not.toContain("supersecret");
    expect(allText).not.toContain("LEAKME_PLEASE");
  });

  it("keeps a private title and sentence out of the whole zip for another member", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-export-private-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_private";
    const orgRoot = join(home, "orgs", orgId);
    const title = "Hidden acquisition plan";
    const sentence = "private-export-sentence-zzz unique";
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await mkdir(join(orgRoot, "Auth"), { recursive: true });
    await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
    await writeFile(
      join(orgRoot, "Memory", "hidden-acquisition-plan.md"),
      `---\ntitle: ${JSON.stringify(title)}\nownerUserId: "user-a"\nvisibility: "private"\n---\n# ${title}\n\n${sentence}\n`,
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Memory", "index.md"),
      `---\ntype: "index"\ntitle: "Memory index"\n---\n# Memory index\n\n- [[${title}]] \`(Memory/hidden-acquisition-plan.md)\`\n- [[${title}]]\n`,
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Memory", "log.md"),
      `---\ntype: "log"\ntitle: "Memory vault log"\n---\n# Memory vault log\n\n- **2026-12-25T00:00:00.000Z** — [[${title}]] (\`Memory/hidden-acquisition-plan.md\`)\n`,
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Auth", "memory-uploads.json"),
      JSON.stringify(
        {
          version: 1,
          uploads: [
            {
              id: "upl_1",
              file: `${title}.txt`,
              meta: "1 KB",
              addedBy: "user-a",
              uploaderUserId: "user-a",
              pipeline: "In vault",
              added: "now",
              status: "Indexed",
              tone: "ok",
              source: "people",
              notePath: "Memory/hidden-acquisition-plan.md",
              labels: [],
              sizeBytes: 12,
              contentType: "text/plain",
            },
          ],
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "agent-sessions.json"),
      JSON.stringify(
        {
          version: 2,
          sessions: [
            {
              id: "acs_private",
              title: "chat",
              createdByUserId: "user-a",
              usedPrivateNote: true,
              messages: [{ id: "m1", role: "agent", text: sentence, at: "now" }],
            },
          ],
        },
        null,
        2
      ),
      "utf8"
    );

    const session = {
      ...MOCK_MANAGED_SESSION,
      userId: "user-b",
      orgId,
      orgName: "Export Org",
      role: "Billing admin",
    };
    const result = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, env: process.env })
    );
    const unzipped = unzipSync(result.bytes);
    const allText = Object.values(unzipped)
      .map((u8) => strFromU8(u8))
      .join("\n");
    expect(allText).not.toContain(title);
    expect(allText).not.toContain(sentence);
    expect(allText).not.toContain("hidden-acquisition-plan");
    expect(result.skipped.some((s) => s.reason === "private_note")).toBe(true);
    expect(result.skipped.some((s) => s.path.includes("hidden-acquisition-plan"))).toBe(false);
  });

  it('does not rewrite unrelated text when a private note title is "Plan"', async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-export-plan-title-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_plan";
    const orgRoot = join(home, "orgs", orgId);
    const privateSentence = "plan-private-body-token-abc";
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
    await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
    await writeFile(
      join(orgRoot, "Memory", "plan.md"),
      `---\ntitle: "Plan"\nownerUserId: "user-a"\nvisibility: "private"\n---\n# Plan\n\n${privateSentence}\n`,
      "utf8"
    );
    await writeFile(
      join(orgRoot, "public-doc.md"),
      "The Plan for our plant and planning\n",
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Dashboard", "agent-sessions.json"),
      JSON.stringify(
        {
          version: 2,
          sessions: [
            {
              id: "acs_plan_chat",
              title: "Plan",
              createdByUserId: "user-a",
              usedPrivateNote: true,
              messages: [{ id: "m1", role: "user", text: "Plan" }],
            },
          ],
        },
        null,
        2
      ),
      "utf8"
    );

    const session = {
      ...MOCK_MANAGED_SESSION,
      userId: "user-b",
      orgId,
      role: "Billing admin",
    };
    const result = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, env: process.env })
    );
    const unzipped = unzipSync(result.bytes);
    expect(strFromU8(unzipped["org-home/public-doc.md"]!)).toBe(
      "The Plan for our plant and planning\n"
    );
    const journal = JSON.parse(strFromU8(unzipped["org-home/Dashboard/agent-sessions.json"]!)) as {
      sessions?: unknown[];
    };
    expect(journal.sessions).toEqual([]);
    const allText = Object.values(unzipped)
      .map((u8) => strFromU8(u8))
      .join("\n");
    expect(allText).not.toContain("[private]");
    expect(allText).not.toContain(privateSentence);
  });

  it("copies binary files byte-for-byte and skips memory.db", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-export-binary-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";

    const orgId = "org_export_binary";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    const binary = Buffer.from([0, 1, 2, 0x50, 0x6c, 0x61, 0x6e, 255]);
    await writeFile(join(orgRoot, "blob.bin"), binary);
    await writeFile(
      join(orgRoot, "Memory", "plan.md"),
      '---\ntitle: "Plan"\nownerUserId: "user-a"\nvisibility: "private"\n---\n# Plan\n\nhidden-binary-context\n',
      "utf8"
    );
    await writeFile(join(orgRoot, "memory.db"), "sqlite-should-not-export", "utf8");

    const session = {
      ...MOCK_MANAGED_SESSION,
      userId: "user-b",
      orgId,
      role: "Billing admin",
    };
    const result = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, env: process.env })
    );
    const unzipped = unzipSync(result.bytes);
    expect(Buffer.from(unzipped["org-home/blob.bin"]!)).toEqual(binary);
    expect(unzipped["org-home/memory.db"]).toBeUndefined();
    expect(result.skipped.some((s) => s.reason === "memory_db")).toBe(true);
  });
});
