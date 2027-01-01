/**
 * Wire tests for POST /org/export, GET /org/export, and GET /org/export/[exportId].
 * Verifies admin vs member self-export, background streaming jobs, fresh sign-in,
 * cross-user/cross-org isolation, and 24-hour link expiry (410 Gone).
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  damageDocumentJob,
  damageState,
  plantFile,
  readState,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  exportArtifactPath,
  ORG_EXPORT_ENC_MAGIC,
  waitForOrgExportJobForTests,
  type OrgExportReport,
} from "@/lib/managed/live/org-export";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

function exportRequest(token: string, path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("host", "127.0.0.1:3040");
  return new Request(`http://127.0.0.1:3040${path}`, { ...init, headers });
}

const ORG = "org_wire_export";
const OTHER_ORG = "org_wire_export_other";

describe("Org & member export HTTP wire", () => {
  let stub: SupabaseStub;
  let home: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_ORG_EXPORT_EXPIRY_SECONDS",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome();
    applyManagedEnv({ home, stub });
    delete process.env.CLAWQL_E2E_HARNESS;
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    delete process.env.CLAWQL_ORG_EXPORT_EXPIRY_SECONDS;
    await provisionInternalWireOrg(ORG);
    await provisionInternalWireOrg(OTHER_ORG);
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function registerUser(input: {
    token: string;
    userId: string;
    email: string;
    role: string;
    orgId: string;
    orgRole: "billing_admin" | "member";
  }): Promise<void> {
    stub.users.set(input.token, {
      id: input.userId,
      email: input.email,
      app_metadata: {
        role: input.role,
        org_id: input.orgId,
        org_name: input.orgId,
      },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: input.orgId,
      userId: input.userId,
      email: input.email,
      orgRole: input.orgRole,
    });
  }

  it("supports background POST /org/export, status polling, 24h download link, member self-export, and strict access controls", async () => {
    const orgRoot = join(home, "orgs", ORG);
    const alicePdf = Buffer.from("%PDF-1.4 wire-alice-private-pdf");
    const aliceSha = createHash("sha256").update(alicePdf).digest("hex");

    await mkdir(join(orgRoot, "Memory", "uploads"), { recursive: true });
    await mkdir(join(orgRoot, "Documents", "pages", aliceSha), { recursive: true });
    await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
    await mkdir(join(orgRoot, "Auth"), { recursive: true });

    await writeFile(
      join(orgRoot, "Memory", "uploads", "alice-note.md"),
      `---\ntitle: "Alice Private Wire Note"\nownerUserId: "user-alice"\nvisibility: "private"\nsha256: ${aliceSha}\n---\n# Alice Private Wire Note\n\nwire-alice-secret-phrase\n`,
      "utf8"
    );
    await writeFile(
      join(orgRoot, "Memory", "uploads", "shared-note.md"),
      `---\ntitle: "Shared Wire Note"\nownerUserId: "user-admin"\nvisibility: "org"\n---\n# Shared Wire Note\n\nwire-shared-content\n`,
      "utf8"
    );
    await writeFile(join(orgRoot, "Documents", `${aliceSha}.pdf`), alicePdf);
    await writeFile(
      join(orgRoot, "Documents", "pages", aliceSha, "page-1.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47])
    );
    await plantFile(
      join(orgRoot, "Auth", "memory-uploads.json"),
      JSON.stringify({
        version: 1,
        uploads: [
          {
            id: "upl_alice_wire",
            file: "alice.pdf",
            uploaderUserId: "user-alice",
            notePath: "Memory/uploads/alice-note.md",
            originalPath: `Documents/${aliceSha}.pdf`,
            sha256: aliceSha,
            visibility: "private",
          },
        ],
      })
    );
    await plantFile(
      join(orgRoot, "Dashboard", "settings.json"),
      JSON.stringify({ name: "Wire Org", securityContact: "sec@wire.example" })
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const adminFresh = mintAccessTokenJwt({ sub: "user-admin", auth_time: nowSec });
    const adminStale = mintAccessTokenJwt({ sub: "user-admin", auth_time: nowSec - 600 });
    const aliceFresh = mintAccessTokenJwt({ sub: "user-alice", auth_time: nowSec });
    const otherOrgAdmin = mintAccessTokenJwt({ sub: "user-other-org", auth_time: nowSec });

    await registerUser({
      token: adminFresh,
      userId: "user-admin",
      email: "admin@example.com",
      role: "Org admin",
      orgId: ORG,
      orgRole: "billing_admin",
    });
    await registerUser({
      token: adminStale,
      userId: "user-admin",
      email: "admin@example.com",
      role: "Org admin",
      orgId: ORG,
      orgRole: "billing_admin",
    });
    await registerUser({
      token: aliceFresh,
      userId: "user-alice",
      email: "alice@example.com",
      role: "Member",
      orgId: ORG,
      orgRole: "member",
    });
    await registerUser({
      token: otherOrgAdmin,
      userId: "user-other-org",
      email: "other@example.com",
      role: "Org admin",
      orgId: OTHER_ORG,
      orgRole: "billing_admin",
    });

    const rootRoute = await import("./route");
    const idRoute = await import("./[exportId]/route");

    // 1. Member cannot request scope=org (403)
    const memberOrgRes = await rootRoute.POST(
      exportRequest(aliceFresh, "/org/export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "org" }),
      })
    );
    expect(memberOrgRes.status).toBe(403);

    // 2. Admin starts background org export (202)
    const startAdminRes = await rootRoute.POST(
      exportRequest(adminFresh, "/org/export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "org" }),
      })
    );
    expect(startAdminRes.status).toBe(202);
    const startedAdmin = (await startAdminRes.json()) as {
      exportId: string;
      statusUrl: string;
      downloadUrl: string;
    };
    expect(startedAdmin.exportId).toMatch(/^exp_/);
    await waitForOrgExportJobForTests(startedAdmin.exportId);

    // 3. Owner polls status -> 200 with report omitting Alice's private items
    const pollRes = await idRoute.GET(
      exportRequest(adminFresh, startedAdmin.statusUrl, { method: "GET" }),
      { params: Promise.resolve({ exportId: startedAdmin.exportId }) }
    );
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as { status: string; report: OrgExportReport };
    expect(polled.status).toBe("ready");
    expect(polled.report.omittedOtherMembersPrivateItems.notes).toBe(1);
    expect(polled.report.omittedOtherMembersPrivateItems.originals).toBe(1);
    expect(polled.report.omittedOtherMembersPrivateItems.pageImages).toBe(1);

    // 4. Stale sign-in is refused on download (401)
    const staleDownloadRes = await idRoute.GET(
      exportRequest(adminStale, startedAdmin.downloadUrl, { method: "GET" }),
      { params: Promise.resolve({ exportId: startedAdmin.exportId }) }
    );
    expect(staleDownloadRes.status).toBe(401);

    // 5. Another member in same org is refused download (403)
    const crossUserRes = await idRoute.GET(
      exportRequest(aliceFresh, startedAdmin.downloadUrl, { method: "GET" }),
      { params: Promise.resolve({ exportId: startedAdmin.exportId }) }
    );
    expect(crossUserRes.status).toBe(403);

    // 6. Another org gets 404
    const crossOrgRes = await idRoute.GET(
      exportRequest(otherOrgAdmin, startedAdmin.downloadUrl, { method: "GET" }),
      { params: Promise.resolve({ exportId: startedAdmin.exportId }) }
    );
    expect(crossOrgRes.status).toBe(404);

    // 7. Owner with fresh sign-in downloads streamed decrypted zip -> 200, while on-disk `.zip.enc` is encrypted!
    const onDiskArtifact = exportArtifactPath({
      orgRoot,
      orgId: ORG,
      exportId: startedAdmin.exportId,
      env: process.env,
    });
    const rawDiskBytes = await readFile(onDiskArtifact);
    expect(rawDiskBytes.subarray(0, ORG_EXPORT_ENC_MAGIC.length).equals(ORG_EXPORT_ENC_MAGIC)).toBe(
      true
    );
    expect(rawDiskBytes.includes(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(false);
    expect(rawDiskBytes.toString("latin1")).not.toContain("wire-shared-content");

    const adminDownloadRes = await idRoute.GET(
      exportRequest(adminFresh, startedAdmin.downloadUrl, { method: "GET" }),
      { params: Promise.resolve({ exportId: startedAdmin.exportId }) }
    );
    expect(adminDownloadRes.status).toBe(200);
    expect(adminDownloadRes.headers.get("content-type")).toBe("application/zip");
    const adminZip = unzipSync(new Uint8Array(await adminDownloadRes.arrayBuffer()));
    expect(strFromU8(adminZip["notes/uploads/shared-note.md"]!)).toContain("wire-shared-content");
    expect(adminZip["settings/settings.json"]).toBeDefined();
    expect(adminZip["notes/uploads/alice-note.md"]).toBeUndefined();
    expect(adminZip[`documents/originals/${aliceSha}.pdf`]).toBeUndefined();

    // 8. Member self-export via GET /org/export?scope=self -> 200 zip with Alice's private items and ZERO admin settings
    const aliceSelfRes = await rootRoute.GET(
      exportRequest(aliceFresh, "/org/export?scope=self", { method: "GET" })
    );
    expect(aliceSelfRes.status).toBe(200);
    const aliceZip = unzipSync(new Uint8Array(await aliceSelfRes.arrayBuffer()));
    expect(strFromU8(aliceZip["notes/uploads/alice-note.md"]!)).toContain(
      "wire-alice-secret-phrase"
    );
    expect(Buffer.from(aliceZip[`documents/originals/${aliceSha}.pdf`]!)).toEqual(alicePdf);
    expect(aliceZip[`documents/pages/${aliceSha}/page-1.png`]).toBeDefined();
    expect(aliceZip["notes/uploads/shared-note.md"]).toBeDefined();
    expect(aliceZip["settings/settings.json"]).toBeUndefined();
  });

  it("SEC-04: hostile note and key names come out of an export as the same text, in files no browser runs", async () => {
    const hostile = `<script>alert(1)</script> O'Neil "ops" \u{1F680}`;
    const token = mintAccessTokenJwt({
      sub: "user-admin",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser({
      token,
      userId: "user-admin",
      email: "admin@example.com",
      role: "Org admin",
      orgId: ORG,
      orgRole: "billing_admin",
    });
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const uploads = join(home, "orgs", ORG, "Memory", "uploads");
    await mkdir(uploads, { recursive: true });
    await writeFile(join(uploads, "note.md"), `---\nvisibility: "org"\n---\n# ${hostile}\n`);
    const { POST: keys } = await import("@/app/api/managed/keys/route");
    const headers = { "content-type": "application/json" };
    const key = await keys(
      exportRequest(token, "/api/managed/keys", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: hostile }),
      })
    );
    expect(key.status).toBe(200);

    const { POST } = await import("./route");
    const { GET } = await import("./[exportId]/route");
    const res = await POST(
      exportRequest(token, "/org/export", {
        method: "POST",
        headers,
        body: JSON.stringify({ scope: "org" }),
      })
    );
    const started = (await res.json()) as { exportId: string; downloadUrl: string };
    await waitForOrgExportJobForTests(started.exportId);
    const download = await GET(exportRequest(token, started.downloadUrl), {
      params: Promise.resolve({ exportId: started.exportId }),
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toMatch(/^attachment/);

    const zip = unzipSync(new Uint8Array(await download.arrayBuffer()));
    expect(strFromU8(zip["notes/uploads/note.md"]!)).toContain(`# ${hostile}\n`);
    const names: string[] = [];
    JSON.parse(strFromU8(zip["metadata/api-keys.json"]!), (field, value) => {
      if (field === "name") names.push(value);
      return value;
    });
    expect(names).toContain(hostile);
    expect(Object.keys(zip).filter((name) => /\.(html?|svg|xml|js)$/i.test(name))).toEqual([]);
  });

  it("DEL-04: leaves damaged JSON files out of the export and lists each one, without copying their text", async () => {
    const orgRoot = join(home, "orgs", ORG);
    const damaged = [
      "Dashboard/settings.json",
      "Dashboard/agent-sessions.json",
      "Dashboard/chats/index.json",
      "Dashboard/chats/threads/chat_1/meta.json",
      "Auth/document-jobs/job_1.json",
      "Auth/api-keys.json",
      "Connections/accounts.json",
      "Payments/org-credits.json",
      "sources/petstore/spec.json",
    ];
    for (const userId of ["user-damaged-1", "user-damaged-2", "user-damaged-3"]) {
      await registerUser({
        token: mintAccessTokenJwt({ sub: userId, auth_time: Math.floor(Date.now() / 1000) }),
        userId,
        email: `${userId}@example.com`,
        role: "Org admin",
        orgId: ORG,
        orgRole: "billing_admin",
      });
    }
    const creditsPath = join(orgRoot, "Payments", "org-credits.json");
    const savedCredits = process.env.CLAWQL_STATE_DATABASE_URL
      ? await readState<Record<string, unknown>>(creditsPath)
      : null;
    // In Postgres the credits row is also the membership record. Damaging it
    // makes the membership check unavailable, so that file is checked after the
    // other damaged files have been exported and listed.
    const damagedNow = process.env.CLAWQL_STATE_DATABASE_URL
      ? damaged.filter((rel) => rel !== "Payments/org-credits.json")
      : damaged;
    for (const rel of damagedNow) {
      await mkdir(join(orgRoot, rel, ".."), { recursive: true });
      if (rel.startsWith("Auth/document-jobs/")) {
        await damageDocumentJob(join(orgRoot, rel), process.env, '{"token":"damagedfiletext');
      } else {
        await damageState(join(orgRoot, rel), process.env, '{"token":"damagedfiletext');
      }
    }
    await plantFile(
      join(orgRoot, "Dashboard", "usage-limits.json"),
      JSON.stringify({ note: "readablefiletext" })
    );
    const rootRoute = await import("./route");
    const idRoute = await import("./[exportId]/route");
    // A new admin each time: exports are rate limited per person.
    const runExport = async (userId: string) => {
      const admin = mintAccessTokenJwt({ sub: userId, auth_time: Math.floor(Date.now() / 1000) });
      await registerUser({
        token: admin,
        userId,
        email: `${userId}@example.com`,
        role: "Org admin",
        orgId: ORG,
        orgRole: "billing_admin",
      });
      const started = (await (
        await rootRoute.POST(
          exportRequest(admin, "/org/export", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ scope: "org" }),
          })
        )
      ).json()) as { exportId: string; downloadUrl: string };
      const job = await waitForOrgExportJobForTests(started.exportId);
      return { job, started, admin };
    };

    const { job, started, admin } = await runExport("user-damaged-1");
    expect(job?.status, job?.error).toBe("ready");
    const zip = await idRoute.GET(exportRequest(admin, started.downloadUrl, { method: "GET" }), {
      params: Promise.resolve({ exportId: started.exportId }),
    });
    expect(zip.status).toBe(200);
    const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    const report = JSON.parse(strFromU8(files["export-report.json"]!)) as OrgExportReport;
    expect(
      report.skippedUnreadable
        .filter((file) => file.reason === "damaged_json")
        .map((file) => file.path)
        .sort()
    ).toEqual([...damagedNow].sort());
    const everything = Object.values(files)
      .map((bytes) => strFromU8(bytes, true))
      .join("\n");
    expect(everything).not.toContain("damagedfiletext");
    expect(everything).toContain("readablefiletext");

    if (savedCredits) {
      await damageState(creditsPath, process.env, '{"token":"damagedfiletext');
      const blocked = await rootRoute.POST(
        exportRequest(admin, "/org/export", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope: "org" }),
        })
      );
      const blockedText = await blocked.text();
      expect(blocked.status).toBe(503);
      expect(blockedText).toContain("Organization membership check unavailable");
      expect(blockedText).not.toContain("damagedfiletext");
      await plantFile(creditsPath, JSON.stringify(savedCredits));
    }

    // These two files say what is private, so the export must stop instead of guessing.
    const privacyFiles = ["Auth/memory-uploads.json", "Dashboard/agent-chat-private-threads.json"];
    for (const [i, rel] of privacyFiles.entries()) {
      await damageState(join(orgRoot, rel), process.env, '{"damaged');
      const refused = await runExport(`user-damaged-${i + 2}`);
      expect(refused.job?.status, rel).toBe("failed");
      await plantFile(join(orgRoot, rel), "{}");
    }
  });

  it("returns 410 Gone once an export link expires", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const adminFresh = mintAccessTokenJwt({ sub: "user-admin", auth_time: nowSec });
    await registerUser({
      token: adminFresh,
      userId: "user-admin",
      email: "admin@example.com",
      role: "Org admin",
      orgId: ORG,
      orgRole: "billing_admin",
    });

    // Set 1-second expiry via env to exercise live HTTP 410 path
    process.env.CLAWQL_ORG_EXPORT_EXPIRY_SECONDS = "1";
    const rootRoute = await import("./route");
    const idRoute = await import("./[exportId]/route");

    const startRes = await rootRoute.POST(
      exportRequest(adminFresh, "/org/export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "org" }),
      })
    );
    expect(startRes.status).toBe(202);
    const started = (await startRes.json()) as { exportId: string; downloadUrl: string };
    await waitForOrgExportJobForTests(started.exportId);

    await new Promise((r) => setTimeout(r, 1_150));

    const expiredRes = await idRoute.GET(
      exportRequest(adminFresh, started.downloadUrl, { method: "GET" }),
      { params: Promise.resolve({ exportId: started.exportId }) }
    );
    expect(expiredRes.status).toBe(410);
    const expiredBody = (await expiredRes.json()) as { code?: string };
    expect(expiredBody.code).toBe("export_expired");
  });
});
