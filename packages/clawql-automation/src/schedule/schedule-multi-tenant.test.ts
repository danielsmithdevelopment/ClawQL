import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWithMcpRequestContext } from "clawql-core";

import {
  executeScheduleToolCore,
  getScheduleDatabasePath,
  resetScheduleSqlJsForTests,
  runScheduleWorkerTick,
  ScheduleOrgIsolationError,
} from "./schedule.js";
import { withFetchServer } from "./with-fetch-server.js";

function parseToolJson(out: {
  content: { type: string; text: string }[];
}): Record<string, unknown> {
  return JSON.parse(out.content[0]!.text) as Record<string, unknown>;
}

describe("schedule database org isolation", () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;

  beforeEach(async () => {
    for (const key of [
      "CLAWQL_MANAGED_MULTI_TENANT",
      "CLAWQL_HOME",
      "CLAWQL_SCHEDULE_DB_PATH",
    ] as const) {
      saved[key] = process.env[key];
    }
    dir = await mkdtemp(join(tmpdir(), "clawql-schedule-org-"));
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_HOME = dir;
    process.env.CLAWQL_SCHEDULE_DB_PATH = join(dir, "shared-schedule.db");
    resetScheduleSqlJsForTests();
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetScheduleSqlJsForTests();
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps org A jobs invisible to org B when CLAWQL_SCHEDULE_DB_PATH points at one file", async () => {
    const created = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-a" }, () =>
        executeScheduleToolCore({
          operation: "create",
          schedule: { frequency: { type: "interval", seconds: 300 } },
          action: {
            kind: "synthetic",
            synthetic_test: {
              name: "org-a-only",
              request: { method: "GET", url: "https://example.com/health" },
              assert: { status_in: [200] },
            },
          },
        })
      )
    ) as { job?: { id: string } };
    expect(created.job?.id).toBeTruthy();

    const listedB = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-b" }, () =>
        executeScheduleToolCore({ operation: "list" })
      )
    ) as { jobs?: { id: string }[] };
    expect(listedB.jobs ?? []).toHaveLength(0);

    const listedA = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-a" }, () =>
        executeScheduleToolCore({ operation: "list" })
      )
    ) as { jobs?: { id: string }[] };
    expect(listedA.jobs?.length).toBe(1);
    expect(listedA.jobs?.[0]?.id).toBe(created.job?.id);
  });

  it("still requires the calling org for request-path schedule reads", async () => {
    expect(() => getScheduleDatabasePath()).toThrow(ScheduleOrgIsolationError);
    await expect(executeScheduleToolCore({ operation: "list" })).rejects.toThrow(
      ScheduleOrgIsolationError
    );
  });

  it("runs both org schedule jobs without leaking rows across orgs", async () => {
    await withFetchServer(
      async () =>
        new Response("ok", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      async (origin) => {
        process.env.CLAWQL_SCHEDULE_URL_ALLOWLIST_PREFIXES = origin;

        const createJob = async (orgId: string, name: string) => {
          const created = parseToolJson(
            await runWithMcpRequestContext({ orgId }, () =>
              executeScheduleToolCore({
                operation: "create",
                schedule: { frequency: { type: "interval", seconds: 300 } },
                action: {
                  kind: "synthetic",
                  synthetic_test: {
                    name,
                    request: { method: "GET", url: `${origin}/${orgId}` },
                    assert: { status_in: [200], body_contains: "ok" },
                  },
                },
              })
            )
          ) as { job?: { id: string } };
          expect(created.job?.id).toBeTruthy();
          return created.job!.id;
        };

        const jobA = await createJob("org-a", "org-a-job");
        const jobB = await createJob("org-b", "org-b-job");

        const fired = await runScheduleWorkerTick(new Date("2026-04-24T12:00:00.000Z"));
        expect(fired).toBe(2);

        const listedA = parseToolJson(
          await runWithMcpRequestContext({ orgId: "org-a" }, () =>
            executeScheduleToolCore({ operation: "list", include_runs: true })
          )
        ) as { jobs?: Array<{ id: string; runs?: unknown[] }> };
        const listedB = parseToolJson(
          await runWithMcpRequestContext({ orgId: "org-b" }, () =>
            executeScheduleToolCore({ operation: "list", include_runs: true })
          )
        ) as { jobs?: Array<{ id: string; runs?: unknown[] }> };

        expect(listedA.jobs?.map((job) => job.id)).toEqual([jobA]);
        expect(listedB.jobs?.map((job) => job.id)).toEqual([jobB]);
        expect(listedA.jobs?.[0]?.runs).toHaveLength(1);
        expect(listedB.jobs?.[0]?.runs).toHaveLength(1);

        const crossA = parseToolJson(
          await runWithMcpRequestContext({ orgId: "org-a" }, () =>
            executeScheduleToolCore({ operation: "get", job_id: jobB })
          )
        ) as { ok?: boolean };
        const crossB = parseToolJson(
          await runWithMcpRequestContext({ orgId: "org-b" }, () =>
            executeScheduleToolCore({ operation: "get", job_id: jobA })
          )
        ) as { ok?: boolean };
        expect(crossA.ok).toBe(false);
        expect(crossB.ok).toBe(false);
      }
    );
  });

  it("continues other orgs when one org schedule tick fails", async () => {
    await withFetchServer(
      async () =>
        new Response("ok", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      async (origin) => {
        process.env.CLAWQL_SCHEDULE_URL_ALLOWLIST_PREFIXES = origin;

        const createJob = async (orgId: string) => {
          await runWithMcpRequestContext({ orgId }, () =>
            executeScheduleToolCore({
              operation: "create",
              schedule: { frequency: { type: "interval", seconds: 300 } },
              action: {
                kind: "synthetic",
                synthetic_test: {
                  name: `${orgId}-job`,
                  request: { method: "GET", url: `${origin}/${orgId}` },
                  assert: { status_in: [200], body_contains: "ok" },
                },
              },
            })
          );
        };

        await createJob("org-a");
        await createJob("org-b");

        const orgAHome = join(dir, "orgs", "org-a");
        await chmod(orgAHome, 0o555);
        try {
          const fired = await runScheduleWorkerTick(new Date("2026-04-24T12:00:00.000Z"));
          expect(fired).toBe(1);

          const listedB = parseToolJson(
            await runWithMcpRequestContext({ orgId: "org-b" }, () =>
              executeScheduleToolCore({ operation: "list", include_runs: true })
            )
          ) as { jobs?: Array<{ runs?: unknown[] }> };
          expect(listedB.jobs).toHaveLength(1);
          expect(listedB.jobs?.[0]?.runs).toHaveLength(1);
        } finally {
          await chmod(orgAHome, 0o755);
        }
      }
    );
  });
});
