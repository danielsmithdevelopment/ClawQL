/**
 * T16 step 8 wire test: GET /api/managed/documents/original
 * - Org B gets 404
 * - Colleague / admin gets 404 for another user's private document
 * - Owner gets 200 with Content-Disposition + X-Content-Type-Options: nosniff
 */
import { Effect } from "effect";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { uploadManagedMemoryFileEffect } from "@/lib/managed/live/memory-upload";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG_A = "org_t16_wire_a";
const ORG_B = "org_t16_wire_b";

describe("GET /api/managed/documents/original wire (T16 step 8)", () => {
  let stub: SupabaseStub;
  let home: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_MEMORY_DB",
    "CLAWQL_CREDITS_ENABLED",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t16-orig-wire-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "http://localhost:3040",
        CLAWQL_MEMORY_DB: "0",
        CLAWQL_CREDITS_ENABLED: "1",
      },
    });
    await provisionInternalWireOrg(ORG_A, ORG_B);

    stub.users.set("tok-a", {
      id: "user-a",
      email: "a@example.test",
      app_metadata: { org_id: ORG_A, role: "Member" },
      user_metadata: {},
    });
    await ensureInternalWireMember({ orgId: ORG_A, userId: "user-a", email: "a@example.test" });

    stub.users.set("tok-admin-a", {
      id: "user-admin-a",
      email: "admin@example.test",
      app_metadata: { org_id: ORG_A, role: "Org Admin" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG_A,
      userId: "user-admin-a",
      email: "admin@example.test",
      orgRole: "manager",
    });

    stub.users.set("tok-b", {
      id: "user-b",
      email: "b@example.test",
      app_metadata: { org_id: ORG_B, role: "Org Admin" },
      user_metadata: {},
    });
    await ensureInternalWireMember({ orgId: ORG_B, userId: "user-b", email: "b@example.test" });
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  function authedReq(token: string, path: string): Request {
    return new Request(`http://127.0.0.1:3040${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        host: "127.0.0.1:3040",
      },
    });
  }

  it("serves original PDF to owner with safe headers, returns 404 to org B and non-owner admin on private doc", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([400, 300]);
    page.drawText("Confidential contract body with over thirty-two readable characters.", {
      x: 20,
      y: 150,
      size: 12,
      font,
    });
    const pdfBytes = await doc.save();

    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: {
          mode: "mock",
          userId: "user-a",
          email: "a@example.test",
          displayName: "Alice",
          role: "Member",
          initials: "AL",
          orgId: ORG_A,
          orgName: ORG_A,
          planLabel: "Team plan",
        },
        filename: "private-contract.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        visibility: "private",
        env: process.env,
      })
    );

    const { GET } = await import("./route");
    const urlPath = `/api/managed/documents/original?notePath=${encodeURIComponent(uploaded.notePath)}`;

    // Org B gets 404.
    const orgBRes = await GET(authedReq("tok-b", urlPath));
    expect(orgBRes.status).toBe(404);

    // Non-owner admin in Org A gets 404 for private doc.
    const adminRes = await GET(authedReq("tok-admin-a", urlPath));
    expect(adminRes.status).toBe(404);

    // Owner gets 200 with X-Content-Type-Options: nosniff and Content-Disposition.
    const ownerRes = await GET(authedReq("tok-a", urlPath));
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ownerRes.headers.get("content-disposition")).toContain("private-contract.pdf");
    expect(ownerRes.headers.get("content-type")).toBe("application/pdf");
    const bodyBytes = new Uint8Array(await ownerRes.arrayBuffer());
    expect(bodyBytes.byteLength).toBe(pdfBytes.byteLength);
  });
});
