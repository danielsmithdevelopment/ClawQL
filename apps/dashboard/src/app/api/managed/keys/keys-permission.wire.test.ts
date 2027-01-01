/** A refused key permission is named, and is not blamed on the server's settings. */
import { afterEach, beforeEach, expect, it } from "vitest";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  managedRequest,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_key_permission";
const savedEnv = { ...process.env };
let stub: SupabaseStub;

beforeEach(async () => {
  stub = await startSupabaseStub();
  const home = await makeClawqlHome("clawql-key-permission-wire-");
  applyManagedEnv({
    home,
    stub,
    extra: { CLAWQL_MANAGED_MULTI_TENANT: "1", CLAWQL_CONSOLE_ORIGIN: "http://localhost:3040" },
  });
  await provisionInternalWireOrg(ORG);
  stub.users.set(ORG, {
    id: "user-admin",
    email: "admin@key.test",
    app_metadata: { org_id: ORG, role: "org_admin" },
  });
  await ensureInternalWireMember({
    orgId: ORG,
    userId: "user-admin",
    email: "admin@key.test",
    orgRole: "billing_admin",
  });
});

afterEach(async () => {
  process.env = { ...savedEnv };
  await stub.close();
});

it("names the refused permission, and still makes a key with the default ones", async () => {
  const { POST } = await import("./route");
  const issue = async (scope?: string[]) => {
    const res = await POST(
      managedRequest(ORG, { method: "POST", body: JSON.stringify({ name: "k", scope }) })
    );
    return { status: res.status, body: (await res.json()) as { error?: string; secret?: string } };
  };

  const refused = await issue(["execute", "sources_propose", "clawql_settings_update"]);
  expect(refused.status).toBe(400);
  expect(refused.body.error).toBe(
    "The console cannot give a key this permission: sources_propose, clawql_settings_update. " +
      "Choose from execute, search, memory, inference, models, decision, events."
  );
  expect(refused.body.secret).toBeUndefined();

  for (const scope of [undefined, ["execute", "search", "memory"]]) {
    const made = await issue(scope);
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body.secret).toMatch(/^cqk_/);
  }
});
