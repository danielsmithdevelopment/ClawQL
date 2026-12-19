import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  deriveHttpsCloneUrl,
  isAllowedHttpsCloneUrl,
  normalizeCloneUrlForCompare,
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

  it("refuses refresh when local url.insteadOf rewrites the effective origin (ACR-07)", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-insteadof-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput(
      { fullName: "acme/widgets", ref: "main", cloneUrl },
      { env: e2eEnv }
    );
    await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: binding!,
        env: e2eEnv,
      })
    );
    await run(workspace, ["remote", "set-url", "origin", "https://github.com/acme/widgets.git"]);
    await run(workspace, [
      "config",
      "--local",
      "url.https://evil.example/.insteadOf",
      "https://github.com/",
    ]);
    const httpsBinding = {
      ...binding!,
      cloneUrl: "https://github.com/acme/widgets.git",
    };
    await expect(
      Effect.runPromise(
        provisionAgentChatWorkspaceEffect({
          workspace,
          repository: httpsBinding,
          env: e2eEnv,
        })
      )
    ).rejects.toThrow(/does not match derived/i);
  });

  it("refreshes an e2e file:// checkout after the journal binding is rewritten to HTTPS", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-file-https-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput(
      { fullName: "acme/widgets", ref: "main", cloneUrl },
      { env: e2eEnv }
    );
    await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: binding!,
        env: e2eEnv,
      })
    );
    const refreshed = await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: {
          ...binding!,
          cloneUrl: "https://github.com/acme/widgets.git",
        },
        env: e2eEnv,
      })
    );
    expect(refreshed.headSha).toMatch(/^[0-9a-f]{7,40}$/);
    expect(refreshed.refreshNote ?? null).toBeNull();
  });

  it("refuses a file:// checkout origin once the e2e harness gate is off", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-file-closed-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput(
      { fullName: "acme/widgets", ref: "main", cloneUrl },
      { env: e2eEnv }
    );
    await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: binding!,
        env: e2eEnv,
      })
    );
    await expect(
      Effect.runPromise(
        provisionAgentChatWorkspaceEffect({
          workspace,
          repository: {
            ...binding!,
            cloneUrl: "https://github.com/acme/widgets.git",
          },
          env: { ...process.env, NODE_ENV: "production", CLAWQL_E2E_HARNESS: undefined },
        })
      )
    ).rejects.toThrow(/e2e harness/i);
  });

  it("rejects HTTPS origin that only endsWith owner/name (provenance laundering)", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-evil-origin-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput(
      { fullName: "acme/widgets", ref: "main", cloneUrl },
      { env: e2eEnv }
    );
    await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: binding!,
        env: e2eEnv,
      })
    );
    // Agent rewrites origin to an attacker host that still ends with owner/name.
    await run(workspace, ["remote", "set-url", "origin", "https://evil.example/acme/widgets.git"]);
    // Re-bind as HTTPS so the origin guard applies (file:// refresh skips host match).
    const httpsBinding = {
      ...binding!,
      cloneUrl: "https://github.com/acme/widgets.git",
    };
    await expect(
      Effect.runPromise(
        provisionAgentChatWorkspaceEffect({
          workspace,
          repository: httpsBinding,
          env: e2eEnv,
        })
      )
    ).rejects.toThrow(/does not match derived/i);
  });

  it("normalizeCloneUrlForCompare strips credentials and .git", () => {
    expect(
      normalizeCloneUrlForCompare("https://x-access-token:secret@github.com/acme/widgets.git")
    ).toBe("https://github.com/acme/widgets");
    expect(normalizeCloneUrlForCompare("https://github.com/acme/widgets")).toBe(
      "https://github.com/acme/widgets"
    );
    expect(normalizeCloneUrlForCompare("https://evil.example/acme/widgets.git")).not.toBe(
      normalizeCloneUrlForCompare("https://github.com/acme/widgets.git")
    );
  });

  it("surfaces refresh skipped (no credentials) when HTTPS fetch cannot auth", async () => {
    const { cloneUrl } = await makeBareSource();
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-refresh-note-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput(
      { fullName: "acme/widgets", ref: "main", cloneUrl },
      { env: e2eEnv }
    );
    const first = await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: binding!,
        env: e2eEnv,
      })
    );
    expect(first.headSha).toBeTruthy();
    // Point origin at the derived HTTPS URL — fetch will fail without askpass.
    await run(workspace, ["remote", "set-url", "origin", "https://github.com/acme/widgets.git"]);
    const refreshed = await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: {
          ...binding!,
          cloneUrl: "https://github.com/acme/widgets.git",
          headSha: first.headSha,
          provisionedAt: first.provisionedAt,
        },
        env: { ...e2eEnv, GITHUB_TOKEN: "", CLAWQL_GITHUB_TOKEN: "", GH_TOKEN: "" },
      })
    );
    expect(refreshed.headSha).toBe(first.headSha);
    expect(refreshed.refreshNote).toBe("refresh skipped (no credentials)");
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

  it("HTTPS provision leaves a clean remote URL and no token on disk (E4)", async () => {
    const token = process.env.CLAWQL_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || "";
    if (!token || token.length < 8) {
      // Skip when CI has no token — dogfood / local runs cover the askpass path.
      return;
    }
    const workspace = await mkdtemp(join(tmpdir(), "clawql-prov-https-"));
    cleanups.push(workspace);
    const binding = normalizeRepositoryInput(
      { fullName: "danielsmithdevelopment/ClawQL", ref: "main" },
      { env: { ...process.env, GITHUB_TOKEN: token } }
    );
    expect(binding?.cloneUrl).toBe("https://github.com/danielsmithdevelopment/ClawQL.git");
    const provisioned = await Effect.runPromise(
      provisionAgentChatWorkspaceEffect({
        workspace,
        repository: binding!,
        env: { ...process.env, GITHUB_TOKEN: token },
      })
    );
    expect(provisioned.headSha).toBeTruthy();

    // Assert the *stored* remote — `git remote -v` can rewrite via host
    // `url.*.insteadOf` (Cursor managed auth) and is not proof of disk state.
    const { readFile: rf, readdir, stat } = await import("node:fs/promises");
    const gitConfig = await rf(join(workspace, ".git/config"), "utf8");
    expect(gitConfig).toMatch(
      /url\s*=\s*https:\/\/github\.com\/danielsmithdevelopment\/ClawQL\.git/
    );
    expect(gitConfig).not.toMatch(/x-access-token/);
    expect(gitConfig).not.toContain(token.slice(0, 12));

    const localRemote = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        "git",
        ["-C", workspace, "config", "--local", "--get", "remote.origin.url"],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_SYSTEM: "/dev/null",
          },
        }
      );
      let out = "";
      child.stdout?.on("data", (chunk) => {
        out += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve(out.trim()) : reject(new Error(`git config failed (${code})`))
      );
    });
    expect(localRemote).toBe("https://github.com/danielsmithdevelopment/ClawQL.git");

    // Walk the session leaf — askpass must not have left the token on disk.
    const hits: string[] = [];
    const prefix = token.slice(0, 12);
    async function walk(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules") continue;
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const info = await stat(full);
        if (info.size > 2_000_000) continue;
        try {
          const text = await rf(full, "utf8");
          if (text.includes(prefix)) hits.push(full);
        } catch {
          // binary
        }
      }
    }
    await walk(workspace);
    expect(hits, `token prefix leaked into: ${hits.join(", ")}`).toEqual([]);
  }, 120_000);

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
