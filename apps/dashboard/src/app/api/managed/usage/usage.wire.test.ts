/** Spend on Usage and Home belongs to the company that is looking at it. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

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

const savedEnv = { ...process.env };
let stub: SupabaseStub;

beforeEach(async () => {
  stub = await startSupabaseStub();
  const home = await makeClawqlHome("clawql-usage-wire-");
  applyManagedEnv({
    home,
    stub,
    extra: { CLAWQL_MANAGED_MULTI_TENANT: "1", CLAWQL_CONSOLE_ORIGIN: "http://localhost:3040" },
  });
  const timestamp = new Date().toISOString();
  const call = (orgId: string | undefined, outputTokens: number) =>
    JSON.stringify({
      orgId,
      timestamp,
      modelId: "gpt-4o",
      usage: { inputTokens: 0, outputTokens },
    });
  await mkdir(join(home, "Inference"), { recursive: true });
  await writeFile(
    join(home, "Inference", "calls.jsonl"),
    [
      call("org_usage_a", 1_000_000),
      call("org_usage_b", 7_000_000),
      call(undefined, 90_000_000),
    ].join("\n")
  );
  for (const org of ["org_usage_a", "org_usage_b", "org_usage_c"]) {
    await provisionInternalWireOrg(org);
    stub.users.set(org, {
      id: `user-${org}`,
      email: `x@${org}.test`,
      app_metadata: { org_id: org },
    });
    await ensureInternalWireMember({ orgId: org, userId: `user-${org}`, email: `x@${org}.test` });
  }
});

afterEach(async () => {
  process.env = { ...savedEnv };
  await stub.close();
});

it("counts only the company's own model calls", async () => {
  const { GET } = await import("./route");
  const spent = async (org: string) => {
    const res = await GET(managedRequest(org, { method: "GET" }));
    expect(res.status).toBe(200);
    return ((await res.json()) as { usage: { monthSpent: number } }).usage.monthSpent;
  };
  expect([
    await spent("org_usage_a"),
    await spent("org_usage_b"),
    await spent("org_usage_c"),
  ]).toEqual([10, 70, 0]);
});
