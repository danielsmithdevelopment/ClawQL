import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_TERMINAL_INPUT_MAX_BYTES,
  RUNNER_TERMINAL_OUTPUT_MAX_BYTES,
  type RunnerToConsoleEvent,
  type SessionEnvelope,
} from "./session-protocol.js";
import { createConsoleRunnerCore } from "./session-core.js";
import {
  RUNNER_TERMINAL_IDLE_CLOSED_REASON,
  createRunnerTerminalManager,
  sanitizeTerminalScrollback,
  takeUtf8BytePrefix,
} from "./runner-terminal.js";

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for runner terminal condition");
}

function controlEnvelope(
  sessionId: string,
  seq: number,
  ownerUserId: string,
  command: Extract<SessionEnvelope["event"], { type: "control.invoke" }>["command"],
  requestId = `ctrl_term_${seq}`
): SessionEnvelope {
  return {
    protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
    direction: "console_to_runner",
    sessionId,
    seq,
    at: new Date().toISOString(),
    event: {
      type: "control.invoke",
      requestId,
      ownerUserId,
      command,
    },
  };
}

describe("T42 runner terminal manager and session-core integration", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    for (const dir of cleanupDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("opens a PTY in the worktree, enforces owner-only checks, handles input/output/resize/close", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-runner-term-"));
    cleanupDirs.push(home);
    const emitted: SessionEnvelope[] = [];
    const core = createConsoleRunnerCore({
      env: { ...process.env, CLAWQL_HOME: home },
      workspaceMode: "customer",
      terminalFlushMs: 50,
      resolveLaunch: () => null,
      emit: (env) => emitted.push(env),
    });

    try {
      await core.handle(
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: "sess_term_1",
          seq: 1,
          at: new Date().toISOString(),
          event: {
            type: "session.start",
            orgId: "org_term",
            workspaceRoot: "",
            codingAgent: null,
            modelId: null,
            ownerUserId: "user_owner",
          },
        },
        "org_term"
      );

      // Non-owner (even pretending to be admin) is strictly refused on the runner.
      await core.handle(
        controlEnvelope("sess_term_1", 2, "user_other", {
          kind: "terminal.open",
          cols: 80,
          rows: 24,
        }),
        "org_term"
      );
      const denied = emitted.find(
        (row) => row.event.type === "control.result" && row.event.requestId === "ctrl_term_2"
      );
      expect(denied?.event.type === "control.result" && denied.event.ok).toBe(false);
      expect(denied?.event.type === "control.result" && denied.event.error).toMatch(
        /Only the thread owner/i
      );
      expect(core.hasActiveTerminal("sess_term_1")).toBe(false);

      // Owner opens terminal.
      await core.handle(
        controlEnvelope("sess_term_1", 3, "user_owner", {
          kind: "terminal.open",
          cols: 90,
          rows: 28,
        }),
        "org_term"
      );
      const openedEnv = emitted.find(
        (row) => row.event.type === "control.result" && row.event.requestId === "ctrl_term_3"
      );
      expect(openedEnv?.event.type === "control.result" && openedEnv.event.ok).toBe(true);
      const opened = JSON.parse(
        openedEnv?.event.type === "control.result" ? (openedEnv.event.payloadJson ?? "{}") : "{}"
      ) as { ptyId: string; cwd: string; cols: number; rows: number; alive: boolean };
      expect(opened.alive).toBe(true);
      expect(opened.cols).toBe(90);
      expect(opened.rows).toBe(28);
      expect(opened.cwd).toContain("sess_term_1");
      expect(core.hasActiveTerminal("sess_term_1")).toBe(true);

      // Non-owner input is refused even while PTY is open.
      await core.handle(
        controlEnvelope("sess_term_1", 4, "user_admin_not_owner", {
          kind: "terminal.input",
          data: "echo nope\n",
        }),
        "org_term"
      );
      const deniedInput = emitted.find(
        (row) => row.event.type === "control.result" && row.event.requestId === "ctrl_term_4"
      );
      expect(deniedInput?.event.type === "control.result" && deniedInput.event.ok).toBe(false);

      // Owner sends input -> receives coalesced terminal.output.
      await core.handle(
        controlEnvelope("sess_term_1", 5, "user_owner", {
          kind: "terminal.input",
          data: "printf 'runner-term-ok\\n'\n",
        }),
        "org_term"
      );
      await waitFor(() =>
        emitted.some(
          (row) => row.event.type === "terminal.output" && row.event.data.includes("runner-term-ok")
        )
      );

      // Owner resizes terminal.
      await core.handle(
        controlEnvelope("sess_term_1", 6, "user_owner", {
          kind: "terminal.resize",
          cols: 120,
          rows: 36,
        }),
        "org_term"
      );
      const resizedEnv = emitted.find(
        (row) => row.event.type === "control.result" && row.event.requestId === "ctrl_term_6"
      );
      const resized = JSON.parse(
        resizedEnv?.event.type === "control.result" ? (resizedEnv.event.payloadJson ?? "{}") : "{}"
      ) as { cols: number; rows: number };
      expect(resized.cols).toBe(120);
      expect(resized.rows).toBe(36);

      // Owner closes terminal.
      await core.handle(
        controlEnvelope("sess_term_1", 7, "user_owner", {
          kind: "terminal.close",
          reason: "Done testing",
        }),
        "org_term"
      );
      expect(core.hasActiveTerminal("sess_term_1")).toBe(false);
      expect(
        emitted.some(
          (row) =>
            row.event.type === "terminal.closed" &&
            row.event.ptyId === opened.ptyId &&
            row.event.reason === "Done testing"
        )
      ).toBe(true);
    } finally {
      core.closeAllTerminals("test cleanup");
    }
  });

  it("scrubs secrets from terminal output, caps oversized output, and batches rapid bursts at 50 ms", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "clawql-runner-term-scrub-"));
    cleanupDirs.push(cwd);
    const events: RunnerToConsoleEvent[] = [];
    const manager = createRunnerTerminalManager({
      flushMs: 50,
      emitEvent: (_sessionId, event) => events.push(event),
    });

    try {
      manager.open({ sessionId: "sess_scrub", workspaceRoot: cwd, cols: 80, rows: 24 });
      const fakeSecret = "sk-live-secret-token-1234567890abcdef";
      const fakeGh = "ghp_1234567890abcdefghij1234567890";
      manager.input({
        sessionId: "sess_scrub",
        data: `printf 'secret=${fakeSecret} gh=${fakeGh}\\n'\n`,
      });
      await waitFor(() =>
        events.some((ev) => ev.type === "terminal.output" && ev.data.includes("[API key omitted]"))
      );
      const joined = events
        .filter(
          (ev): ev is Extract<RunnerToConsoleEvent, { type: "terminal.output" }> =>
            ev.type === "terminal.output"
        )
        .map((ev) => ev.data)
        .join("");
      expect(joined).not.toContain(fakeSecret);
      expect(joined).not.toContain(fakeGh);
      expect(joined).toContain("[API key omitted]");

      // Oversized input is rejected cleanly.
      expect(() =>
        manager.input({
          sessionId: "sess_scrub",
          data: "x".repeat(RUNNER_TERMINAL_INPUT_MAX_BYTES + 10),
        })
      ).toThrow(/too large/i);

      // Rapid burst of 40 lines is coalesced into far fewer messages than lines and respects 64 KiB cap.
      const beforeCount = events.filter((ev) => ev.type === "terminal.output").length;
      manager.input({
        sessionId: "sess_scrub",
        data: "for i in $(seq 1 40); do printf 'burst-line-%02d\\n' $i; done\n",
      });
      await waitFor(() =>
        events
          .filter(
            (ev): ev is Extract<RunnerToConsoleEvent, { type: "terminal.output" }> =>
              ev.type === "terminal.output"
          )
          .map((ev) => ev.data)
          .join("")
          .includes("burst-line-40")
      );
      const afterOutputs = events
        .filter(
          (ev): ev is Extract<RunnerToConsoleEvent, { type: "terminal.output" }> =>
            ev.type === "terminal.output"
        )
        .slice(beforeCount);
      expect(afterOutputs.length).toBeLessThan(15);
      for (const out of afterOutputs) {
        expect(Buffer.byteLength(out.data, "utf8")).toBeLessThanOrEqual(
          RUNNER_TERMINAL_OUTPUT_MAX_BYTES
        );
      }

      // Utility checks for byte-prefix splitting & scrollback scrubbing.
      const huge = "A".repeat(RUNNER_TERMINAL_OUTPUT_MAX_BYTES + 500);
      const split = takeUtf8BytePrefix(huge, RUNNER_TERMINAL_OUTPUT_MAX_BYTES);
      expect(Buffer.byteLength(split.head, "utf8")).toBeLessThanOrEqual(
        RUNNER_TERMINAL_OUTPUT_MAX_BYTES
      );
      expect(split.tail.length).toBe(500);
      expect(sanitizeTerminalScrollback(`token=${fakeSecret}`)).not.toContain(fakeSecret);
    } finally {
      manager.closeAll("test cleanup");
    }
  });

  it("auto-closes on idle timeout and on session.close / disconnect", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "clawql-runner-term-idle-"));
    cleanupDirs.push(cwd);
    const events: RunnerToConsoleEvent[] = [];
    const manager = createRunnerTerminalManager({
      flushMs: 50,
      idleTimeoutMs: 120,
      emitEvent: (_sessionId, event) => events.push(event),
    });

    try {
      const snap = manager.open({ sessionId: "sess_idle", workspaceRoot: cwd });
      expect(manager.hasActive("sess_idle")).toBe(true);
      await waitFor(() =>
        events.some(
          (ev) =>
            ev.type === "terminal.closed" &&
            ev.ptyId === snap.ptyId &&
            ev.reason === RUNNER_TERMINAL_IDLE_CLOSED_REASON
        )
      );
      expect(manager.hasActive("sess_idle")).toBe(false);
    } finally {
      manager.closeAll("test cleanup");
    }

    // Also verify session.close closes active terminal on core.
    const home = await mkdtemp(join(tmpdir(), "clawql-runner-term-close-"));
    cleanupDirs.push(home);
    const emitted: SessionEnvelope[] = [];
    const core = createConsoleRunnerCore({
      env: { ...process.env, CLAWQL_HOME: home },
      workspaceMode: "customer",
      resolveLaunch: () => null,
      emit: (env) => emitted.push(env),
    });
    try {
      await core.handle(
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: "sess_close_1",
          seq: 1,
          at: new Date().toISOString(),
          event: {
            type: "session.start",
            orgId: "org_term",
            workspaceRoot: "",
            codingAgent: null,
            modelId: null,
            ownerUserId: "user_owner",
          },
        },
        "org_term"
      );
      await core.handle(
        controlEnvelope("sess_close_1", 2, "user_owner", { kind: "terminal.open" }),
        "org_term"
      );
      expect(core.hasActiveTerminal("sess_close_1")).toBe(true);
      await core.handle(
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: "sess_close_1",
          seq: 3,
          at: new Date().toISOString(),
          event: { type: "session.close" },
        },
        "org_term"
      );
      expect(core.hasActiveTerminal("sess_close_1")).toBe(false);
      expect(emitted.some((row) => row.event.type === "terminal.closed")).toBe(true);
    } finally {
      core.closeAllTerminals("test cleanup");
    }
  });
});
