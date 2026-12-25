/**
 * Agent Chat journal against Postgres JSON state. Skips unless
 * CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireStatePostgresTestLock,
  migrateJsonStateFromFiles,
  queryStateAsRoleForTests,
  readJsonObjectFile,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";

import {
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";

const dbUrl = stateDatabaseUrl();

describe("agent session journal file mode", () => {
  it("keeps the combined journal when the database URL is unset", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-journal-file-"));
    const previousUrl = process.env.CLAWQL_STATE_DATABASE_URL;
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    delete env.CLAWQL_STATE_DATABASE_URL;
    const session = createAgentChatSession({
      title: "File thread",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
      })
    );
    const listed = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    expect(listed.map((row) => row.id)).toEqual([session.id]);
    await rm(home, { recursive: true, force: true });
    if (previousUrl === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
    else process.env.CLAWQL_STATE_DATABASE_URL = previousUrl;
  });
});

describe.skipIf(!dbUrl)("agent session journal Postgres", () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(saved)) delete saved[key];
  });

  function stash(key: string): void {
    if (!(key in saved)) saved[key] = process.env[key];
  }

  async function withPg<T>(fn: (home: string, env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    stash("CLAWQL_HOME");
    stash("CLAWQL_MANAGED_MULTI_TENANT");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    stash("CLAWQL_STATE_DATABASE_ADMIN_URL");
    stash("CLAWQL_CONNECTION_SECRETS_KEY");
    const home = await mkdtemp(join(tmpdir(), "clawql-journal-pg-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    process.env.CLAWQL_STATE_DATABASE_ADMIN_URL =
      process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ??
      "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = "d".repeat(64);
    const env = { ...process.env };
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    try {
      return await fn(home, env);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  it("stores one encrypted row per thread and hides the other org", async () => {
    await withPg(async (home, env) => {
      const session = createAgentChatSession({
        title: "Secret thread",
        codingAgent: "Cursor",
        providerId: "cursor",
        providerLabel: "Cursor",
        modelId: "Agent default",
      });
      const withMessage = appendAgentChatMessage(
        session,
        "operator",
        "session-msg-secret-not-real"
      );
      await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: "org-a",
          env,
          mutate: (sessions) => ({ sessions: [withMessage, ...sessions], result: withMessage }),
        })
      );
      const loaded = await Effect.runPromise(
        getAgentChatSessionEffect({ id: session.id, orgId: "org-a", env })
      );
      expect(loaded?.messages[0]?.text).toBe("session-msg-secret-not-real");
      const row = await readJsonObjectFile(
        join(home, "orgs", "org-a", "Dashboard", "agent-sessions", `${session.id}.json`)
      );
      expect(JSON.stringify(row)).not.toContain("session-msg-secret-not-real");
      expect(JSON.stringify(row)).toContain("clawql-conn-v1:");
      const other = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org-b", env }));
      expect(other).toEqual([]);
      const wrong = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-b",
        sql: `SELECT path FROM clawql_state WHERE path LIKE 'orgs/org-a/Dashboard/agent-sessions%'`,
      });
      expect(wrong.rows).toHaveLength(0);
    });
  });

  it("migrates twice, then serves threads after the old file is deleted", async () => {
    await withPg(async (home, env) => {
      const dir = join(home, "orgs", "org-a", "Dashboard");
      const file = join(dir, "agent-sessions.json");
      await mkdir(dir, { recursive: true });
      await writeFile(
        file,
        `${JSON.stringify(
          {
            version: 2,
            sessions: [
              {
                id: "acs_migrated",
                title: "Migrated",
                status: "idle",
                permissionPolicy: "approval-required",
                codingAgent: null,
                providerId: null,
                providerLabel: null,
                modelId: null,
                reason: null,
                createdByUserId: null,
                createdAt: "2026-12-17T08:00:00.000Z",
                updatedAt: "2026-12-17T08:00:00.000Z",
                messages: [
                  {
                    id: "msg_1",
                    role: "operator",
                    text: "migrated-secret-not-real",
                    at: "2026-12-17T08:00:00.000Z",
                  },
                ],
                pendingPermission: null,
                workspaceLabel: null,
                activity: [],
                changes: [],
                queued: [],
                checkpointRef: null,
              },
            ],
          },
          null,
          2
        )}\n`,
        "utf8"
      );
      await migrateJsonStateFromFiles({ home, env });
      await migrateJsonStateFromFiles({ home, env });
      await unlink(file);
      const loaded = await Effect.runPromise(
        getAgentChatSessionEffect({ id: "acs_migrated", orgId: "org-a", env })
      );
      expect(loaded?.messages[0]?.text).toBe("migrated-secret-not-real");
    });
  });

  it("database down is a clear error, not an empty journal", async () => {
    await withPg(async (_home, env) => {
      const session = createAgentChatSession({
        title: "Down thread",
        codingAgent: "Cursor",
        providerId: "cursor",
        providerLabel: "Cursor",
        modelId: "Agent default",
      });
      await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: "org-a",
          env,
          mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
        })
      );
      process.env.CLAWQL_STATE_DATABASE_URL =
        "postgres://clawql_state_app:clawql_state_app@127.0.0.1:1/clawql_state";
      await resetStatePostgresPoolForTests();
      await expect(
        Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org-a", env: process.env }))
      ).rejects.toThrow(/state database unavailable/);
    });
  });
});
