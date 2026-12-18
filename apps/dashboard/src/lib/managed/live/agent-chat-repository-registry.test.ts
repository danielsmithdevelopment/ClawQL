import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  addAgentChatRegisteredRepositoryEffect,
  findAgentChatRegisteredRepositoryByFullNameEffect,
  listAgentChatRegisteredRepositoriesEffect,
  removeAgentChatRegisteredRepositoryEffect,
  REPOSITORY_ID_RE,
} from "./agent-chat-repository-registry";

describe("agent-chat-repository-registry", () => {
  const cleanups: string[] = [];
  afterEach(async () => {
    for (const path of cleanups.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("adds, lists, finds, and removes registered repositories", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repo-reg-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const orgId = "org_test";

    const created = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester@example.test",
        env,
      })
    );
    expect(REPOSITORY_ID_RE.test(created.id)).toBe(true);
    expect(created.fullName).toBe("acme/widgets");
    expect(created.host).toBe("github.com");
    expect(created.baseState.status).toBe("missing");

    const listed = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId, env })
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);

    const found = await Effect.runPromise(
      findAgentChatRegisteredRepositoryByFullNameEffect({
        orgId,
        fullName: "Acme/Widgets",
        env,
      })
    );
    expect(found?.id).toBe(created.id);

    // Idempotent re-add updates defaultRef when changed.
    const again = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "develop",
        actor: "tester@example.test",
        env,
      })
    );
    expect(again.id).toBe(created.id);
    expect(again.defaultRef).toBe("develop");

    const removed = await Effect.runPromise(
      removeAgentChatRegisteredRepositoryEffect({
        orgId,
        repositoryId: created.id,
        actor: "tester@example.test",
        env,
      })
    );
    expect(removed.id).toBe(created.id);
    const after = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId, env })
    );
    expect(after).toHaveLength(0);
  });

  it("rejects traversal and client-style evil names", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repo-reg-bad-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    await expect(
      Effect.runPromise(
        addAgentChatRegisteredRepositoryEffect({
          orgId: "org_test",
          fullName: "../evil/repo",
          actor: "tester",
          env,
        })
      )
    ).rejects.toThrow(/Invalid repository/);
  });
});
