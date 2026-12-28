/** T40 rows about include files, on a self-hosted console through the API routes. */
import { existsSync, readFileSync } from "node:fs";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET as getAgentChat } from "@/app/api/managed/agent-chat/route";
import { resolveAgentChatRepoBaseDirEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import { renderAgentChat } from "../../../../test-utils/agent-chat-screen";
import {
  MEMBER_TOKEN,
  startSelfHostedConsole,
  type SelfHostedConsole,
} from "../../../../test-utils/self-hosted-console-harness";

const ORG = "org_include_files";

describe("T40 include files on a self-hosted console", () => {
  let server: SelfHostedConsole;
  let repositoryId: string;
  let base: string;

  const setIncludePaths = (includePaths: readonly string[], token?: string) =>
    server.chat({ action: "set_repository_include_paths", repositoryId, includePaths }, token);
  const savedPaths = async (): Promise<readonly string[]> => {
    const res = await getAgentChat(server.request("/api/managed/agent-chat?listRepos=1"));
    const body = (await res.json()) as { repositories: { id: string; includePaths: string[] }[] };
    return body.repositories.find((row) => row.id === repositoryId)?.includePaths ?? [];
  };
  const workFolder = (sessionId: string) =>
    join(server.home, "Dashboard", "agent-workspaces", sessionId);

  beforeEach(async () => {
    server = await startSelfHostedConsole({
      orgId: ORG,
      env: { CODEX_API_KEY: "sk-host-env-0123456789" },
      files: {
        "README.md": "base\n",
        // Names other tools use for such a list. Ours is only on the org record.
        ".worktreeinclude": "planted.env\n",
        ".clawql/include": "planted.env\n",
        ".ontologiql/include.json": '{"includePaths":["planted.env"]}\n',
      },
    });
    const added = await server.chat({
      action: "add_repository",
      fullName: "acme/widgets",
      defaultRef: "main",
    });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    repositoryId = (added.body.repository as { id: string }).id;
    base = await Effect.runPromise(
      resolveAgentChatRepoBaseDirEffect({ orgId: ORG, repositoryId, env: process.env })
    );
    await server.openThread({ repositoryId });
    await writeFile(join(base, ".env.local"), "SECRET=from-the-base\n");
    await writeFile(join(base, "planted.env"), "SECRET=planted\n");
  });

  afterEach(async () => {
    await server.close();
  });

  it("ACI-02 refuses a member who sets the include list", async () => {
    expect((await setIncludePaths([".env.local"])).status).toBe(200);
    const refused = await setIncludePaths(["planted.env"], MEMBER_TOKEN);
    expect(refused.status).toBe(403);
    expect(await savedPaths()).toEqual([".env.local"]);
  }, 30_000);

  it("ACI-03 ignores an include list inside the checkout", async () => {
    expect((await setIncludePaths([".env.local"])).status).toBe(200);
    const thread = await server.openThread({ repositoryId });
    const folder = workFolder(thread.id);
    expect(readFileSync(join(folder, ".worktreeinclude"), "utf8")).toBe("planted.env\n");
    expect(readFileSync(join(folder, ".env.local"), "utf8")).toBe("SECRET=from-the-base\n");
    expect(existsSync(join(folder, "planted.env"))).toBe(false);
  }, 30_000);

  it("ACI-04 refuses paths that leave the base or the work folder, says how many, and writes nothing outside", async () => {
    expect((await setIncludePaths([".env.local"])).status).toBe(200);
    const outside = ["../escaped.env", "/etc/hostname", "sub/../../escaped.env"];
    const refused = await setIncludePaths(["README.md", ...outside]);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("3 paths were refused and nothing was saved");
    for (const path of outside) expect(refused.body.error).toContain(path);
    expect(await savedPaths()).toEqual([".env.local"]);

    // A link in the base can still point outside when the thread starts.
    await writeFile(join(server.home, "outside.env"), "SECRET=outside\n");
    await symlink(join(server.home, "outside.env"), join(base, "link.env"));
    expect((await setIncludePaths(["link.env"])).status).toBe(200);
    await expect(server.openThread({ repositoryId })).rejects.toThrow(/must stay inside/);
    expect(existsSync(join(server.home, "Dashboard", "agent-workspaces", "escaped.env"))).toBe(
      false
    );
  }, 30_000);

  it("ACI-05 records the copied files on the thread and says they can contain secrets", async () => {
    expect((await setIncludePaths([".env.local", "planted.env"])).status).toBe(200);
    const opened = await server.openThread({ repositoryId });
    const thread = await server.session(opened.id);
    const row = thread.activity.find((item) => item.detail.includes(".env.local"));
    expect(row?.detail).toBe(
      "Copied .env.local, planted.env from the org base. These files can contain secrets, and the agent can read them."
    );
    expect(renderAgentChat(thread).text("agent-chat-work-log")).toContain(row?.title);
    expect(JSON.stringify(thread)).not.toContain("from-the-base");
  }, 30_000);
});
