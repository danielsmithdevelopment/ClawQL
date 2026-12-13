import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { unzipSync, strFromU8 } from "fflate";
import { afterEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

import {
  buildOrgDataExportZipEffect,
  isPathContainedInOrgHome,
  looksLikeRawApiKeySecret,
  OrgExportError,
  redactSecretFields,
  resolveOrgExportRootEffect,
  shouldSkipExportPath,
} from "./org-export";

describe("org-export helpers", () => {
  it("redacts secret fields but keeps hashes and prefixes", () => {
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
      stats,
    ) as Record<string, unknown>;
    expect(out.secret).toBe("[REDACTED]");
    expect(out.OPENAI_API_KEY).toBe("[REDACTED]");
    expect(out.secretHash).toBe("deadbeef");
    expect(out.salt).toBe("s1");
    expect(out.keyPrefix).toBe("cqk_abc");
    expect(out.label).toBe("ops");
    expect(stats.redacted).toBeGreaterThanOrEqual(2);
  });

  it("detects raw cqk secrets and skip paths", () => {
    expect(looksLikeRawApiKeySecret("cqk_abcd1234_supersecretpart")).toBe(true);
    expect(looksLikeRawApiKeySecret("cqk_abcd1234")).toBe(false);
    expect(shouldSkipExportPath("Auth/.env")).toBe(true);
    expect(shouldSkipExportPath("certs/tls.pem")).toBe(true);
    expect(shouldSkipExportPath("Auth/api-keys.json")).toBe(false);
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
  let home: string;

  afterEach(() => {
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevSource === undefined) delete process.env.CLAWQL_MANAGED_DATA_SOURCE;
    else process.env.CLAWQL_MANAGED_DATA_SOURCE = prevSource;
  });

  it("rejects path-escape org ids via sanitize/containment", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-export-"));
    process.env.CLAWQL_HOME = home;
    const err = await Effect.runPromise(
      resolveOrgExportRootEffect({ orgId: "../etc", env: process.env }).pipe(Effect.flip),
    );
    expect(err).toBeInstanceOf(OrgExportError);
    expect(err.code).toMatch(/org_invalid|path_escape/);
  });

  it("zips org home without plaintext secrets and includes metadata", async () => {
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
        2,
      ),
      "utf8",
    );
    await writeFile(
      join(orgRoot, "Dashboard", "settings.json"),
      JSON.stringify({ name: "Export Org", token: "session-token-xyz" }, null, 2),
      "utf8",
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
      buildOrgDataExportZipEffect({ session, env: process.env }),
    );

    expect(result.contentType).toBe("application/zip");
    expect(result.filename).toContain(orgId);
    expect(result.fileCount).toBeGreaterThanOrEqual(4);

    const unzipped = unzipSync(result.bytes);
    const names = Object.keys(unzipped).sort();
    expect(names).toContain("metadata/export-manifest.json");
    expect(names).toContain("metadata/api-keys.json");
    expect(names).toContain("metadata/audit-view.json");
    expect(names).toContain("org-home/Auth/api-keys.json");
    expect(names).toContain("org-home/Dashboard/settings.json");
    expect(names).toContain("org-home/note.md");
    expect(names.some((n) => n.includes(".env"))).toBe(false);

    const keysMeta = JSON.parse(strFromU8(unzipped["metadata/api-keys.json"]!)) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(keysMeta.keys[0]?.id).toBe("cqk_exporttest01");
    expect(keysMeta.keys[0]?.secretHash).toBe("abc123hash");
    expect(keysMeta.keys[0]?.secret).toBeUndefined();
    expect(JSON.stringify(keysMeta)).not.toContain("SHOULD_NOT_APPEAR");

    const homeKeys = JSON.parse(strFromU8(unzipped["org-home/Auth/api-keys.json"]!)) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(homeKeys.keys[0]?.secret).toBe("[REDACTED]");
    expect(homeKeys.keys[0]?.secretHash).toBe("abc123hash");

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
  });
});
