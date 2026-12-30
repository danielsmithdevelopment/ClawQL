/**
 * The company audit file with the console and the gateway writing to it from
 * several real processes, with processes killed at random moments, and with a
 * half-written last line. Postgres mode does not use this file.
 */
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
  appendFromManyProcesses,
  appendWithRandomKills,
} from "../../../../../../scripts/testing/audit-append/run.mjs";
import {
  appendManagedAuditChainEntryEffect,
  loadManagedAuditChainRecordsEffect,
  verifyManagedAuditChainEffect,
} from "./audit-chain";

const script = fileURLToPath(
  new URL("../../../../test-utils/audit-chain-append-worker-boot.mjs", import.meta.url)
);
const orgId = "org_shared";

function newLog() {
  const env = {
    CLAWQL_HOME: mkdtempSync(join(tmpdir(), "clawql-audit-chain-mp-")),
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_STATE_DATABASE_URL: "",
    CLAWQL_DEV_AUDIT_KEY: "11".repeat(32),
    AUDIT_TEST_ORG: orgId,
  };
  const load = () => Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
  return {
    env,
    path: join(env.CLAWQL_HOME, "orgs", orgId, "Dashboard", "audit-chain.jsonl"),
    outcomes: async () => (await load()).map((record) => record.outcome),
    verify: () => Effect.runPromise(verifyManagedAuditChainEffect({ orgId, env })),
    append: (id: string, retry = false) =>
      Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          retry,
          entry: {
            id,
            orgId,
            time: "12:00:00",
            actor: "dana@example.com",
            action: "audit.append",
            outcome: id,
            tone: "ok",
          },
        })
      ),
  };
}

describe("company audit file shared by the console and the gateway", () => {
  it("saves every entry when consoles and gateways start together on an empty log", async () => {
    const { env, outcomes, verify } = newLog();
    const { saved, failed } = await appendFromManyProcesses({
      script,
      env,
      workers: 6,
      perWorker: 40,
    });
    expect(failed).toEqual([]);
    expect(saved).toHaveLength(240);
    expect((await outcomes()).sort()).toEqual([...saved].sort());
    expect(await verify()).toMatchObject({ status: "verified", entries: 240 });
  }, 120_000);

  it("keeps every reported entry, and keeps accepting new ones, when processes are killed", async () => {
    const { env, outcomes, verify, append } = newLog();
    const { saved, failed } = await appendWithRandomKills({ script, env, workers: 4, kills: 12 });
    expect(failed).toEqual([]);
    const stored = await outcomes();
    expect(new Set(stored).size).toBe(stored.length);
    expect(saved.filter((id) => !stored.includes(id))).toEqual([]);
    await append("after-kills");
    expect(await verify()).toMatchObject({ status: "verified", entries: stored.length + 1 });
  }, 180_000);

  it("keeps accepting entries after a half-written line, and reports that line", async () => {
    const { path, outcomes, verify, append } = newLog();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await append("one");
      appendFileSync(path, '{"id":"half","seq":2');
      const before = readFileSync(path, "utf8");
      await append("two", true);
      expect(readFileSync(path, "utf8").startsWith(before)).toBe(true);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("cannot be read"));
      await append("two", true);
    } finally {
      errors.mockRestore();
    }
    expect(await outcomes()).toEqual(["one", "two"]);
    const chain = await verify();
    expect(chain).toMatchObject({ status: "failed", failedAtSeq: 2 });
    expect(chain.detail).toContain("Entry number 2");
  });
});
