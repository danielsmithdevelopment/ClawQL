/**
 * T35 step 4 — connected-computer local-copy wipe (`org.purge_local`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { RunnerDisconnectedError, runCloudClient } from "./cloud-client.js";
import { ensureProjectWorktree } from "./customer-workspace.js";
import {
  appendThreadTranscript,
  enqueueOutbox,
  quarantineOutboxSession,
  writeRunnerCredentials,
} from "./runner-files.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  decodeSessionEnvelopeSync,
  type ConsoleToRunnerEnvelope,
} from "./session-protocol.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("org.purge_local runner local-copy wipe (T35 step 4)", () => {
  it("decodes org.purge_local envelope, wipes worktrees, journals, outbox, outbox-aside, checkpoints, and credentials, preserves customer repo, and disconnects cleanly", async () => {
    const root = makeTempDir("clawql-purge-local-");
    const home = join(root, "runner-home");
    const projectRepo = join(root, "customer-repo");
    mkdirSync(projectRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: projectRepo });
    execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: projectRepo });
    execFileSync("git", ["config", "user.name", "Dev"], { cwd: projectRepo });
    writeFileSync(join(projectRepo, "app.ts"), "export const keep = true;\n");
    execFileSync("git", ["add", "app.ts"], { cwd: projectRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: projectRepo });

    const env: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: home };
    const orgId = "org_purge_demo";
    const orgB64 = Buffer.from(orgId, "utf8").toString("base64url");
    const token = `clrnr_${orgB64}.rnr_1111111111111111.secret_token_value`;

    const worktree = ensureProjectWorktree({
      projectFolder: projectRepo,
      sessionId: "acs_purge_1",
      orgId,
      ownerUserId: "usr_1",
      env,
    });
    expect(existsSync(worktree)).toBe(true);

    appendThreadTranscript("acs_purge_1", "user", "SENSITIVE_LOCAL_COPY", env);
    enqueueOutbox(
      {
        protocolVersion: 1,
        direction: "runner_to_console",
        sessionId: "acs_purge_1",
        seq: 1,
        at: new Date().toISOString(),
        event: { type: "message.delta", id: "m1", textDelta: "OUTBOX_SECRET" },
      },
      env
    );
    quarantineOutboxSession("acs_purge_1", env);
    enqueueOutbox(
      {
        protocolVersion: 1,
        direction: "runner_to_console",
        sessionId: "acs_purge_1",
        seq: 2,
        at: new Date().toISOString(),
        event: { type: "message.delta", id: "m2", textDelta: "OUTBOX_LIVE_SECRET" },
      },
      env
    );
    mkdirSync(join(home, "runner", "checkpoints"), { recursive: true });
    writeFileSync(
      join(home, "runner", "checkpoints", "acs_purge_1.json"),
      JSON.stringify({ sessionId: "acs_purge_1", checkpoints: { ckpt_1: { hash: "abc" } } })
    );
    writeRunnerCredentials(
      {
        runnerId: "rnr_1111111111111111",
        token,
        url: "http://127.0.0.1:3040",
        label: "Work MacBook",
      },
      env
    );

    const purgeEnvelope: ConsoleToRunnerEnvelope = {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "__org_purge__",
      seq: 1,
      at: new Date().toISOString(),
      event: {
        type: "org.purge_local",
        orgId,
        reason: "Organization deleted.",
      },
    };
    // Verify protocol schema decodes org.purge_local cleanly.
    expect(decodeSessionEnvelopeSync(purgeEnvelope).event.type).toBe("org.purge_local");

    const seenUrls: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = new URL(String(input));
      seenUrls.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/api/runner/v1/hello") {
        return new Response(JSON.stringify({ ok: true, pendingWipe: true }), { status: 200 });
      }
      if (url.pathname === "/api/runner/v1/events") {
        return new Response(JSON.stringify({ applied: 1 }), { status: 200 });
      }
      if (url.pathname === "/api/runner/v1/commands") {
        const wipedCommandId = url.searchParams.get("wipedCommandId");
        if (wipedCommandId === "cmd_wipe_1") {
          return new Response(JSON.stringify({ error: "Pairing failed" }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            commands: [{ seq: 1, commandId: "cmd_wipe_1", envelope: purgeEnvelope }],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    };

    await expect(
      runCloudClient({
        credentials: {
          runnerId: "rnr_1111111111111111",
          token,
          url: "http://127.0.0.1:3040",
          label: "Work MacBook",
        },
        env,
        runnerVersion: "8.0.0",
        fetchImpl: fetchStub,
        log: () => undefined,
      })
    ).rejects.toBeInstanceOf(RunnerDisconnectedError);

    // Exact commandId confirmation was sent back to cloud so server clears the pending wipe record.
    expect(seenUrls).toContain("/api/runner/v1/commands?wipedCommandId=cmd_wipe_1");

    // All local copies for the org were wiped.
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(join(home, "runner", "thread-memory.json"))).toBe(false);
    expect(existsSync(join(home, "runner", "credentials.json"))).toBe(false);
    expect(existsSync(join(home, "runner", "checkpoints", "acs_purge_1.json"))).toBe(false);
    expect(existsSync(join(home, "runner", "outbox-aside", "000000000001.json"))).toBe(false);
    expect(existsSync(join(home, "runner", "outbox", "000000000002.json"))).toBe(false);

    // Customer's own checkout is NEVER touched.
    expect(existsSync(join(projectRepo, "app.ts"))).toBe(true);
  }, 30_000);
});
