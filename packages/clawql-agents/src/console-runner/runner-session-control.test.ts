import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runCloudClient } from "./cloud-client.js";
import {
  handleRunnerControlInvoke,
  newControlRequestId,
  redactRunnerControlSecrets,
} from "./runner-session-control.js";
import { createConsoleRunnerCore } from "./session-core.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_CONTROL_FILE_MAX_BYTES,
  type ControlResultRunnerEvent,
  type SessionEnvelope,
} from "./session-protocol.js";

async function setupGitProject(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "clawql-ctrl-project-"));
  execFileSync("git", ["init"], { cwd: project });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: project });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: project });
  await writeFile(join(project, "README.md"), "hello world\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: project });
  execFileSync("git", ["commit", "-m", "init"], { cwd: project });
  return project;
}

function controlEnvelope(input: {
  readonly sessionId: string;
  readonly seq: number;
  readonly requestId: string;
  readonly ownerUserId: string;
  readonly command:
    | { readonly kind: "workspace.files.list" }
    | { readonly kind: "workspace.file.read"; readonly path: string }
    | {
        readonly kind: "workspace.file.write";
        readonly path: string;
        readonly content: string;
        readonly ifMatchContentHash: string;
      };
}): SessionEnvelope {
  return {
    protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
    direction: "console_to_runner",
    sessionId: input.sessionId,
    seq: input.seq,
    at: new Date().toISOString(),
    event: {
      type: "control.invoke",
      requestId: input.requestId,
      ownerUserId: input.ownerUserId,
      command: input.command,
    },
  };
}

function findControlResult(
  envelopes: readonly SessionEnvelope[],
  requestId: string
): ControlResultRunnerEvent | null {
  for (const envelope of envelopes) {
    if (
      envelope.direction === "runner_to_console" &&
      envelope.event.type === "control.result" &&
      envelope.event.requestId === requestId
    ) {
      return envelope.event;
    }
  }
  return null;
}

describe("runner session control (T42 PR 1: Files & restart handling)", () => {
  it("lists, reads, and writes files for the owner and enforces strict hash checks", async () => {
    const worktree = await mkdtemp(join(tmpdir(), "clawql-ctrl-ws-"));
    await writeFile(join(worktree, "notes.txt"), "initial\n", "utf8");
    const session = {
      sessionId: "acs_files_1",
      workspaceRoot: worktree,
      ownerUserId: "user_owner",
      turnWorking: false,
    };

    const listed = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.files.list" },
    });
    expect(listed.ok).toBe(true);
    expect(JSON.parse(listed.payloadJson!)).toEqual({
      dir: "",
      query: "",
      directories: [],
      paths: ["notes.txt"],
      truncated: false,
      totalSeen: 1,
    });

    const read = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.file.read", path: "notes.txt" },
    });
    expect(read.ok).toBe(true);
    const opened = JSON.parse(read.payloadJson!) as {
      path: string;
      content: string;
      contentHash: string;
    };
    expect(opened.content).toBe("initial\n");
    expect(opened.contentHash).toMatch(/^[0-9a-f]{64}$/);

    // Missing or empty ifMatchContentHash must fail immediately without touching disk.
    const missingHash = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: {
        kind: "workspace.file.write",
        path: "notes.txt",
        content: "should-not-write\n",
        ifMatchContentHash: "   ",
      },
    });
    expect(missingHash.ok).toBe(false);
    expect(missingHash.error).toMatch(/ifMatchContentHash is required/i);
    expect(await readFile(join(worktree, "notes.txt"), "utf8")).toBe("initial\n");

    // Stale hash conflict must fail without overwriting disk.
    const staleHash = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: {
        kind: "workspace.file.write",
        path: "notes.txt",
        content: "stale-overwrite\n",
        ifMatchContentHash: "0".repeat(64),
      },
    });
    expect(staleHash.ok).toBe(false);
    expect(staleHash.error).toMatch(/changed since it was opened/i);
    expect(await readFile(join(worktree, "notes.txt"), "utf8")).toBe("initial\n");

    // Matching hash succeeds and returns updated contentHash.
    const saved = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: {
        kind: "workspace.file.write",
        path: "notes.txt",
        content: "updated\n",
        ifMatchContentHash: opened.contentHash,
      },
    });
    expect(saved.ok).toBe(true);
    const savedBody = JSON.parse(saved.payloadJson!) as { path: string; contentHash: string };
    expect(savedBody.path).toBe("notes.txt");
    expect(savedBody.contentHash).not.toBe(opened.contentHash);
    expect(await readFile(join(worktree, "notes.txt"), "utf8")).toBe("updated\n");

    // Reusing the old hash after save is now a stale-hash conflict.
    const replay = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: {
        kind: "workspace.file.write",
        path: "notes.txt",
        content: "clobber\n",
        ifMatchContentHash: opened.contentHash,
      },
    });
    expect(replay.ok).toBe(false);
    expect(replay.error).toMatch(/changed since it was opened/i);
    expect(await readFile(join(worktree, "notes.txt"), "utf8")).toBe("updated\n");
  });

  it("refuses non-owners, empty owners, unbound sessions, and writes during active turns", async () => {
    const worktree = await mkdtemp(join(tmpdir(), "clawql-ctrl-owner-"));
    await writeFile(join(worktree, "a.txt"), "ok\n", "utf8");

    const session = {
      sessionId: "acs_owner",
      workspaceRoot: worktree,
      ownerUserId: "user_owner",
      turnWorking: false,
    };

    for (const caller of ["user_member", "user_admin_not_owner", "", "  "]) {
      for (const command of [
        { kind: "workspace.files.list" as const },
        { kind: "workspace.file.read" as const, path: "a.txt" },
        {
          kind: "workspace.file.write" as const,
          path: "a.txt",
          content: "nope\n",
          ifMatchContentHash: "a".repeat(64),
        },
      ]) {
        const res = await handleRunnerControlInvoke(session, {
          type: "control.invoke",
          requestId: newControlRequestId(),
          ownerUserId: caller,
          command,
        });
        expect(res.ok).toBe(false);
        expect(res.error).toMatch(/Only the thread owner/i);
      }
    }

    const unbound = await handleRunnerControlInvoke(
      { ...session, ownerUserId: null },
      {
        type: "control.invoke",
        requestId: newControlRequestId(),
        ownerUserId: "user_owner",
        command: { kind: "workspace.files.list" },
      }
    );
    expect(unbound.ok).toBe(false);
    expect(unbound.error).toMatch(/Only the thread owner/i);

    const duringTurn = await handleRunnerControlInvoke(
      { ...session, turnWorking: true },
      {
        type: "control.invoke",
        requestId: newControlRequestId(),
        ownerUserId: "user_owner",
        command: {
          kind: "workspace.file.write",
          path: "a.txt",
          content: "race\n",
          ifMatchContentHash: "a".repeat(64),
        },
      }
    );
    expect(duringTurn.ok).toBe(false);
    expect(duringTurn.error).toMatch(/Stop the turn/i);
  });

  it("enforces contained-path, secret checks, and size limits", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-ctrl-sec-"));
    const worktree = join(root, "ws");
    await mkdtemp(join(tmpdir(), "clawql-ctrl-noop-"));
    const { mkdir } = await import("node:fs/promises");
    await mkdir(worktree, { recursive: true });
    const outside = join(root, "outside.txt");
    await writeFile(outside, "OUTSIDE_SECRET_DATA\n", "utf8");
    await symlink(outside, join(worktree, "escape-link"));
    const fakeToken = `ghp_${"A".repeat(28)}`;
    await writeFile(join(worktree, "creds.txt"), `TOKEN=${fakeToken}\n`, "utf8");
    await writeFile(
      join(worktree, "big.txt"),
      "x".repeat(RUNNER_CONTROL_FILE_MAX_BYTES + 10),
      "utf8"
    );

    const session = {
      sessionId: "acs_sec",
      workspaceRoot: worktree,
      ownerUserId: "user_owner",
      turnWorking: false,
    };

    const escapeRead = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.file.read", path: "escape-link" },
    });
    expect(escapeRead.ok).toBe(false);

    const traversalRead = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.file.read", path: "../outside.txt" },
    });
    expect(traversalRead.ok).toBe(false);

    const secretRead = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.file.read", path: "creds.txt" },
    });
    expect(secretRead.ok).toBe(false);
    expect(secretRead.error).toMatch(/secret/i);
    expect(JSON.stringify(secretRead)).not.toContain(fakeToken);

    const bigRead = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.file.read", path: "big.txt" },
    });
    expect(bigRead.ok).toBe(false);
    expect(bigRead.error).toMatch(/too large/i);

    expect(redactRunnerControlSecrets(`failed with ${fakeToken}`)).not.toContain(fakeToken);
  });

  it("handles runner restart cleanly: reloads persisted workspace or returns immediate session_not_loaded", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ctrl-restart-"));
    const project = await setupGitProject();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };

    // Start session on runner instance #1.
    const seen1: SessionEnvelope[] = [];
    const core1 = createConsoleRunnerCore({
      hostLabel: "mac-1",
      env,
      workspaceMode: "customer",
      resolveLaunch: () => null,
      resolveProjectFolder: (id) => (id === "proj_1" ? project : null),
      emit: (envelope) => seen1.push(envelope),
    });

    await core1.handle(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: "acs_restart_ok",
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: "org_r",
          workspaceRoot: "",
          codingAgent: "claude",
          modelId: "Agent default",
          projectId: "proj_1",
          ownerUserId: "user_owner",
        },
      },
      "org_r"
    );
    const lastSeq1 = Math.max(...seen1.map((row) => row.seq));

    // Simulate runner process restart: fresh core2 with empty in-memory sessions map.
    const seen2: SessionEnvelope[] = [];
    let rememberedSeq = lastSeq1;
    const core2 = createConsoleRunnerCore({
      hostLabel: "mac-1",
      env,
      workspaceMode: "customer",
      resolveLaunch: () => null,
      resolveProjectFolder: (id) => (id === "proj_1" ? project : null),
      readLastSeq: (id) => (id === "acs_restart_ok" ? rememberedSeq : 0),
      emit: (envelope) => {
        seen2.push(envelope);
        if (envelope.sessionId === "acs_restart_ok") {
          rememberedSeq = Math.max(rememberedSeq, envelope.seq);
        }
      },
    });
    expect(core2.sessions.size).toBe(0);

    // 1. Persisted session reloads immediately for the owner.
    const reqList = newControlRequestId();
    await core2.handle(
      controlEnvelope({
        sessionId: "acs_restart_ok",
        seq: 2,
        requestId: reqList,
        ownerUserId: "user_owner",
        command: { kind: "workspace.files.list" },
      }),
      "org_r"
    );
    const listResult = findControlResult(seen2, reqList);
    expect(listResult?.ok).toBe(true);
    expect(JSON.parse(listResult!.payloadJson!)).toEqual({
      dir: "",
      query: "",
      directories: [],
      paths: ["README.md"],
      truncated: false,
      totalSeen: 1,
    });

    // Non-owner is STILL refused on the reloaded session.
    const reqNonOwner = newControlRequestId();
    await core2.handle(
      controlEnvelope({
        sessionId: "acs_restart_ok",
        seq: 3,
        requestId: reqNonOwner,
        ownerUserId: "user_other",
        command: { kind: "workspace.files.list" },
      }),
      "org_r"
    );
    const nonOwnerResult = findControlResult(seen2, reqNonOwner);
    expect(nonOwnerResult?.ok).toBe(false);
    expect(nonOwnerResult?.error).toMatch(/Only the thread owner/i);

    // 2. Unloaded/unknown session returns immediate control.result with session_not_loaded (never hangs!).
    const reqUnknown = newControlRequestId();
    await core2.handle(
      controlEnvelope({
        sessionId: "acs_never_persisted",
        seq: 1,
        requestId: reqUnknown,
        ownerUserId: "user_owner",
        command: { kind: "workspace.files.list" },
      }),
      "org_r"
    );
    const unknownResult = findControlResult(seen2, reqUnknown);
    expect(unknownResult).not.toBeNull();
    expect(unknownResult?.ok).toBe(false);
    expect(unknownResult?.error).toContain("session_not_loaded");

    // 3. Worktree removed on disk before restart also returns immediate session_not_loaded.
    const worktreePath = join(home, "worktrees", "acs_restart_ok");
    await rm(worktreePath, { recursive: true, force: true });
    const seen3: SessionEnvelope[] = [];
    const core3 = createConsoleRunnerCore({
      hostLabel: "mac-1",
      env,
      workspaceMode: "customer",
      resolveLaunch: () => null,
      emit: (envelope) => seen3.push(envelope),
    });
    const reqGone = newControlRequestId();
    await core3.handle(
      controlEnvelope({
        sessionId: "acs_restart_ok",
        seq: 4,
        requestId: reqGone,
        ownerUserId: "user_owner",
        command: { kind: "workspace.files.list" },
      }),
      "org_r"
    );
    const goneResult = findControlResult(seen3, reqGone);
    expect(goneResult).not.toBeNull();
    expect(goneResult?.ok).toBe(false);
    expect(goneResult?.error).toContain("session_not_loaded");
  });

  it("cloud client advertises capabilities.files === true on hello", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ctrl-hello-"));
    const ac = new AbortController();
    let helloCapabilities: Record<string, unknown> | null = null;

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/api/runner/v1/hello") {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            capabilities?: Record<string, unknown>;
          };
          helloCapabilities = parsed.capabilities ?? null;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url?.startsWith("/api/runner/v1/commands")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ commands: [] }));
          ac.abort();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no server port");

    try {
      await runCloudClient({
        credentials: {
          runnerId: "rnr_0123456789abcdef",
          token: "clrnr_test_cap",
          url: `http://127.0.0.1:${addr.port}`,
          label: "cap-mac",
        },
        env: { ...process.env, CLAWQL_HOME: home },
        runnerVersion: "0.1.0",
        signal: ac.signal,
        allowLoopbackHttp: true,
        log: () => undefined,
      }).catch(() => undefined);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const captured = helloCapabilities as Record<string, unknown> | null;
    expect(captured).not.toBeNull();
    expect(captured?.files).toBe(true);
    expect(captured?.protocolVersion).toBe(CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION);
  });

  it("lists direct children when not searching (250 files in apps/ never hides package.json), reports truncation inside apps/, and searches recursively", async () => {
    const worktree = await mkdtemp(join(tmpdir(), "clawql-ctrl-many-"));
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(worktree, "apps"), { recursive: true });
    await writeFile(join(worktree, "package.json"), '{"name":"demo"}\n', "utf8");
    for (let i = 1; i <= 250; i += 1) {
      const n = String(i).padStart(3, "0");
      await writeFile(join(worktree, "apps", `f-${n}.txt`), `f${n}\n`, "utf8");
    }
    await writeFile(
      join(worktree, "apps", "needle-beyond-200.ts"),
      "export const ok = true;\n",
      "utf8"
    );

    const session = {
      sessionId: "acs_many",
      workspaceRoot: worktree,
      ownerUserId: "user_owner",
      turnWorking: false,
    };

    // Top-level listing (no query) lists direct children ONLY: apps/ directory + package.json,
    // NEVER hidden by 250 files inside apps/.
    const rootRes = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.files.list" },
    });
    expect(rootRes.ok).toBe(true);
    const rootBody = JSON.parse(rootRes.payloadJson!) as {
      dir: string;
      query: string;
      directories: string[];
      paths: string[];
      truncated: boolean;
      totalSeen: number;
    };
    expect(rootBody.dir).toBe("");
    expect(rootBody.directories).toEqual(["apps"]);
    expect(rootBody.paths).toEqual(["package.json"]);
    expect(rootBody.truncated).toBe(false);
    expect(rootBody.totalSeen).toBe(2);

    // Opening "apps" directly (251 direct files) caps at 200 and explicitly reports truncated=true.
    const dirRes = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.files.list", dir: "apps" },
    });
    expect(dirRes.ok).toBe(true);
    const dirBody = JSON.parse(dirRes.payloadJson!) as typeof rootBody;
    expect(dirBody.dir).toBe("apps");
    expect(dirBody.directories).toEqual([]);
    expect(dirBody.paths).toHaveLength(200);
    expect(dirBody.truncated).toBe(true);
    expect(dirBody.totalSeen).toBe(251);

    // Searching from root walks recursively across the subtree and finds files beyond the first 200.
    const searchRes = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.files.list", query: "needle-beyond-200" },
    });
    expect(searchRes.ok).toBe(true);
    const searchBody = JSON.parse(searchRes.payloadJson!) as typeof rootBody;
    expect(searchBody.query).toBe("needle-beyond-200");
    expect(searchBody.directories).toEqual([]);
    expect(searchBody.paths).toEqual(["apps/needle-beyond-200.ts"]);
    expect(searchBody.truncated).toBe(false);
    expect(searchBody.totalSeen).toBe(1);

    // Traversal in dir is refused by contained-path.
    const escapeDir = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.files.list", dir: "../" },
    });
    expect(escapeDir.ok).toBe(false);
  });

  it("enforces relative ttlRemainingMs cleanly even when customer wall clock is 5 minutes fast", async () => {
    const worktree = await mkdtemp(join(tmpdir(), "clawql-ctrl-exp-"));
    await writeFile(join(worktree, "doc.txt"), "before\n", "utf8");
    const session = {
      sessionId: "acs_exp",
      workspaceRoot: worktree,
      ownerUserId: "user_owner",
      turnWorking: false,
    };

    const readRes = await handleRunnerControlInvoke(session, {
      type: "control.invoke",
      requestId: newControlRequestId(),
      ownerUserId: "user_owner",
      command: { kind: "workspace.file.read", path: "doc.txt" },
    });
    const opened = JSON.parse(readRes.payloadJson!) as { contentHash: string };

    // Server wall clock is 16:00:00Z (expiresAt 16:01:30Z, ttlRemainingMs 88_000).
    // Customer computer wall clock is 5 minutes fast: 16:05:00Z!
    const serverExpiresAt = "2026-12-26T16:01:30.000Z";
    const customerReceivedAtMs = Date.parse("2026-12-26T16:05:00.000Z");

    // 1. Immediately after receipt (even though customer clock is >3.5m past server expiresAt),
    //    command SUCCEEDS because local elapsed (250ms) < ttlRemainingMs (88_000ms).
    const skewedSuccess = await handleRunnerControlInvoke(
      session,
      {
        type: "control.invoke",
        requestId: newControlRequestId(),
        ownerUserId: "user_owner",
        expiresAt: serverExpiresAt,
        ttlRemainingMs: 88_000,
        command: {
          kind: "workspace.file.write",
          path: "doc.txt",
          content: "clock-skew-ok\n",
          ifMatchContentHash: opened.contentHash,
        },
      },
      {
        sessionId: "acs_exp",
        seq: 2,
        at: new Date(customerReceivedAtMs + 250).toISOString(),
        receivedAtMs: customerReceivedAtMs,
        nowMs: customerReceivedAtMs + 250,
      }
    );
    expect(skewedSuccess.ok).toBe(true);
    const updatedHash = (JSON.parse(skewedSuccess.payloadJson!) as { contentHash: string })
      .contentHash;
    expect(await readFile(join(worktree, "doc.txt"), "utf8")).toBe("clock-skew-ok\n");

    // 2. Waiting past ttlRemainingMs on the runner's own clock MUST fail with command_expired
    //    and leave disk untouched.
    const expiredWrite = await handleRunnerControlInvoke(
      session,
      {
        type: "control.invoke",
        requestId: newControlRequestId(),
        ownerUserId: "user_owner",
        expiresAt: serverExpiresAt,
        ttlRemainingMs: 88_000,
        command: {
          kind: "workspace.file.write",
          path: "doc.txt",
          content: "late-write-must-not-happen\n",
          ifMatchContentHash: updatedHash,
        },
      },
      {
        sessionId: "acs_exp",
        seq: 3,
        at: new Date(customerReceivedAtMs + 88_001).toISOString(),
        receivedAtMs: customerReceivedAtMs,
        nowMs: customerReceivedAtMs + 88_001,
      }
    );
    expect(expiredWrite.ok).toBe(false);
    expect(expiredWrite.error).toContain("command_expired");
    expect(await readFile(join(worktree, "doc.txt"), "utf8")).toBe("clock-skew-ok\n");

    // 3. Zero remaining TTL fails immediately without modifying disk.
    const zeroTtlWrite = await handleRunnerControlInvoke(
      session,
      {
        type: "control.invoke",
        requestId: newControlRequestId(),
        ownerUserId: "user_owner",
        expiresAt: serverExpiresAt,
        ttlRemainingMs: 0,
        command: {
          kind: "workspace.file.write",
          path: "doc.txt",
          content: "zero-ttl-must-not-happen\n",
          ifMatchContentHash: updatedHash,
        },
      },
      {
        sessionId: "acs_exp",
        seq: 4,
        at: new Date(customerReceivedAtMs).toISOString(),
        receivedAtMs: customerReceivedAtMs,
        nowMs: customerReceivedAtMs,
      }
    );
    expect(zeroTtlWrite.ok).toBe(false);
    expect(zeroTtlWrite.error).toContain("command_expired");
    expect(await readFile(join(worktree, "doc.txt"), "utf8")).toBe("clock-skew-ok\n");
  });
});
