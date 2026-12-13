import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import { E2eHarnessLive } from "@/lib/managed/e2e/service";
import { getWorld, resetWorld } from "@/lib/managed/e2e/world";

import { postOrgDelete } from "@/lib/managed/e2e/handlers/org";

describe("e2e postOrgDelete", () => {
  const prev = process.env.CLAWQL_E2E_HARNESS;

  beforeEach(() => {
    process.env.CLAWQL_E2E_HARNESS = "1";
    resetWorld();
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.CLAWQL_E2E_HARNESS;
    else process.env.CLAWQL_E2E_HARNESS = prev;
  });

  async function run(body: unknown) {
    const req = new Request("http://localhost/org/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return Effect.runPromise(postOrgDelete(req).pipe(Effect.provide(E2eHarnessLive)));
  }

  it("ignores pinVerified=true without a passkey proof", async () => {
    const res = await run({ person: "Dana Reyes", pinVerified: true });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error?: string };
    expect(json.error).toMatch(/security key required/i);
  });

  it("records Deletion requested then complete with e2e_passkey", async () => {
    const res = await run({
      person: "Dana Reyes",
      pinVerified: false,
      approvalProof: { method: "e2e_passkey" },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { deletionCertificate?: string };
    expect(json.deletionCertificate).toBeTruthy();

    const outcomes = getWorld().audit.map((e) => e.outcome);
    expect(outcomes).toContain("Deletion requested");
    expect(outcomes.some((o) => /Deletion complete/i.test(o))).toBe(true);
  });
});
