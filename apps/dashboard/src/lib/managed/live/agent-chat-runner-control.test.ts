import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION } from "clawql-agents";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  CONTROL_WAIT_TIMEOUT_MS,
  RUNNER_CONTROL_POLL_SCHEDULE_MS,
  controlPollDelayMs,
} from "@/lib/managed/live/agent-chat-runner-control";
import {
  RUNNER_CONTROL_RESULT_TTL_MS,
  deleteExpiredControlResultsEffect,
  rememberRunnerControlResultEffect,
  takeRunnerControlResultEffect,
} from "@/lib/managed/live/agent-chat-runner-control-store";
import {
  RUNNER_POLL_INTERVAL_MS,
  RUNNER_TERMINAL_POLL_INTERVAL_MS,
  acknowledgeAndListRunnerCommandsEffect,
  bindAgentChatSessionToRunnerEffect,
  enqueueRunnerCommandEffect,
  parseRunnerCapabilities,
  runnerPollIntervalMs,
  sweepExpiredRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

describe("agent-chat runner control hardening (T42 review items)", () => {
  it("backs off control polling from 100ms to 500ms cap", () => {
    expect(CONTROL_WAIT_TIMEOUT_MS).toBe(90_000);
    expect(RUNNER_CONTROL_POLL_SCHEDULE_MS).toEqual([100, 150, 250, 350, 500]);
    expect(controlPollDelayMs(0)).toBe(100);
    expect(controlPollDelayMs(1)).toBe(150);
    expect(controlPollDelayMs(2)).toBe(250);
    expect(controlPollDelayMs(3)).toBe(350);
    expect(controlPollDelayMs(4)).toBe(500);
    expect(controlPollDelayMs(5)).toBe(500);
    expect(controlPollDelayMs(20)).toBe(500);
  });

  it("parses extensible runner capabilities (files, terminal, rewind, diffs, pullRequests) and rejects invalid types", () => {
    const base = {
      agents: [],
      projects: [],
      sandbox: "none",
      localModel: null,
      runnerVersion: "0.1.0",
      protocolVersion: 1,
    };
    expect(parseRunnerCapabilities({ ...base, files: true, terminal: true })).toMatchObject({
      files: true,
      terminal: true,
    });
    expect(
      parseRunnerCapabilities({
        ...base,
        files: true,
        terminal: false,
        preview: true,
        rewind: true,
        diffs: true,
        pullRequests: false,
      })
    ).toMatchObject({
      files: true,
      terminal: false,
      preview: true,
      rewind: true,
      diffs: true,
      pullRequests: false,
    });
    expect(parseRunnerCapabilities({ ...base, terminal: "yes" })).toBeNull();
    expect(parseRunnerCapabilities({ ...base, preview: "yes" })).toBeNull();
    expect(parseRunnerCapabilities({ ...base, rewind: "yes" })).toBeNull();
    expect(parseRunnerCapabilities({ ...base, diffs: 1 })).toBeNull();
    expect(parseRunnerCapabilities({ ...base, pullRequests: "true" })).toBeNull();
    expect(runnerPollIntervalMs(false)).toBe(RUNNER_POLL_INTERVAL_MS);
    expect(runnerPollIntervalMs(true)).toBe(RUNNER_TERMINAL_POLL_INTERVAL_MS);
    expect(RUNNER_POLL_INTERVAL_MS).toBe(300);
    expect(RUNNER_TERMINAL_POLL_INTERVAL_MS).toBe(50);
  });

  it("expires queued control commands at 90s so the channel refuses to deliver stale saves", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ctrl-ttl-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: "d".repeat(64),
    };
    const orgId = "org_ctrl_ttl";
    const runnerId = "rnr_0123456789abcdef";
    const session = createAgentChatSession({
      title: "TTL test",
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude Code",
      modelId: "Agent default",
      createdByUserId: "user_owner",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: session,
        }),
      })
    );
    await Effect.runPromise(
      bindAgentChatSessionToRunnerEffect({
        orgId,
        sessionId: session.id,
        runnerId,
        env,
      })
    );

    const t0 = new Date("2026-12-26T16:00:00.000Z");
    const queued = await Effect.runPromise(
      enqueueRunnerCommandEffect({
        orgId,
        runnerId,
        env,
        now: t0,
        ttlMs: CONTROL_WAIT_TIMEOUT_MS,
        envelope: {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: session.id,
          seq: 0,
          at: t0.toISOString(),
          event: {
            type: "control.invoke",
            requestId: "ctrl_0123456789abcdef",
            ownerUserId: "user_owner",
            expiresAt: new Date(t0.getTime() + CONTROL_WAIT_TIMEOUT_MS).toISOString(),
            command: {
              kind: "workspace.file.write",
              path: "README.md",
              content: "stale\n",
              ifMatchContentHash: "a".repeat(64),
            },
          },
        },
      })
    );
    expect(Date.parse(queued.expiresAt) - t0.getTime()).toBe(CONTROL_WAIT_TIMEOUT_MS);

    // At +12s the command is deliverable and carries exact server-computed ttlRemainingMs (78s).
    const at12s = await Effect.runPromise(
      acknowledgeAndListRunnerCommandsEffect({
        orgId,
        runnerId,
        ack: null,
        env,
        now: new Date(t0.getTime() + 12_000),
      })
    );
    expect(at12s).toHaveLength(1);
    const deliveredEvent = at12s[0]?.envelope.event;
    expect(deliveredEvent?.type).toBe("control.invoke");
    if (deliveredEvent?.type === "control.invoke") {
      expect(deliveredEvent.ttlRemainingMs).toBe(CONTROL_WAIT_TIMEOUT_MS - 12_000);
    }

    // At 89s the command is still deliverable with 1_000ms remaining.
    const beforeExpiry = await Effect.runPromise(
      acknowledgeAndListRunnerCommandsEffect({
        orgId,
        runnerId,
        ack: null,
        env,
        now: new Date(t0.getTime() + CONTROL_WAIT_TIMEOUT_MS - 1_000),
      })
    );
    expect(beforeExpiry).toHaveLength(1);
    if (beforeExpiry[0]?.envelope.event.type === "control.invoke") {
      expect(beforeExpiry[0].envelope.event.ttlRemainingMs).toBe(1_000);
    }

    // At 90s+1ms the command is expired and NOT delivered to the runner.
    const afterExpiry = await Effect.runPromise(
      acknowledgeAndListRunnerCommandsEffect({
        orgId,
        runnerId,
        ack: null,
        env,
        now: new Date(t0.getTime() + CONTROL_WAIT_TIMEOUT_MS + 1),
      })
    );
    expect(afterExpiry).toHaveLength(0);
  });

  it("deletes unread control results automatically after 5 minutes", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ctrl-sweep-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: "e".repeat(64),
    };
    const orgId = "org_ctrl_sweep";
    const runnerId = "rnr_0123456789abcdef";
    const t0 = new Date("2026-12-26T16:00:00.000Z");

    expect(RUNNER_CONTROL_RESULT_TTL_MS).toBe(5 * 60_000);

    await Effect.runPromise(
      rememberRunnerControlResultEffect({
        orgId,
        env,
        now: t0,
        row: {
          requestId: "ctrl_unread_old_0001",
          runnerId,
          sessionId: "acs_sweep",
          at: t0.toISOString(),
          ok: true,
          error: null,
          payloadJson: JSON.stringify({ paths: ["old.txt"] }),
        },
      })
    );

    // Before 5 minutes, sweep deletes 0 rows.
    const deletedEarly = await Effect.runPromise(
      deleteExpiredControlResultsEffect({
        orgId,
        env,
        now: new Date(t0.getTime() + RUNNER_CONTROL_RESULT_TTL_MS - 1_000),
      })
    );
    expect(deletedEarly).toBe(0);

    // Writing a new result after 5 minutes automatically sweeps the expired unread result.
    const tAfter = new Date(t0.getTime() + RUNNER_CONTROL_RESULT_TTL_MS + 1_000);
    await Effect.runPromise(
      rememberRunnerControlResultEffect({
        orgId,
        env,
        now: tAfter,
        row: {
          requestId: "ctrl_fresh_new_00002",
          runnerId,
          sessionId: "acs_sweep",
          at: tAfter.toISOString(),
          ok: true,
          error: null,
          payloadJson: JSON.stringify({ paths: ["fresh.txt"] }),
        },
      })
    );

    // Expired unread result is gone; fresh result is still readable.
    expect(
      await Effect.runPromise(
        takeRunnerControlResultEffect({
          orgId,
          runnerId,
          requestId: "ctrl_unread_old_0001",
          env,
          now: tAfter,
        })
      )
    ).toBeNull();
    const fresh = await Effect.runPromise(
      takeRunnerControlResultEffect({
        orgId,
        runnerId,
        requestId: "ctrl_fresh_new_00002",
        env,
        now: tAfter,
      })
    );
    expect(fresh?.ok).toBe(true);
    expect(fresh?.payloadJson).toBe(JSON.stringify({ paths: ["fresh.txt"] }));
  });

  it("regular background sweep deletes expired unread control results even when no new result arrives", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ctrl-bg-sweep-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: "f".repeat(64),
    };
    const orgId = "org_ctrl_bg_sweep";
    const runnerId = "rnr_0123456789abcdef";
    const t0 = new Date("2026-12-26T16:00:00.000Z");

    await Effect.runPromise(
      rememberRunnerControlResultEffect({
        orgId,
        env,
        now: t0,
        row: {
          requestId: "ctrl_bg_unread_00001",
          runnerId,
          sessionId: "acs_bg_sweep",
          at: t0.toISOString(),
          ok: true,
          error: null,
          payloadJson: JSON.stringify({ paths: ["stale.txt"] }),
        },
      })
    );

    // No new control result arrives — only the regular sweep runs after 5 minutes.
    const tAfter = new Date(t0.getTime() + RUNNER_CONTROL_RESULT_TTL_MS + 1_000);
    const swept = await Effect.runPromise(
      sweepExpiredRunnerCommandsEffect({
        env,
        now: tAfter,
      })
    );
    expect(swept.expiredControlResults).toBe(1);

    // Verify the unread row was deleted on disk.
    expect(
      await Effect.runPromise(
        takeRunnerControlResultEffect({
          orgId,
          runnerId,
          requestId: "ctrl_bg_unread_00001",
          env,
          now: t0,
        })
      )
    ).toBeNull();
  });
});
