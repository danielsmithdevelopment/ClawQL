import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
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

describe("agent-chat-provision", () => {
  const cleanups: string[] = [];
  afterEach(async () => {
    for (const path of cleanups.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("parses owner/name and rejects traversal refs", () => {
    expect(parseRepositoryFullName("acme/widgets")).toEqual({
      owner: "acme",
      name: "widgets",
    });
    expect(normalizeRepositoryInput({ fullName: "acme/widgets", ref: "main" })?.fullName).toBe(
      "acme/widgets"
    );
    expect(normalizeRepositoryInput({ fullName: "acme/widgets", ref: "../evil" })).toBeNull();
    expect(
      normalizeRepositoryInput({
        fullName: "acme/widgets",
        cloneUrl: "https://user:token@github.com/acme/widgets.git",
      })
    ).toBeNull();
  });

  it("clones a real repository into an empty session workspace", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-ws-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput({
      fullName: "acme/widgets",
      ref: "main",
      cloneUrl,
    });
    expect(binding).not.toBeNull();
    const provisioned = await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: binding!,
        env: process.env,
      })
    );
    expect(provisioned.headSha).toMatch(/^[0-9a-f]{7,40}$/i);
    expect(provisioned.provisionedAt).toBeTruthy();
    const readme = await readFile(join(workspace, "README.md"), "utf8");
    expect(readme).toContain("fixture");
  });

  it("refuses to overwrite a non-empty non-git workspace", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-dirty-"));
    cleanups.push(workspace);
    await writeFile(join(workspace, "keep.txt"), "nope", "utf8");
    const binding = normalizeRepositoryInput({
      fullName: "acme/widgets",
      ref: "main",
      cloneUrl,
    });
    await expect(
      Effect.runPromise(
        provisionAgentChatWorkspaceEffect({
          workspace,
          repository: binding!,
          env: process.env,
        })
      )
    ).rejects.toThrow(/not empty/i);
  });
});
