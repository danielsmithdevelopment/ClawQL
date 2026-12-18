import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  deriveHttpsCloneUrl,
  isAllowedHttpsCloneUrl,
  normalizeRepositoryInput,
  parseRepositoryFullName,
  provisionAgentChatWorkspaceEffect,
} from "./agent-chat-provision";

async function run(cwd: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args}`))));
  });
}

async function makeBareSource(): Promise<{ bare: string; cloneUrl: string }> {
  const root = await mkdtemp(join(tmpdir(), "clawql-prov-src-"));
  const work = join(root, "work");
  const bare = join(root, "bare.git");
  await mkdir(work, { recursive: true });
  await run(work, ["init"]);
  await run(work, ["config", "user.email", "test@example.test"]);
  await run(work, ["config", "user.name", "Test"]);
  await writeFile(join(work, "README.md"), "# fixture\n", "utf8");
  await run(work, ["add", "README.md"]);
  await run(work, ["commit", "-m", "init"]);
  await run(work, ["branch", "-M", "main"]);
  await run(root, ["clone", "--bare", work, bare]);
  return { bare, cloneUrl: `file://${bare}` };
}

const e2eEnv: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: "test",
  CLAWQL_E2E_HARNESS: "1",
};

describe("agent-chat-provision", () => {
  const cleanups: string[] = [];
  afterEach(async () => {
    for (const path of cleanups.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("parses owner/name and rejects traversal / client cloneUrl abuse", () => {
    expect(parseRepositoryFullName("acme/widgets")).toEqual({
      owner: "acme",
      name: "widgets",
    });
    expect(parseRepositoryFullName("acme/../evil")).toBeNull();
    expect(parseRepositoryFullName("../evil/repo")).toBeNull();
    expect(normalizeRepositoryInput({ fullName: "acme/widgets", ref: "main" })?.fullName).toBe(
      "acme/widgets"
    );
    expect(normalizeRepositoryInput({ fullName: "acme/widgets", ref: "main" })?.cloneUrl).toBe(
      "https://github.com/acme/widgets.git"
    );
    expect(normalizeRepositoryInput({ fullName: "acme/widgets", ref: "../evil" })).toBeNull();

    // Attacker HTTPS cloneUrl is ignored — derived allowlisted URL wins.
    const ignoredAttacker = normalizeRepositoryInput({
      fullName: "acme/widgets",
      cloneUrl: "https://attacker.example/x.git",
    });
    expect(ignoredAttacker?.cloneUrl).toBe("https://github.com/acme/widgets.git");
    expect(isAllowedHttpsCloneUrl("https://attacker.example/x.git")).toBe(false);

    // Credential-bearing URL is not used; derived URL has no userinfo.
    expect(
      normalizeRepositoryInput({
        fullName: "acme/widgets",
        cloneUrl: "https://user:token@github.com/acme/widgets.git",
      })?.cloneUrl
    ).toBe("https://github.com/acme/widgets.git");

    // file:// without e2e harness is rewritten to the derived HTTPS URL (binding kept).
    expect(
      normalizeRepositoryInput(
        { fullName: "acme/widgets", cloneUrl: "file:///tmp/other-org.git" },
        { env: { ...process.env, NODE_ENV: "production", CLAWQL_E2E_HARNESS: "0" } }
      )?.cloneUrl
    ).toBe("https://github.com/acme/widgets.git");
  });

  it("derives clone URLs from the allowlisted host only", () => {
    expect(deriveHttpsCloneUrl("acme", "widgets")).toBe("https://github.com/acme/widgets.git");
    expect(
      deriveHttpsCloneUrl("acme", "widgets", {
        ...process.env,
        CLAWQL_AGENT_CHAT_GIT_HOSTS: "git.example.corp",
      })
    ).toBe("https://git.example.corp/acme/widgets.git");
  });

  it("clones a real repository into an empty session workspace via file:// e2e gate", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-ws-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput(
      {
        fullName: "acme/widgets",
        ref: "main",
        cloneUrl,
      },
      { env: e2eEnv }
    );
    expect(binding).not.toBeNull();
    expect(binding!.cloneUrl.startsWith("file://")).toBe(true);
    const provisioned = await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: binding!,
        env: e2eEnv,
      })
    );
    expect(provisioned.headSha).toMatch(/^[0-9a-f]{7,40}$/i);
    expect(provisioned.provisionedAt).toBeTruthy();
    const readme = await readFile(join(workspace, "README.md"), "utf8");
    expect(readme).toContain("fixture");
  });

  it("refuses file:// provision outside the e2e harness", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-prod-"));
    cleanups.push(workspace);
    const binding = {
      owner: "acme",
      name: "widgets",
      fullName: "acme/widgets",
      ref: "main",
      cloneUrl,
      headSha: null,
      provisionedAt: null,
    };
    await expect(
      Effect.runPromise(
        provisionAgentChatWorkspaceEffect({
          workspace,
          repository: binding,
          env: { ...process.env, NODE_ENV: "production", CLAWQL_E2E_HARNESS: undefined },
        })
      )
    ).rejects.toThrow(/e2e harness/i);
  });

  it("serializes concurrent provision into the same workspace", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-race-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput(
      { fullName: "acme/widgets", ref: "main", cloneUrl },
      { env: e2eEnv }
    );
    const [a, b] = await Promise.all([
      Effect.runPromise(
        provisionAgentChatWorkspaceEffect({
          workspace,
          repository: binding!,
          env: e2eEnv,
        })
      ),
      Effect.runPromise(
        provisionAgentChatWorkspaceEffect({
          workspace,
          repository: binding!,
          env: e2eEnv,
        })
      ),
    ]);
    expect(a.headSha).toBeTruthy();
    expect(b.headSha).toBe(a.headSha);
    const readme = await readFile(join(workspace, "README.md"), "utf8");
    expect(readme).toContain("fixture");
  });

  it("refuses to overwrite a non-empty non-git workspace", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-dirty-"));
    cleanups.push(workspace);
    await writeFile(join(workspace, "keep.txt"), "nope", "utf8");
    const binding = normalizeRepositoryInput(
      {
        fullName: "acme/widgets",
        ref: "main",
        cloneUrl,
      },
      { env: e2eEnv }
    );
    await expect(
      Effect.runPromise(
        provisionAgentChatWorkspaceEffect({
          workspace,
          repository: binding!,
          env: e2eEnv,
        })
      )
    ).rejects.toThrow(/not empty/i);
  });
});
