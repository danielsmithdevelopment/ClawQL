import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pendingDatabaseUrl,
  resetPendingPostgresPoolForTests,
} from "./pending-execution-postgres.js";
import {
  decidePendingExecution,
  loadPendingExecution,
  parkMandateExecute,
  tryConsumeApprovedMandate,
} from "./pending-execution-service.js";
import { resetPendingSqliteCacheForTests } from "./pending-execution-store.js";

const databaseUrl = pendingDatabaseUrl();
const operator = (id: string) => ({ kind: "operator" as const, id });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let home: string;

const hold = () =>
  parkMandateExecute({
    operationId: "createItem",
    args: { name: "first" },
    risk: { level: "MEDIUM", policy: "mandate", source: "spec-default", reason: "HTTP POST" },
  });

const statusOf = async (id: string) => (await loadPendingExecution(id))?.status;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "decide-once-"));
  vi.stubEnv("CLAWQL_HOME", home);
  vi.stubEnv("CLAWQL_WORM_ENABLED", "0");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetPendingSqliteCacheForTests();
  await resetPendingPostgresPoolForTests();
  await rm(home, { recursive: true, force: true });
});

describe.each(["postgres", "sqlite", "file"])("deciding a held call in the %s store", (store) => {
  const test = it.skipIf(store === "postgres" && !databaseUrl);
  beforeEach(() => vi.stubEnv("CLAWQL_PENDING_STORE", store));

  test("lets one of two decisions at the same moment win, and records only that one", async () => {
    const { executionId } = await hold();
    const recorded: string[] = [];
    const decide = (decision: "approve" | "decline", by: string) =>
      decidePendingExecution(executionId, decision, {
        approvedBy: operator(by),
        record: async () => {
          await wait(50);
          recorded.push(`${decision} by ${by}`);
        },
      });

    const results = await Promise.allSettled([
      decide("approve", "ana"),
      decide("approve", "bo"),
      decide("decline", "max"),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(recorded).toHaveLength(1);
    const refused = results.filter((r) => r.status === "rejected");
    for (const { reason } of refused) expect(String(reason)).toMatch(/is not pending/);
    expect(recorded[0]).toMatch(
      (await statusOf(executionId)) === "approved" ? /^approve/ : /^decl/
    );
  });

  test("stays pending when the entry cannot be saved, and can be approved later", async () => {
    const { executionId, argsHash } = await hold();

    await expect(
      decidePendingExecution(executionId, "approve", {
        approvedBy: operator("ana"),
        record: () => Promise.reject(new Error("audit log is down")),
      })
    ).rejects.toThrow("audit log is down");
    expect(await statusOf(executionId)).toBe("pending");

    const approved = await decidePendingExecution(executionId, "approve", {
      approvedBy: operator("ana"),
    });
    expect(approved).toMatchObject({ status: "approved", args: { name: "first" } });
    expect(approved.approvedAt).toEqual(expect.any(String));
    expect(await loadPendingExecution(executionId)).toEqual(approved);
    expect(await tryConsumeApprovedMandate({ executionId, argsHash })).toMatchObject({
      status: "outcome_unknown",
    });
  });

  test("records nothing for a call that expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 30 * 24 * 3600_000 });
    const { executionId } = await hold();
    vi.useRealTimers();
    const record = vi.fn(async () => undefined);

    await expect(
      decidePendingExecution(executionId, "approve", { approvedBy: operator("ana"), record })
    ).rejects.toThrow(/expired/);

    expect(record).not.toHaveBeenCalled();
    expect(await statusOf(executionId)).toBe("expired");
  });
});
