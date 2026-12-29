/** T36 attack on the document limit: uploads sent together, each trying to be the last one allowed. */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOrg, createUsageStore, getOrg } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  readManagedMemoryUploadRecordsEffect,
  uploadManagedMemoryFileEffect,
} from "./memory-upload";

const orgId = "org_limits";
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t36-uploads-"));
  env = {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_HOSTED_MODE: "1",
    CLAWQL_PRICE_FILE: fileURLToPath(
      new URL(
        "../../../../../../packages/clawql-payments/src/plans/stripe-prices.test.json",
        import.meta.url
      )
    ),
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  await createOrg({ orgId, billingAdminTenantId: "user_1", planId: "clock-small" }, env);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const session = {
  mode: "mock" as const,
  userId: "user_1",
  email: "ops@example.com",
  displayName: "Ops User",
  role: "Member",
  initials: "OU",
  orgId,
  orgName: "Limits",
  planLabel: "Team plan",
};
const upload = (i: number, ingestImpl?: () => Promise<never>) =>
  Effect.runPromise(
    uploadManagedMemoryFileEffect({
      session,
      filename: `note-${i}.txt`,
      contentType: "text/plain",
      bytes: new TextEncoder().encode(`Document number ${i}`),
      env,
      ...(ingestImpl ? { ingestImpl } : {}),
    })
  );
const usage = async () => createUsageStore(env).getUsage((await getOrg(orgId, env))!.poolTenantId);
async function originals(): Promise<string[]> {
  const files = await readdir(home, { recursive: true });
  return files.filter((f) => /Documents\/[a-f0-9]{64}\.txt$/.test(f));
}

it("8 uploads at once save 3 documents on a 3 document plan, and keep no refused file", async () => {
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => upload(i)));
  const refused = results.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
  expect(refused).toHaveLength(5);
  for (const reason of refused) expect(reason).toContain("documents limit reached");
  const listed = await Effect.runPromise(readManagedMemoryUploadRecordsEffect({ orgId, env }));
  expect(listed).toHaveLength(3);
  expect(await usage()).toMatchObject({ documents: 3, memoryMbStored: 3 });
  expect(await originals()).toHaveLength(3);
}, 60_000);

it("an upload that fails while saving gives its document back", async () => {
  await expect(upload(1, () => Promise.reject(new Error("disk full")))).rejects.toThrow(
    "disk full"
  );
  expect(await usage()).toMatchObject({ documents: 0, memoryMbStored: 0 });
  await upload(2);
  expect(await usage()).toMatchObject({ documents: 1, memoryMbStored: 1 });
}, 60_000);
