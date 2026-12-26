/**
 * T42 PR 1 wire tests: hosted Files (list, read, save) over the runner control channel.
 *
 * Proves:
 * - Strict owner-only enforcement on server + runner for all 3 actions:
 *   (a) owner allowed, (b) second non-admin member refused, (c) non-owner org admin refused.
 * - Missing / empty ifMatchContentHash refused immediately; stale hash refused with 409;
 *   matching hash writes cleanly and returns updated contentHash.
 * - Runner restart handling: persisted session reloads immediately; missing session returns
 *   immediate session_not_loaded (never hangs 90s).
 * - Thread with no runner still returns 409 (hosted_execution_blocked).
 * - Secret-bearing files are refused and never returned to the console.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  createConsoleRunnerCore,
  readSessionWorktreeRecord,
  type ConsoleRunnerCore,
  type SessionEnvelope,
} from "clawql-agents";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HOSTED_EXECUTION_BLOCKED_CODE } from "@/lib/managed/live/hosted-execution-guard";
import {
  acknowledgeAndListRunnerCommandsEffect,
  applyRunnerEventsEffect,
  bindAgentChatSessionToRunnerEffect,
  parseRunnerCapabilities,
} from "@/lib/managed/live/runner-channel";
import {
  consumePairingCodeEffect,
  getRunnerRecordEffect,
  issuePairingCodeEffect,
  revokeRunnerEffect,
  updateRunnerCapabilitiesEffect,
  type RunnerRecord,
} from "@/lib/managed/live/runners";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_t42_files";
const OWNER_ID = "user_t42_owner";
const MEMBER_ID = "user_t42_member";
const ADMIN_ID = "user_t42_admin";

async function setupGitProject(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "clawql-t42-wire-proj-"));
  execFileSync("git", ["init"], { cwd: project });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: project });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: project });
  await writeFile(join(project, "README.md"), "hello from worktree\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: project });
  execFileSync("git", ["commit", "-m", "init"], { cwd: project });
  return project;
}

describe("T42 PR 1 hosted Files control over runner channel (wire)", () => {
  let stub: SupabaseStub;
  let home: string;
  let runnerHomeDir: string;
  let projectDir: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_PENDING_STORE",
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "CLAWQL_WORM_REMOTE",
    "CLAWQL_WORM_RECONCILE_MS",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_CONNECTION_SECRETS_KEY",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t42-files-");
    runnerHomeDir = await mkdtemp(join(tmpdir(), "clawql-t42-runner-"));
    projectDir = await setupGitProject();
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://console.example.test",
        CLAWQL_CONNECTION_SECRETS_KEY: "a".repeat(64),
      },
    });
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({
      orgId: ORG,
      userId: OWNER_ID,
      email: "owner@example.com",
      role: "member",
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: MEMBER_ID,
      email: "member@example.com",
      role: "member",
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: ADMIN_ID,
      email: "admin@example.com",
      role: "admin",
    });

    stub.users.set("tok-owner", {
      id: OWNER_ID,
      email: "owner@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "FilesOrg" },
      user_metadata: {},
    });
    stub.users.set("tok-member", {
      id: MEMBER_ID,
      email: "member@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "FilesOrg" },
      user_metadata: {},
    });
    stub.users.set("tok-admin", {
      id: ADMIN_ID,
      email: "admin@example.com",
      app_metadata: { role: "Admin", org_id: ORG, org_name: "FilesOrg" },
      user_metadata: {},
    });
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  function makeReq(token: string, init: RequestInit & { readonly path?: string } = {}): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    const { path, ...rest } = init;
    return new Request(`http://127.0.0.1:3040${path ?? "/api/managed/agent-chat"}`, {
      ...rest,
      headers,
    });
  }

  async function pairOwnerRunner(options?: { readonly files?: boolean }): Promise<RunnerRecord> {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG, ownerUserId: OWNER_ID, env: process.env })
    );
    const consumed = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "Owner Mac",
        platform: "darwin",
        runnerVersion: "0.1.0",
        env: process.env,
      })
    );
    const caps = parseRunnerCapabilities({
      agents: [{ id: "claude", label: "Claude", available: true, reason: null }],
      projects: [{ id: "proj_1", name: "repo" }],
      sandbox: "none",
      localModel: null,
      runnerVersion: "0.1.0",
      protocolVersion: 1,
      ...(options?.files !== undefined ? { files: options.files } : { files: true }),
    });
    expect(caps).not.toBeNull();
    await Effect.runPromise(
      updateRunnerCapabilitiesEffect({
        orgId: ORG,
        runnerId: consumed.runnerId,
        capabilities: caps!,
        env: process.env,
      })
    );
    const loaded = await Effect.runPromise(
      getRunnerRecordEffect({ orgId: ORG, runnerId: consumed.runnerId, env: process.env })
    );
    expect(loaded).not.toBeNull();
    return loaded!;
  }

  async function createSession(input: {
    readonly ownerUserId: string;
    readonly runnerId?: string | null;
  }): Promise<string> {
    const session = createAgentChatSession({
      title: "Owner thread",
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude Code",
      modelId: "Agent default",
      createdByUserId: input.ownerUserId,
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: session,
        }),
      })
    );
    if (input.runnerId) {
      await Effect.runPromise(
        bindAgentChatSessionToRunnerEffect({
          orgId: ORG,
          sessionId: session.id,
          runnerId: input.runnerId,
          projectId: "proj_1",
          env: process.env,
        })
      );
    }
    return session.id;
  }

  /**
   * Background pump connecting the dashboard's runner command queue to a real
   * `createConsoleRunnerCore` instance and feeding emitted envelopes back via
   * `applyRunnerEventsEffect`.
   */
  function startRunnerPump(input: {
    readonly runner: RunnerRecord;
    readonly getCore: () => ConsoleRunnerCore;
    readonly runnerEnv: NodeJS.ProcessEnv;
    readonly getLastSeq: (sessionId: string) => number;
    readonly setLastSeq: (sessionId: string, seq: number) => void;
  }): () => Promise<void> {
    let stopped = false;
    let ack: number | null = null;
    const loop = (async () => {
      while (!stopped) {
        const commands = await Effect.runPromise(
          acknowledgeAndListRunnerCommandsEffect({
            orgId: ORG,
            runnerId: input.runner.id,
            ack,
            env: process.env,
          })
        );
        for (const cmd of commands) {
          ack = Math.max(ack ?? 0, cmd.seq);
          const emitted: SessionEnvelope[] = [];
          const core = input.getCore();
          const live = core.sessions.get(cmd.envelope.sessionId);
          const orgId =
            cmd.envelope.event.type === "session.start"
              ? cmd.envelope.event.orgId
              : (live?.orgId ??
                readSessionWorktreeRecord({
                  sessionId: cmd.envelope.sessionId,
                  env: input.runnerEnv,
                })?.orgId ??
                ORG);
          await core.handle(cmd.envelope, orgId, (envelope) => {
            emitted.push(envelope);
            input.setLastSeq(envelope.sessionId, envelope.seq);
          });
          if (emitted.length > 0) {
            await Effect.runPromise(
              applyRunnerEventsEffect({
                orgId: ORG,
                runner: input.runner,
                envelopes: emitted,
                env: process.env,
              })
            );
          }
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    })();
    return async () => {
      stopped = true;
      await loop;
    };
  }

  it("enforces owner-only on list/read/save (owner allowed, member & non-owner admin refused), hash conflict, secret check, and restart recovery", async () => {
    const runner = await pairOwnerRunner({ files: true });
    const sessionId = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    const runnerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: runnerHomeDir,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const seqBySession = new Map<string, number>();
    const makeCore = (): ConsoleRunnerCore =>
      createConsoleRunnerCore({
        hostLabel: runner.label,
        env: runnerEnv,
        workspaceMode: "customer",
        resolveLaunch: () => null,
        resolveProjectFolder: (id) => (id === "proj_1" ? projectDir : null),
        readLastSeq: (id) => seqBySession.get(id) ?? 0,
        emit: () => undefined,
      });

    let activeCore = makeCore();
    // Start the session on the runner with ownerUserId bound.
    const startEmitted: SessionEnvelope[] = [];
    await activeCore.handle(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId,
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: ORG,
          workspaceRoot: "",
          codingAgent: "claude",
          modelId: "Agent default",
          projectId: "proj_1",
          ownerUserId: OWNER_ID,
        },
      },
      ORG,
      (envlp) => {
        startEmitted.push(envlp);
        seqBySession.set(
          envlp.sessionId,
          Math.max(seqBySession.get(envlp.sessionId) ?? 0, envlp.seq)
        );
      }
    );
    await Effect.runPromise(
      applyRunnerEventsEffect({
        orgId: ORG,
        runner,
        envelopes: startEmitted,
        env: process.env,
      })
    );

    const stopPump = startRunnerPump({
      runner,
      getCore: () => activeCore,
      runnerEnv,
      getLastSeq: (id) => seqBySession.get(id) ?? 0,
      setLastSeq: (id, seq) => seqBySession.set(id, Math.max(seqBySession.get(id) ?? 0, seq)),
    });

    try {
      const { GET, POST } = await import("./route");

      // (a) Thread owner can list, read, and save.
      const listOwnerRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFiles=1`,
        })
      );
      expect(listOwnerRes.status).toBe(200);
      const listBody = (await listOwnerRes.json()) as {
        files?: string[];
        directories?: string[];
        dir?: string;
        truncated?: boolean;
        totalSeen?: number;
      };
      expect(listBody.files).toEqual(["README.md"]);
      expect(listBody.directories).toEqual([]);
      expect(listBody.dir).toBe("");
      expect(listBody.truncated).toBe(false);
      expect(listBody.totalSeen).toBe(1);

      const readOwnerRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFile=README.md`,
        })
      );
      expect(readOwnerRes.status).toBe(200);
      const readBody = (await readOwnerRes.json()) as {
        file?: { path: string; content: string; contentHash: string };
      };
      expect(readBody.file?.content).toBe("hello from worktree\n");
      expect(readBody.file?.contentHash).toMatch(/^[0-9a-f]{64}$/);
      const initialHash = readBody.file!.contentHash;

      // Control results must be deleted once read (no backlog left on disk).
      const controlDir = join(home, "orgs", ORG, "Dashboard", "agent-chat-control-results");
      const leftover = await readdir(controlDir).catch(() => []);
      expect(leftover).toEqual([]);

      // (b) Second non-admin member is REFUSED on list, read, AND save.
      const listMemberRes = await GET(
        makeReq("tok-member", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFiles=1`,
        })
      );
      expect(listMemberRes.status).toBe(403);

      const readMemberRes = await GET(
        makeReq("tok-member", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFile=README.md`,
        })
      );
      expect(readMemberRes.status).toBe(403);

      const saveMemberRes = await POST(
        makeReq("tok-member", {
          method: "POST",
          body: JSON.stringify({
            action: "write_workspace_file",
            sessionId,
            path: "README.md",
            content: "member edit\n",
            ifMatchContentHash: initialHash,
          }),
        })
      );
      expect(saveMemberRes.status).toBe(403);

      // (c) Org admin who is NOT the owner is ALSO REFUSED on list, read, AND save.
      const listAdminRes = await GET(
        makeReq("tok-admin", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFiles=1`,
        })
      );
      expect(listAdminRes.status).toBe(403);

      const readAdminRes = await GET(
        makeReq("tok-admin", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFile=README.md`,
        })
      );
      expect(readAdminRes.status).toBe(403);

      const saveAdminRes = await POST(
        makeReq("tok-admin", {
          method: "POST",
          body: JSON.stringify({
            action: "write_workspace_file",
            sessionId,
            path: "README.md",
            content: "admin edit\n",
            ifMatchContentHash: initialHash,
          }),
        })
      );
      expect(saveAdminRes.status).toBe(403);

      // Missing / empty ifMatchContentHash on save is refused immediately (400).
      const worktreeFile = join(runnerHomeDir, "worktrees", sessionId, "README.md");
      for (const badHash of [undefined, "", "   "]) {
        const missingHashRes = await POST(
          makeReq("tok-owner", {
            method: "POST",
            body: JSON.stringify({
              action: "write_workspace_file",
              sessionId,
              path: "README.md",
              content: "no hash overwrite\n",
              ...(badHash !== undefined ? { ifMatchContentHash: badHash } : {}),
            }),
          })
        );
        expect(missingHashRes.status).toBe(400);
        expect(await readFile(worktreeFile, "utf8")).toBe("hello from worktree\n");
      }

      // Stale hash conflict is refused with 409 and leaves newer disk content intact.
      await writeFile(worktreeFile, "agent newer change\n", "utf8");
      const staleSaveRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "write_workspace_file",
            sessionId,
            path: "README.md",
            content: "stale overwrite\n",
            ifMatchContentHash: initialHash,
          }),
        })
      );
      expect(staleSaveRes.status).toBe(409);
      expect(await readFile(worktreeFile, "utf8")).toBe("agent newer change\n");

      // Re-read to get current hash, then save succeeds.
      const rereadRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFile=README.md`,
        })
      );
      expect(rereadRes.status).toBe(200);
      const rereadBody = (await rereadRes.json()) as {
        file: { content: string; contentHash: string };
      };
      expect(rereadBody.file.content).toBe("agent newer change\n");

      const saveOwnerRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "write_workspace_file",
            sessionId,
            path: "README.md",
            content: "owner saved cleanly\n",
            ifMatchContentHash: rereadBody.file.contentHash,
          }),
        })
      );
      expect(saveOwnerRes.status).toBe(200);
      const savedBody = (await saveOwnerRes.json()) as {
        file: { path: string; contentHash: string };
      };
      expect(savedBody.file.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(await readFile(worktreeFile, "utf8")).toBe("owner saved cleanly\n");

      // Secret-bearing file is refused and never returned.
      const fakeSecret = `ghp_${"B".repeat(28)}`;
      await writeFile(
        join(runnerHomeDir, "worktrees", sessionId, "secret.env"),
        `KEY=${fakeSecret}\n`,
        "utf8"
      );
      const secretRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFile=secret.env`,
        })
      );
      expect(secretRes.status).toBe(400);
      const secretText = await secretRes.text();
      expect(secretText).toMatch(/secret/i);
      expect(secretText).not.toContain(fakeSecret);

      // >200 files: API returns truncated=true + totalSeen + directories, folder browsing via dir, and search via query beyond 200.
      const worktreeRoot = join(runnerHomeDir, "worktrees", sessionId);
      await mkdir(join(worktreeRoot, "alpha"), { recursive: true });
      await mkdir(join(worktreeRoot, "zeta"), { recursive: true });
      for (let i = 1; i <= 150; i += 1) {
        const n = String(i).padStart(3, "0");
        await writeFile(join(worktreeRoot, "alpha", `a-${n}.txt`), `a${n}\n`, "utf8");
      }
      for (let i = 1; i <= 110; i += 1) {
        const n = String(i).padStart(3, "0");
        await writeFile(join(worktreeRoot, "zeta", `z-${n}.txt`), `z${n}\n`, "utf8");
      }
      await writeFile(
        join(worktreeRoot, "zeta", "beyond-200-target.ts"),
        "export const x = 1;\n",
        "utf8"
      );

      const bigListRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFiles=1`,
        })
      );
      expect(bigListRes.status).toBe(200);
      const bigList = (await bigListRes.json()) as {
        files: string[];
        directories: string[];
        dir: string;
        truncated: boolean;
        totalSeen: number;
      };
      expect(bigList.files).toHaveLength(200);
      expect(bigList.truncated).toBe(true);
      expect(bigList.totalSeen).toBeGreaterThan(200);
      expect(bigList.directories).toEqual(["alpha", "zeta"]);

      const dirListRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFiles=1&dir=zeta`,
        })
      );
      expect(dirListRes.status).toBe(200);
      const dirList = (await dirListRes.json()) as typeof bigList;
      expect(dirList.dir).toBe("zeta");
      expect(dirList.truncated).toBe(false);
      expect(dirList.files).toContain("zeta/beyond-200-target.ts");

      const queryListRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFiles=1&query=beyond-200-target`,
        })
      );
      expect(queryListRes.status).toBe(200);
      const queryList = (await queryListRes.json()) as typeof bigList;
      expect(queryList.truncated).toBe(false);
      expect(queryList.files).toEqual(["zeta/beyond-200-target.ts"]);

      // Runner restart #1: persisted worktree reloads immediately without hanging.
      activeCore = makeCore();
      expect(activeCore.sessions.size).toBe(0);
      const afterRestartStart = Date.now();
      const afterRestartRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFile=README.md`,
        })
      );
      expect(afterRestartRes.status).toBe(200);
      expect(Date.now() - afterRestartStart).toBeLessThan(5_000);
      const afterRestartBody = (await afterRestartRes.json()) as { file: { content: string } };
      expect(afterRestartBody.file.content).toBe("owner saved cleanly\n");

      // Runner restart #2: worktree missing on disk returns immediate 409 session_not_loaded (no 90s hang!).
      await rm(join(runnerHomeDir, "worktrees", sessionId), { recursive: true, force: true });
      activeCore = makeCore();
      const missingWorktreeStart = Date.now();
      const missingWorktreeRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&workspaceFiles=1`,
        })
      );
      expect(missingWorktreeRes.status).toBe(409);
      expect(Date.now() - missingWorktreeStart).toBeLessThan(5_000);
      const missingBody = (await missingWorktreeRes.json()) as { error?: string };
      expect(missingBody.error).toContain("session_not_loaded");
    } finally {
      await stopPump();
    }
  }, 30_000);

  it("returns 409 hosted_execution_blocked for a thread with no runner, and 409 when runner lacks files capability or is offline", async () => {
    const { GET, POST } = await import("./route");

    // 1. Thread with NO runner returns 409 hosted_execution_blocked on all 3 Files actions.
    const noRunnerSessionId = await createSession({ ownerUserId: OWNER_ID, runnerId: null });
    for (const res of [
      await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${noRunnerSessionId}&workspaceFiles=1`,
        })
      ),
      await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${noRunnerSessionId}&workspaceFile=README.md`,
        })
      ),
      await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "write_workspace_file",
            sessionId: noRunnerSessionId,
            path: "README.md",
            content: "x\n",
            ifMatchContentHash: "a".repeat(64),
          }),
        })
      ),
    ]) {
      expect(res.status).toBe(409);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe(HOSTED_EXECUTION_BLOCKED_CODE);
    }

    // 2. Runner without files capability returns 409 immediately.
    const oldRunner = await pairOwnerRunner({ files: false });
    const oldSessionId = await createSession({ ownerUserId: OWNER_ID, runnerId: oldRunner.id });
    const oldCapRes = await GET(
      makeReq("tok-owner", {
        method: "GET",
        path: `/api/managed/agent-chat?sessionId=${oldSessionId}&workspaceFiles=1`,
      })
    );
    expect(oldCapRes.status).toBe(409);

    // 3. Revoked / offline runner returns 409 immediately.
    const revokedRunner = await pairOwnerRunner({ files: true });
    const offlineSessionId = await createSession({
      ownerUserId: OWNER_ID,
      runnerId: revokedRunner.id,
    });
    await Effect.runPromise(
      revokeRunnerEffect({
        orgId: ORG,
        runnerId: revokedRunner.id,
        actorUserId: OWNER_ID,
        actorIsAdmin: false,
        env: process.env,
      })
    );
    const offlineRes = await GET(
      makeReq("tok-owner", {
        method: "GET",
        path: `/api/managed/agent-chat?sessionId=${offlineSessionId}&workspaceFiles=1`,
      })
    );
    expect(offlineRes.status).toBe(409);
  });
});
