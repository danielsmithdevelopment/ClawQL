/**
 * T35 step 4 + Review Fix 2 — End-to-end connected-computer `org.purge_local`
 * wipe tests using the REAL `runCloudClient` (`clawql-agents`) wired directly
 * to the REAL Next.js runner routes (`/api/runner/v1/hello`,
 * `/api/runner/v1/events`, `/api/runner/v1/commands`).
 *
 * Covers ALL FOUR required scenarios:
 *   1. Online computer with `ack = 40` (already processed 40 commands)
 *   2. Computer asleep/disconnected during org deletion, reconnects later
 *   3. Computer started later with unsent events in `~/.ClawQL/runner/outbox` hitting `/events` first
 *   4. Computer crashes halfway through the wipe (before confirming `commandId`),
 *      restarts, receives `org.purge_local` again, completes wipe, confirms `commandId`,
 *      and THEN gets `401`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  RunnerDisconnectedError,
  ensureProjectWorktree,
  runCloudClient,
  writeRunnerCredentials,
} from "clawql-agents";
import { Effect } from "effect";
import {
  ProvisionOrgService,
  resetOrgCreditsForTests,
  resolveOrgComputerWipeStatusesEffect,
  scheduleAndRevokeOrgRunnersEffect,
} from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { afterEach, describe, expect, it } from "vitest";

import { GET as commandsRouteGet } from "@/app/api/runner/v1/commands/route";
import { POST as eventsRoutePost } from "@/app/api/runner/v1/events/route";
import { POST as helloRoutePost } from "@/app/api/runner/v1/hello/route";
import {
  consumePairingCodeEffect,
  issuePairingCodeEffect,
} from "@/lib/managed/live/runners";

const tempDirs: string[] = [];
const prevEnv: Record<string, string | undefined> = {};
const managedKeys = [
  "CLAWQL_HOME",
  "CLAWQL_CREDITS_ENABLED",
  "CLAWQL_MANAGED_MULTI_TENANT",
  "CLAWQL_CONSOLE_ORIGIN",
  "CLAWQL_CONSOLE_SURFACE",
  "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
  "CLAWQL_RUNNER_COMMAND_WAIT_MS",
] as const;

afterEach(async () => {
  resetOrgCreditsForTests();
  for (const k of managedKeys) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function setupServerAndRunner(input: {
  readonly orgId: string;
  readonly label: string;
  readonly seenAt: Date;
  readonly seedOutboxEvent?: boolean;
}) {
  for (const k of managedKeys) {
    if (!(k in prevEnv)) prevEnv[k] = process.env[k];
  }
  const serverHome = await mkdtemp(join(tmpdir(), "clawql-wipe-srv-"));
  const runnerRoot = await mkdtemp(join(tmpdir(), "clawql-wipe-rnr-"));
  tempDirs.push(serverHome, runnerRoot);
  const runnerHomeDir = join(runnerRoot, "runner-home");
  const projectRepo = join(runnerRoot, "customer-repo");
  mkdirSync(projectRepo, { recursive: true });
  execFileSync("git", ["init"], { cwd: projectRepo });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: projectRepo });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: projectRepo });
  writeFileSync(join(projectRepo, "keep.ts"), "export const keep = true;\n");
  execFileSync("git", ["add", "keep.ts"], { cwd: projectRepo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: projectRepo });

  process.env.CLAWQL_HOME = serverHome;
  process.env.CLAWQL_CREDITS_ENABLED = "1";
  process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
  process.env.CLAWQL_CONSOLE_ORIGIN = "https://console.ontologiql.example";
  process.env.CLAWQL_CONSOLE_SURFACE = "managed";
  process.env.NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE = "managed";
  process.env.CLAWQL_RUNNER_COMMAND_WAIT_MS = "50";

  await runPaymentsEffect(
    Effect.gen(function* () {
      const svc = yield* ProvisionOrgService;
      yield* svc.provisionOrg({
        orgName: `Org ${input.orgId}`,
        orgId: input.orgId,
        ownerEmail: "admin@wipe.example",
        planId: "internal",
        createdVia: "self_serve",
        billingMode: "credits_only",
        ownerMemberTenantId: "usr_admin",
        clawqlUserId: "usr_admin",
      });
    }),
    process.env
  );

  const pair = await Effect.runPromise(
    issuePairingCodeEffect({
      orgId: input.orgId,
      ownerUserId: "usr_admin",
      env: process.env,
      now: input.seenAt,
    })
  );
  const paired = await Effect.runPromise(
    consumePairingCodeEffect({
      code: pair.code,
      label: input.label,
      platform: "darwin",
      runnerVersion: "8.0.0",
      env: process.env,
      now: input.seenAt,
    })
  );

  const runnerEnv: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: runnerHomeDir };
  const worktree = ensureProjectWorktree({
    projectFolder: projectRepo,
    sessionId: "acs_wipe_1",
    orgId: input.orgId,
    ownerUserId: "usr_admin",
    env: runnerEnv,
  });
  mkdirSync(join(runnerHomeDir, "runner", "checkpoints"), { recursive: true });
  mkdirSync(join(runnerHomeDir, "runner", "outbox"), { recursive: true });
  mkdirSync(join(runnerHomeDir, "runner", "outbox-aside"), { recursive: true });
  writeFileSync(
    join(runnerHomeDir, "runner", "checkpoints", "acs_wipe_1.json"),
    JSON.stringify({ sessionId: "acs_wipe_1", checkpoints: { ckpt_1: { hash: "deadbeef" } } })
  );
  writeFileSync(
    join(runnerHomeDir, "runner", "outbox-aside", "000000000001.json"),
    JSON.stringify({ sessionId: "acs_wipe_1", seq: 1 })
  );
  if (input.seedOutboxEvent) {
    writeFileSync(
      join(runnerHomeDir, "runner", "outbox", "000000000002.json"),
      JSON.stringify({
        protocolVersion: 1,
        direction: "runner_to_console",
        sessionId: "acs_wipe_1",
        seq: 2,
        at: new Date().toISOString(),
        event: { type: "message.delta", id: "m2", textDelta: "UNSENT_OUTBOX_EVENT" },
      })
    );
  }
  writeRunnerCredentials(
    {
      runnerId: paired.runnerId,
      token: paired.token,
      url: "http://127.0.0.1:3040",
      label: input.label,
    },
    runnerEnv
  );

  // Route fetch directly into the real Next.js App Router route handlers!
  const seenRequests: Array<{ method: string; pathAndQuery: string; status: number }> = [];
  const routeFetch: typeof fetch = async (reqInput, init) => {
    const url = new URL(String(reqInput));
    const req = new Request(url.toString(), {
      method: init?.method ?? "GET",
      headers: init?.headers,
      body: init?.body,
    });
    let res: Response;
    if (url.pathname === "/api/runner/v1/hello") {
      res = await helloRoutePost(req);
    } else if (url.pathname === "/api/runner/v1/events") {
      res = await eventsRoutePost(req);
    } else if (url.pathname === "/api/runner/v1/commands") {
      res = await commandsRouteGet(req);
    } else {
      res = new Response("not found", { status: 404 });
    }
    seenRequests.push({
      method: init?.method ?? "GET",
      pathAndQuery: `${url.pathname}${url.search}`,
      status: res.status,
    });
    return res;
  };

  return {
    serverHome,
    runnerHomeDir,
    projectRepo,
    worktree,
    runnerEnv,
    paired,
    routeFetch,
    seenRequests,
  };
}

describe("Real client + server routes org.purge_local wipe scenarios (Review Fix 2)", () => {
  it("Scenario 1: online computer with ack=40 does NOT clear wipe on numeric ack, runs wipe, confirms exact commandId, then gets 401", async () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    const ctx = await setupServerAndRunner({
      orgId: "org_wipe_s1",
      label: "Online Mac Studio",
      seenAt: now,
    });

    const scheduled = await Effect.runPromise(
      scheduleAndRevokeOrgRunnersEffect({ orgId: "org_wipe_s1", env: process.env, now })
    );
    await rm(join(ctx.serverHome, "orgs", "org_wipe_s1"), { recursive: true, force: true });
    const commandId = scheduled.scheduledComputers[0]!.commandId;

    await expect(
      runCloudClient({
        credentials: {
          runnerId: ctx.paired.runnerId,
          token: ctx.paired.token,
          url: "http://127.0.0.1:3040",
          label: "Online Mac Studio",
        },
        env: ctx.runnerEnv,
        runnerVersion: "8.0.0",
        initialAck: 40,
        fetchImpl: ctx.routeFetch,
        log: () => undefined,
      })
    ).rejects.toBeInstanceOf(RunnerDisconnectedError);

    // Server saw ack=40, did NOT clear wipe, delivered org.purge_local, then cleared ONLY on wipedCommandId=<exact>.
    expect(
      ctx.seenRequests.some((r) => r.pathAndQuery === "/api/runner/v1/commands?ack=40" && r.status === 200)
    ).toBe(true);
    expect(
      ctx.seenRequests.some(
        (r) =>
          r.pathAndQuery === `/api/runner/v1/commands?wipedCommandId=${commandId}` && r.status === 401
      )
    ).toBe(true);

    expect(existsSync(ctx.worktree)).toBe(false);
    expect(existsSync(join(ctx.runnerHomeDir, "runner", "credentials.json"))).toBe(false);
    expect(existsSync(join(ctx.projectRepo, "keep.ts"))).toBe(true);

    const statuses = await Effect.runPromise(
      resolveOrgComputerWipeStatusesEffect({
        computers: scheduled.scheduledComputers,
        env: process.env,
      })
    );
    expect(statuses).toEqual([
      { runnerId: ctx.paired.runnerId, label: "Online Mac Studio", status: "wiped" },
    ]);
  }, 30_000);

  it("Scenario 2: computer asleep/disconnected during org deletion starts as 'waiting to connect', wipes on reconnect, and transitions to 'wiped'", async () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    const offlineAt = new Date(now.getTime() - 20 * 60_000);
    const ctx = await setupServerAndRunner({
      orgId: "org_wipe_s2",
      label: "Asleep Laptop",
      seenAt: offlineAt,
    });

    const scheduled = await Effect.runPromise(
      scheduleAndRevokeOrgRunnersEffect({ orgId: "org_wipe_s2", env: process.env, now })
    );
    await rm(join(ctx.serverHome, "orgs", "org_wipe_s2"), { recursive: true, force: true });

    // Before reconnect -> reported as "waiting to connect".
    const before = await Effect.runPromise(
      resolveOrgComputerWipeStatusesEffect({
        computers: scheduled.scheduledComputers,
        env: process.env,
      })
    );
    expect(before).toEqual([
      { runnerId: ctx.paired.runnerId, label: "Asleep Laptop", status: "waiting to connect" },
    ]);

    // Computer wakes up later and reconnects.
    await expect(
      runCloudClient({
        credentials: {
          runnerId: ctx.paired.runnerId,
          token: ctx.paired.token,
          url: "http://127.0.0.1:3040",
          label: "Asleep Laptop",
        },
        env: ctx.runnerEnv,
        runnerVersion: "8.0.0",
        fetchImpl: ctx.routeFetch,
        log: () => undefined,
      })
    ).rejects.toBeInstanceOf(RunnerDisconnectedError);

    expect(existsSync(ctx.worktree)).toBe(false);
    expect(existsSync(join(ctx.runnerHomeDir, "runner", "credentials.json"))).toBe(false);
    await expect(
      access(join(ctx.serverHome, "Dashboard", "runner-pending-org-wipe", `${ctx.paired.runnerId}.json`))
    ).rejects.toThrow();

    // After wipe confirmation -> reported as "wiped", and subsequent /hello gets 401!
    const after = await Effect.runPromise(
      resolveOrgComputerWipeStatusesEffect({
        computers: scheduled.scheduledComputers,
        env: process.env,
      })
    );
    expect(after).toEqual([
      { runnerId: ctx.paired.runnerId, label: "Asleep Laptop", status: "wiped" },
    ]);
    const followUp = await helloRoutePost(
      new Request("http://127.0.0.1:3040/api/runner/v1/hello", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ctx.paired.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ capabilities: {} }),
      })
    );
    expect(followUp.status).toBe(401);
  }, 30_000);

  it("Scenario 3: computer with unsent outbox events hits /api/runner/v1/events first (accepted & discarded 200 OK), then polls /commands and wipes", async () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    const ctx = await setupServerAndRunner({
      orgId: "org_wipe_s3",
      label: "Outbox MacBook",
      seenAt: new Date(now.getTime() - 10 * 60_000),
      seedOutboxEvent: true,
    });

    await Effect.runPromise(
      scheduleAndRevokeOrgRunnersEffect({ orgId: "org_wipe_s3", env: process.env, now })
    );
    await rm(join(ctx.serverHome, "orgs", "org_wipe_s3"), { recursive: true, force: true });

    await expect(
      runCloudClient({
        credentials: {
          runnerId: ctx.paired.runnerId,
          token: ctx.paired.token,
          url: "http://127.0.0.1:3040",
          label: "Outbox MacBook",
        },
        env: ctx.runnerEnv,
        runnerVersion: "8.0.0",
        fetchImpl: ctx.routeFetch,
        log: () => undefined,
      })
    ).rejects.toBeInstanceOf(RunnerDisconnectedError);

    // /api/runner/v1/events accepted & discarded with 200 OK (never 401 before /commands!).
    expect(
      ctx.seenRequests.some((r) => r.pathAndQuery === "/api/runner/v1/events" && r.status === 200)
    ).toBe(true);
    expect(existsSync(ctx.worktree)).toBe(false);
    expect(existsSync(join(ctx.runnerHomeDir, "runner", "outbox", "000000000002.json"))).toBe(false);
    expect(existsSync(join(ctx.runnerHomeDir, "runner", "outbox-aside", "000000000001.json"))).toBe(
      false
    );
    expect(existsSync(join(ctx.runnerHomeDir, "runner", "credentials.json"))).toBe(false);
  }, 30_000);

  it("Scenario 4: computer crashes mid-wipe before confirming commandId, restarts, receives org.purge_local again, finishes wipe, confirms commandId, then gets 401", async () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    const ctx = await setupServerAndRunner({
      orgId: "org_wipe_s4",
      label: "Crash-Recovery Box",
      seenAt: new Date(now.getTime() - 10 * 60_000),
    });

    const scheduled = await Effect.runPromise(
      scheduleAndRevokeOrgRunnersEffect({ orgId: "org_wipe_s4", env: process.env, now })
    );
    await rm(join(ctx.serverHome, "orgs", "org_wipe_s4"), { recursive: true, force: true });

    // Run 1: crash right before sending `wipedCommandId` confirmation!
    const crashAbort = new AbortController();
    await runCloudClient({
      credentials: {
        runnerId: ctx.paired.runnerId,
        token: ctx.paired.token,
        url: "http://127.0.0.1:3040",
        label: "Crash-Recovery Box",
      },
      env: ctx.runnerEnv,
      runnerVersion: "8.0.0",
      signal: crashAbort.signal,
      fetchImpl: ctx.routeFetch,
      log: () => undefined,
      onBeforeWipeConfirm: () => {
        // Simulate process crash before confirming `commandId` to the server.
        crashAbort.abort();
        throw new Error("simulated crash before wipe confirmation");
      },
    });

    // After crash: credentials.json is STILL present and server STILL holds the pending wipe record!
    expect(existsSync(join(ctx.runnerHomeDir, "runner", "credentials.json"))).toBe(true);
    const stillPending = await Effect.runPromise(
      resolveOrgComputerWipeStatusesEffect({
        computers: scheduled.scheduledComputers,
        env: process.env,
      })
    );
    expect(stillPending[0]?.status).toBe("waiting to connect");

    // Plant a leftover artifact as if the crash happened halfway through deleting local files.
    mkdirSync(join(ctx.runnerHomeDir, "runner", "checkpoints"), { recursive: true });
    writeFileSync(join(ctx.runnerHomeDir, "runner", "checkpoints", "leftover.json"), "{}");

    // Run 2: computer restarts -> receives `org.purge_local` AGAIN, finishes wiping leftover, confirms `commandId`, deletes credentials, and server returns 401!
    await expect(
      runCloudClient({
        credentials: {
          runnerId: ctx.paired.runnerId,
          token: ctx.paired.token,
          url: "http://127.0.0.1:3040",
          label: "Crash-Recovery Box",
        },
        env: ctx.runnerEnv,
        runnerVersion: "8.0.0",
        fetchImpl: ctx.routeFetch,
        log: () => undefined,
      })
    ).rejects.toBeInstanceOf(RunnerDisconnectedError);

    expect(existsSync(join(ctx.runnerHomeDir, "runner", "checkpoints", "leftover.json"))).toBe(
      false
    );
    expect(existsSync(join(ctx.runnerHomeDir, "runner", "credentials.json"))).toBe(false);

    const finalStatuses = await Effect.runPromise(
      resolveOrgComputerWipeStatusesEffect({
        computers: scheduled.scheduledComputers,
        env: process.env,
      })
    );
    expect(finalStatuses).toEqual([
      { runnerId: ctx.paired.runnerId, label: "Crash-Recovery Box", status: "wiped" },
    ]);

    // Subsequent poll gets 401 (permanently revoked).
    const postWipePoll = await commandsRouteGet(
      new Request("http://127.0.0.1:3040/api/runner/v1/commands?ack=0", {
        method: "GET",
        headers: { authorization: `Bearer ${ctx.paired.token}` },
      })
    );
    expect(postWipePoll.status).toBe(401);
  }, 30_000);
});
