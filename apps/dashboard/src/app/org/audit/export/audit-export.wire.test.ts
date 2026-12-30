/**
 * Verifiable audit chain export (`GET /org/audit/export`, T35-5).
 * Verifies auth, billing-admin, fresh sign-in, rate-limit, zip/JSON bundle,
 * standalone verifier script, and audit event recording.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Effect } from "effect";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  readAuditLogText,
  rewriteAuditLog,
} from "../../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  appendManagedAuditChainEntryEffect,
  loadManagedAuditChainRecordsEffect,
  resetOrgAuditKeyCacheForTests,
} from "@/lib/managed/live/audit-chain";
import {
  applyManagedEnv,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
  ensureInternalWireMember,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_wire_audit_export";

describe("GET /org/audit/export wire", () => {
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
    "CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_PER_MIN",
    "CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_IP_PER_MIN",
    "VAULT_ADDR",
    "VAULT_TOKEN",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome();
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_MANAGED_ORG_ID = ORG;
    delete process.env.CLAWQL_E2E_HARNESS;
    await provisionInternalWireOrg(ORG);
    // Tight budgets so 429 is easy to hit in this suite.
    process.env.CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_PER_MIN = "2";
    process.env.CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_IP_PER_MIN = "2";
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function registerUser(
    token: string,
    input: { userId?: string; role?: string; orgId?: string; orgRole?: "billing_admin" | "member" | "org_admin" } = {},
  ): Promise<void> {
    const userId = input.userId ?? "user-audit-admin";
    const orgId = input.orgId ?? ORG;
    const role = input.role ?? "Billing admin";
    stub.users.set(token, {
      id: userId,
      email: "admin@example.com",
      app_metadata: {
        role,
        org_id: orgId,
        org_name: "Audit Export Wire Org",
      },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId,
      userId,
      email: "admin@example.com",
      orgRole: input.orgRole ?? (role === "Member" ? "member" : "billing_admin"),
    });
  }

  it("refuses unauthenticated requests", async () => {
    const { GET } = await import("./route");
    const res = await GET(
      new Request("http://127.0.0.1:3040/org/audit/export", {
        headers: { host: "127.0.0.1:3040" },
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses non-admin members", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-member",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-member", role: "Member" });
    const { GET } = await import("./route");
    const res = await GET(
      managedRequest(token, {
        method: "GET",
        headers: { "x-forwarded-for": "198.51.100.10" },
      }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses stale sign-in (> 5 minutes) with 401 reauthentication_required", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-stale",
      auth_time: Math.floor(Date.now() / 1000) - 600,
    });
    await registerUser(token, { userId: "user-audit-stale", role: "Billing admin" });
    const { GET } = await import("./route");
    const res = await GET(
      managedRequest(token, {
        method: "GET",
        url: "http://127.0.0.1:3040/org/audit/export",
        headers: { "x-forwarded-for": "198.51.100.15" },
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("reauthentication_required");
  });

  it("returns 200 application/zip verifiable audit export bundle and records org.audit_export event", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-admin",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { role: "Billing admin" });
    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        entry: {
          id: "aud_wire_1",
          orgId: ORG,
          time: "12:00:00",
          actor: "admin@example.com",
          action: "settings.update",
          outcome: "Updated org settings",
          tone: "ok",
        },
      })
    );

    const { GET } = await import("./route");
    const res = await GET(
      managedRequest(token, {
        method: "GET",
        url: "http://127.0.0.1:3040/org/audit/export",
        headers: { "x-forwarded-for": "198.51.100.20" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="clawql-audit-export-org_wire_audit_export-\d{4}-\d{2}-\d{2}\.zip"$/
    );

    const buf = new Uint8Array(await res.arrayBuffer());
    const files = unzipSync(buf);
    expect(files["manifest.json"]).toBeTruthy();
    expect(files["entries-decrypted.json"]).toBeTruthy();
    expect(files["audit-chain.raw.jsonl"]).toBeTruthy();
    expect(files["verify-audit-chain.mjs"]).toBeTruthy();

    const manifest = JSON.parse(Buffer.from(files["manifest.json"]!).toString("utf8")) as {
      chainVerification: { ok: boolean };
      entryCount: number;
    };
    expect(manifest.chainVerification.ok).toBe(true);
    expect(manifest.entryCount).toBeGreaterThanOrEqual(1);

    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId: ORG }));
    expect(records.some((r) => r.action === "org.audit_export")).toBe(true);
  });

  it("rate-limits repeated export requests", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-rate",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-audit-rate", role: "Billing admin" });
    const { GET } = await import("./route");
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await GET(
        managedRequest(token, {
          method: "GET",
          url: "http://127.0.0.1:3040/org/audit/export",
          headers: { "x-forwarded-for": "198.51.100.30" },
        }),
      );
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 2).every((s) => s === 200)).toBe(true);
    expect(statuses.some((s) => s === 429)).toBe(true);
  });

  it("returns 503 Service Unavailable with no-store when Vault is temporarily unreachable", async () => {
    let vaultDown = false;
    const store = new Map<string, Record<string, unknown>>();
    const vaultServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (vaultDown) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ errors: ["vault unreachable"] }));
        return;
      }
      const m = /^\/v1\/secret\/data\/(.+)$/.exec(req.url ?? "");
      if (m && req.method === "GET") {
        const rec = store.get(m[1]!);
        res.writeHead(rec ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(rec ? { data: { data: rec, metadata: { version: 1 } } } : { errors: [] }));
        return;
      }
      if (m && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { data: Record<string, unknown> };
          store.set(m[1]!, body.data);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { version: 1 } }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => vaultServer.listen(0, "127.0.0.1", r));
    const addr = vaultServer.address();
    if (!addr || typeof addr === "string") throw new Error("no port");

    try {
      process.env.VAULT_ADDR = `http://127.0.0.1:${addr.port}`;
      process.env.VAULT_TOKEN = "wire-vault-token";

      const token = mintAccessTokenJwt({
        sub: "user-audit-vault-503",
        auth_time: Math.floor(Date.now() / 1000),
      });
      await registerUser(token, { userId: "user-audit-vault-503", role: "Billing admin" });
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          entry: {
            id: "aud_wire_503",
            orgId: ORG,
            time: "12:00:00",
            actor: "admin@example.com",
            action: "settings.update",
            outcome: "Encrypted entry",
            tone: "ok",
          },
        })
      );

      resetOrgAuditKeyCacheForTests();
      vaultDown = true;

      const { GET } = await import("./route");
      const res = await GET(
        managedRequest(token, {
          method: "GET",
          url: "http://127.0.0.1:3040/org/audit/export",
          headers: { "x-forwarded-for": "198.51.100.40" },
        }),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("vault_unavailable");
    } finally {
      resetOrgAuditKeyCacheForTests();
      await new Promise<void>((r, j) => vaultServer.close((e) => (e ? j(e) : r())));
    }
  });

  it("reports 'Could not be decrypted' and decryptionFailureCount when Vault key exists but an entry is corrupt", async () => {
    const { resolveManagedAuditChainPathEffect } = await import("@/lib/managed/live/audit-chain");
    const token = mintAccessTokenJwt({
      sub: "user-audit-corrupt",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-audit-corrupt", role: "Billing admin" });
    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        entry: {
          id: "aud_wire_corrupt_1",
          orgId: ORG,
          time: "12:10:00",
          actor: "admin@example.com",
          action: "settings.update",
          outcome: "Corruptible entry",
          tone: "ok",
        },
      })
    );

    const chainPath = await Effect.runPromise(resolveManagedAuditChainPathEffect({ orgId: ORG }));
    const lines = (await readAuditLogText({ path: chainPath, orgId: ORG })).trim().split("\n");
    const rec = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
    rec.encryptedDetails = {
      ...(rec.encryptedDetails as Record<string, unknown>),
      ciphertext: "YmFkX2NpcGhlcnRleHQ=",
    };
    lines[lines.length - 1] = JSON.stringify(rec);
    await rewriteAuditLog({ path: chainPath, orgId: ORG }, `${lines.join("\n")}\n`);

    const { GET } = await import("./route");
    const res = await GET(
      managedRequest(token, {
        method: "GET",
        url: "http://127.0.0.1:3040/org/audit/export",
        headers: { "x-forwarded-for": "198.51.100.50" },
      }),
    );
    expect(res.status).toBe(200);
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const manifest = JSON.parse(Buffer.from(files["manifest.json"]!).toString("utf8")) as {
      decryptionFailureCount: number;
    };
    expect(manifest.decryptionFailureCount).toBe(1);
    const decrypted = JSON.parse(
      Buffer.from(files["entries-decrypted.json"]!).toString("utf8")
    ) as { entries: Array<{ id: string; outcome: string; decryptionFailed?: boolean; cryptoShredded?: boolean }> };
    const bad = decrypted.entries.find((e) => e.id === "aud_wire_corrupt_1");
    expect(bad?.decryptionFailed).toBe(true);
    expect(bad?.cryptoShredded).toBeUndefined();
    expect(bad?.outcome).toBe("Could not be decrypted");
  });
});
