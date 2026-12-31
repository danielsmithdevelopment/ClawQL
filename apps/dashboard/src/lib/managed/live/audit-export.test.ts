import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS,
  AUDIT_EXPORT_MAX_BYTES,
  AUDIT_EXPORT_PART_ENTRIES,
  ORG_DELETE_AUDIT_RETENTION_NOTICE,
  VERIFY_AUDIT_CHAIN_SCRIPT,
  AuditExportError,
  buildOrgAuditExportEffect,
} from "./audit-export";
import { appendManagedAuditChainEntryEffect } from "./audit-chain";
import type { ManagedSession } from "@/lib/managed/session";

function jwtWithAuthTime(authTimeSec: number): string {
  const payload = Buffer.from(JSON.stringify({ auth_time: authTimeSec })).toString("base64url");
  return `hdr.${payload}.sig`;
}

function billingAdminSession(orgId: string, authTimeSec: number): ManagedSession {
  return {
    userId: "user_admin_1",
    email: "admin@example.test",
    displayName: "Dana Admin",
    role: "Billing admin",
    orgId,
    orgName: "Audit Export Test Org",
    accessToken: jwtWithAuthTime(authTimeSec),
    mode: "supabase",
  };
}

describe("audit-export (T35-5)", () => {
  it("documents the same 5-minute fresh sign-in window and caps", () => {
    expect(AUDIT_EXPORT_FRESH_SIGN_IN_SECONDS).toBe(300);
    expect(AUDIT_EXPORT_PART_ENTRIES).toBe(20_000);
    expect(AUDIT_EXPORT_MAX_BYTES).toBe(50 * 1024 * 1024);
  });

  it("uses the exact Dec 26 approved pre-deletion confirmation wording", () => {
    expect(ORG_DELETE_AUDIT_RETENTION_NOTICE).toBe(
      "We keep a record that actions took place and when. The names, emails, file names and details in it become permanently unreadable. Copies in backups expire within 35 days."
    );
  });

  it("refuses stale sign-in (> 5 minutes) with 401 reauthentication_required", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-export-stale-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const orgId = "org_export_stale";
    const { createOrg } = await import("clawql-payments");
    await createOrg(
      {
        orgId,
        billingAdminTenantId: "user_admin_1",
        billingAdminEmail: "admin@example.test",
        planId: "starter",
      },
      { ...env, CLAWQL_CREDITS_ENABLED: "1" }
    );
    const staleSec = Math.floor(Date.now() / 1000) - 600;
    const err = await Effect.runPromise(
      buildOrgAuditExportEffect({
        session: billingAdminSession(orgId, staleSec),
        env,
      }).pipe(Effect.flip)
    );
    expect(err).toBeInstanceOf(AuditExportError);
    expect(err.status).toBe(401);
    expect(err.code).toBe("reauthentication_required");
  });

  it("exports a long log in parts that can be checked together", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-export-parts-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const orgId = "org_export_parts";
    const { createOrg } = await import("clawql-payments");
    await createOrg(
      {
        orgId,
        billingAdminTenantId: "user_admin_1",
        billingAdminEmail: "admin@example.test",
        planId: "starter",
      },
      { ...env, CLAWQL_CREDITS_ENABLED: "1" }
    );
    for (let i = 1; i <= 7; i += 1) {
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: `aud_tool_${i}`,
            orgId,
            time: "10:00:00",
            actor: "dana",
            action: i % 2 ? "tool.call" : "tool.refused",
            outcome: `call ${i}`,
            tone: "ok",
          },
        })
      );
    }
    const session = billingAdminSession(orgId, Math.floor(Date.now() / 1000));
    const files: string[] = [];
    const outcomes: string[] = [];
    // Each export adds its own entry, so the log grows from 7 to 9 while its parts are made.
    for (const part of [1, 2, 3]) {
      const result = await Effect.runPromise(
        buildOrgAuditExportEffect({ session, env, part, partEntries: 3 })
      );
      expect(result.filename).toContain(`-part-${part}-of-3.zip`);
      expect(result.payload.manifest).toMatchObject({
        part: { number: part, of: 3, firstSeq: part * 3 - 2, lastSeq: part * 3 },
        chainVerification: { ok: true },
      });
      outcomes.push(...result.payload.entries.map((entry) => entry.outcome));
      const file = join(home, `part-${part}.jsonl`);
      writeFileSync(file, unzipSync(result.bytes)["audit-chain.raw.jsonl"]!);
      files.push(file);
    }
    expect(outcomes.slice(0, 7)).toEqual([1, 2, 3, 4, 5, 6, 7].map((i) => `call ${i}`));

    const script = join(home, "verify.mjs");
    writeFileSync(script, VERIFY_AUDIT_CHAIN_SCRIPT);
    const verify = (...args: string[]) => {
      try {
        return JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: "utf8" }));
      } catch (error) {
        return JSON.parse((error as { stdout: string }).stdout);
      }
    };
    expect(verify(...files)).toMatchObject({ ok: true, records: 9, fromGenesis: true });
    expect(verify(files[0]!, files[2]!)).toMatchObject({ ok: false });
    expect(verify(files[1]!)).toMatchObject({ ok: false });
    expect(verify("--later-part", files[1]!)).toMatchObject({ ok: true, fromGenesis: false });

    const missing = await Effect.runPromise(
      buildOrgAuditExportEffect({ session, env, part: 9, partEntries: 3 }).pipe(Effect.flip)
    );
    expect(missing).toMatchObject({ status: 404, code: "export_part_not_found" });
  });

  it("builds a zip with decrypted entries, raw encrypted JSONL, T43 redaction, and working verify-audit-chain.mjs", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-audit-export-ok-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const orgId = "org_export_ok";
    const { createOrg } = await import("clawql-payments");
    await createOrg(
      {
        orgId,
        billingAdminTenantId: "user_admin_1",
        billingAdminEmail: "admin@example.test",
        planId: "starter",
      },
      { ...env, CLAWQL_CREDITS_ENABLED: "1" }
    );

    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_public_1",
          orgId,
          time: "10:00:00",
          actor: "Dana Admin",
          action: "settings.update",
          outcome: "Saved organization settings",
          tone: "ok",
        },
      })
    );
    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: "aud_private_other",
          orgId,
          time: "10:01:00",
          actor: "Priya Member",
          action: "memory.upload",
          outcome: "Uploaded document (noteId=note_priya_secret)",
          tone: "ok",
          noteId: "note_priya_secret",
          privateItem: true,
          privateOwnerUserId: "user_priya_2",
          details: { noteId: "note_priya_secret", visibility: "private", ownerUserId: "user_priya_2" },
        },
      })
    );

    const freshSec = Math.floor(Date.now() / 1000);
    const res = await Effect.runPromise(
      buildOrgAuditExportEffect({
        session: billingAdminSession(orgId, freshSec),
        env,
      })
    );
    expect(res.contentType).toBe("application/zip");
    expect(res.filename).toMatch(/^clawql-audit-export-org_export_ok-\d{4}-\d{2}-\d{2}\.zip$/);

    const files = unzipSync(res.bytes);
    expect(Object.keys(files).sort()).toEqual([
      "audit-chain.raw.jsonl",
      "entries-decrypted.json",
      "manifest.json",
      "verify-audit-chain.mjs",
    ]);

    const decrypted = JSON.parse(
      Buffer.from(files["entries-decrypted.json"]!).toString("utf8")
    ) as { entries: Array<{ id: string; outcome: string; privateRedacted?: boolean }> };
    const pub = decrypted.entries.find((e) => e.id === "aud_public_1");
    expect(pub?.outcome).toBe("Saved organization settings");
    const priv = decrypted.entries.find((e) => e.id === "aud_private_other");
    expect(priv?.privateRedacted).toBe(true);
    expect(priv?.outcome).not.toContain("note_priya_secret");

    // Raw JSONL contains encryptedDetails and NO plaintext actor/outcome.
    const rawJsonl = Buffer.from(files["audit-chain.raw.jsonl"]!).toString("utf8");
    expect(rawJsonl).not.toContain("Dana Admin");
    expect(rawJsonl).not.toContain("Priya Member");
    expect(rawJsonl).not.toContain("Saved organization settings");
    expect(rawJsonl).toContain('"cryptoVersion":"v1"');

    // Run the standalone verify-audit-chain.mjs script shipped inside the zip!
    const verifyDir = mkdtempSync(join(tmpdir(), "clawql-audit-verify-script-"));
    const scriptPath = join(verifyDir, "verify-audit-chain.mjs");
    const chainPath = join(verifyDir, "audit-chain.raw.jsonl");
    writeFileSync(scriptPath, Buffer.from(files["verify-audit-chain.mjs"]!));
    writeFileSync(chainPath, rawJsonl, "utf8");
    const stdout = execFileSync(process.execPath, [scriptPath, chainPath], { encoding: "utf8" });
    const verified = JSON.parse(stdout) as { ok: boolean; records: number };
    expect(verified.ok).toBe(true);
    expect(verified.records).toBe(2);
    expect(VERIFY_AUDIT_CHAIN_SCRIPT).toContain("recomputeHash");
  });
});
