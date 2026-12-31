/**
 * T43: private notes stay hidden from other members, older keys, and other orgs.
 */
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readState } from "../../scripts/testing/postgres-state/state-store.mjs";
import { Effect } from "effect";
import { resolveContainedOrgHomeEffect, runWithMcpRequestContext } from "clawql-core";
import {
  handleMemoryEditToolInput,
  handleMemoryIngestToolInput,
  handleMemoryRecallToolInput,
  handleReadAroundToolInput,
} from "clawql-memory/plugin";
import { searchVaultNotesForMcp } from "clawql-memory/recall/search-notes";
import { changeNoteVisibilityEffect } from "clawql-memory/visibility/change-visibility";

const TOKEN = "t43-private-unique-token-aaa";
const ORG_NOTE = "t43-org-visible-token-bbb";

type ToolOut = { content: { type: string; text: string }[] };

function parseToolJson(out: ToolOut): Record<string, unknown> {
  return JSON.parse(out.content[0]!.text) as Record<string, unknown>;
}

function recallHits(recall: Record<string, unknown>): { path?: string; snippet?: string }[] {
  const results = (recall.results as { path?: string; snippet?: string }[] | undefined) ?? [];
  const hits = (recall.hits as { path?: string; snippet?: string }[] | undefined) ?? [];
  return [...results, ...hits];
}

function recallLeaked(recall: Record<string, unknown>, token: string): boolean {
  return recallHits(recall).some((hit) => (hit.snippet ?? "").includes(token));
}

describe("note visibility isolation (T43)", () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;

  beforeEach(async () => {
    for (const key of [
      "CLAWQL_MANAGED_MULTI_TENANT",
      "CLAWQL_HOME",
      "CLAWQL_OBSIDIAN_VAULT_PATH",
      "CLAWQL_MEMORY_DB",
      "CLAWQL_WORM_ENABLED",
    ]) {
      saved[key] = process.env[key];
    }
    dir = await mkdtemp(join(tmpdir(), "t43-vis-"));
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_HOME = dir;
    process.env.CLAWQL_MEMORY_DB = "0";
    process.env.CLAWQL_WORM_ENABLED = "0";
    delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    process.env.CLAWQL_ONTOLOGY_DB = "0";
    process.env.CLAWQL_MEMORY_INDEX_PAGE = "0";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function vaultFor(orgId: string): Promise<string> {
    const home = await Effect.runPromise(resolveContainedOrgHomeEffect({ home: dir, orgId }));
    await mkdir(join(home, "Memory"), { recursive: true });
    return home;
  }

  it("hides member A's private note from member B on every read path", async () => {
    await vaultFor("org-a");
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "user-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Secret plan",
        insights: TOKEN,
        visibility: "private",
      })
    );
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "user-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Company handbook",
        insights: ORG_NOTE,
        visibility: "org",
      })
    );

    const asB = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-b" },
      async () => {
        const recall = parseToolJson(
          await handleMemoryRecallToolInput({
            query: TOKEN,
            limit: 50,
            minScore: 0.01,
            sources: ["vault"],
          })
        );
        const around = parseToolJson(
          await handleReadAroundToolInput({ path: "Memory/secret-plan.md" })
        );
        const edit = parseToolJson(
          await handleMemoryEditToolInput({
            path: "Memory/secret-plan.md",
            old_string: TOKEN,
            new_string: "leaked",
          })
        );
        const search = await searchVaultNotesForMcp({ query: TOKEN, limit: 10 });
        return { recall, around, edit, search };
      }
    );

    expect(recallLeaked(asB.recall, TOKEN)).toBe(false);
    expect(recallHits(asB.recall).some((hit) => (hit.path ?? "").includes("secret-plan"))).toBe(
      false
    );
    expect(asB.around.ok).toBe(false);
    expect(JSON.stringify(asB.around)).not.toContain(TOKEN);
    expect(asB.edit.ok).toBe(false);
    expect(asB.search.notes.some((n) => n.snippet.includes(TOKEN))).toBe(false);
    expect(asB.search.notes.some((n) => n.path.includes("secret-plan"))).toBe(false);
    expect(JSON.stringify(asB.search)).not.toContain(TOKEN);
    expect(JSON.stringify(asB.search)).not.toContain("Secret plan");

    const asA = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-a" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: TOKEN,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(asA, TOKEN)).toBe(true);
  });

  it("lets an older key see company notes only, and A's key see A's private note", async () => {
    await vaultFor("org-a");
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "user-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Secret plan",
        insights: TOKEN,
        visibility: "private",
      })
    );
    await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Company handbook",
        insights: ORG_NOTE,
      })
    );

    const oldKey = await runWithMcpRequestContext({ orgId: "org-a" }, async () =>
      parseToolJson(
        await handleMemoryRecallToolInput({
          query: TOKEN,
          limit: 10,
          minScore: 0.01,
          sources: ["vault"],
        })
      )
    );
    expect(recallLeaked(oldKey, TOKEN)).toBe(false);

    const oldKeyOrg = await runWithMcpRequestContext({ orgId: "org-a" }, async () =>
      parseToolJson(
        await handleMemoryRecallToolInput({
          query: ORG_NOTE,
          limit: 10,
          minScore: 0.01,
          sources: ["vault"],
        })
      )
    );
    expect(recallLeaked(oldKeyOrg, ORG_NOTE)).toBe(true);

    const aKey = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-a" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: TOKEN,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(aKey, TOKEN)).toBe(true);
  });

  it("applies a visibility change on the next request and refuses an unreadable setting", async () => {
    const vault = await vaultFor("org-a");
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "user-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Secret plan",
        insights: TOKEN,
        visibility: "private",
      })
    );

    await Effect.runPromise(
      changeNoteVisibilityEffect({
        vault,
        path: "Memory/secret-plan.md",
        requesterUserId: "user-a",
        visibility: "org",
      })
    );

    const after = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-b" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: TOKEN,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(after, TOKEN)).toBe(true);

    const path = join(vault, "Memory", "secret-plan.md");
    const raw = await readFile(path, "utf8");
    await writeFile(path, raw.replace(/visibility:\s*"[^"]+"/, 'visibility: "nope"'), "utf8");

    const broken = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-a" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: TOKEN,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(broken, TOKEN)).toBe(false);
  });

  it("does not cross orgs that share a user id, and keeps existing notes visible", async () => {
    const vaultA = await vaultFor("org-a");
    await writeFile(
      join(vaultA, "Memory", "legacy.md"),
      `---\ntitle: "Legacy"\n---\n# Legacy\n\n${ORG_NOTE}\n`,
      "utf8"
    );
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "same-user" }, () =>
      handleMemoryIngestToolInput({
        title: "Secret plan",
        insights: TOKEN,
        visibility: "private",
      })
    );

    await vaultFor("org-b");
    const asB = await runWithMcpRequestContext(
      { orgId: "org-b", ownerUserId: "same-user" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: TOKEN,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(asB, TOKEN)).toBe(false);

    await vaultFor("org-a");
    const legacy = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-b" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: ORG_NOTE,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(legacy, ORG_NOTE)).toBe(true);
  });

  it("hides a private note with Windows line endings or a missing closing header", async () => {
    const vault = await vaultFor("org-a");
    await writeFile(
      join(vault, "Memory", "windows-secret.md"),
      `---\r\ntitle: "Windows secret"\r\nownerUserId: "user-a"\r\nvisibility: "private"\r\n---\r\n# Windows secret\r\n\r\n${TOKEN}-win\r\n`,
      "utf8"
    );
    await writeFile(
      join(vault, "Memory", "open-header.md"),
      `---\ntitle: "Open header"\nownerUserId: "user-a"\nvisibility: "private"\n# Open header\n\n${TOKEN}-open\n`,
      "utf8"
    );

    const asB = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-b" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: TOKEN,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(asB, `${TOKEN}-win`)).toBe(false);
    expect(recallLeaked(asB, `${TOKEN}-open`)).toBe(false);

    const asAWin = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-a" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: `${TOKEN}-win`,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(asAWin, `${TOKEN}-win`)).toBe(true);

    const asAOpen = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-a" },
      async () =>
        parseToolJson(
          await handleMemoryRecallToolInput({
            query: `${TOKEN}-open`,
            limit: 10,
            minScore: 0.01,
            sources: ["vault"],
          })
        )
    );
    expect(recallLeaked(asAOpen, `${TOKEN}-open`)).toBe(false);
  });

  it("refuses a member changing a company note with no owner, and lets an admin do it", async () => {
    const vault = await vaultFor("org-a");
    await writeFile(
      join(vault, "Memory", "legacy.md"),
      `---\ntitle: "Legacy"\n---\n# Legacy\n\n${ORG_NOTE}\n`,
      "utf8"
    );
    await expect(
      Effect.runPromise(
        changeNoteVisibilityEffect({
          vault,
          path: "Memory/legacy.md",
          requesterUserId: "user-b",
          visibility: "private",
        })
      )
    ).rejects.toThrow(/admin_required/);

    await Effect.runPromise(
      changeNoteVisibilityEffect({
        vault,
        path: "Memory/legacy.md",
        requesterUserId: "admin-a",
        visibility: "private",
        requesterIsAdmin: true,
      })
    );
    const raw = await readFile(join(vault, "Memory", "legacy.md"), "utf8");
    expect(raw).toContain('visibility: "private"');
    expect(raw).toContain('ownerUserId: "admin-a"');
  });

  it("saves a chat note under a new file when the title already exists", async () => {
    const vault = await vaultFor("org-a");
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "user-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Company handbook",
        insights: ORG_NOTE,
        visibility: "org",
      })
    );
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "user-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Secret plan",
        insights: TOKEN,
        visibility: "private",
      })
    );

    const chatSave = await runWithMcpRequestContext(
      {
        orgId: "org-a",
        ownerUserId: "user-b",
        tokenUse: "agent-chat-turn",
        sessionId: "acs_chat_save",
      },
      async () =>
        parseToolJson(
          await handleMemoryIngestToolInput({
            title: "Company handbook",
            insights: "chat-private-handbook-copy",
          })
        )
    );
    expect(chatSave.ok).toBe(true);
    expect(String(chatSave.path)).not.toBe("Memory/company-handbook.md");
    const company = await readFile(join(vault, "Memory", "company-handbook.md"), "utf8");
    expect(company).not.toContain("chat-private-handbook-copy");
    const created = await readFile(join(vault, String(chatSave.path)), "utf8");
    expect(created).toContain('visibility: "private"');
    expect(created).toContain("chat-private-handbook-copy");

    const otherPrivate = await runWithMcpRequestContext(
      { orgId: "org-a", ownerUserId: "user-b" },
      async () =>
        parseToolJson(
          await handleMemoryIngestToolInput({
            title: "Secret plan",
            insights: "user-b-secret-plan",
            visibility: "private",
          })
        )
    );
    expect(otherPrivate.ok).toBe(true);
    expect(String(otherPrivate.error ?? "")).not.toMatch(/Note not found/);
    expect(String(otherPrivate.path)).not.toBe("Memory/secret-plan.md");
  });

  it("marks a chat thread only for private notes that recall actually returned", async () => {
    const vault = await vaultFor("org-a");
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "user-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Secret plan",
        insights: TOKEN,
        visibility: "private",
      })
    );
    await runWithMcpRequestContext({ orgId: "org-a", ownerUserId: "user-a" }, () =>
      handleMemoryIngestToolInput({
        title: "Other secret",
        insights: "t43-other-private-token-ccc",
        visibility: "private",
      })
    );

    await runWithMcpRequestContext(
      {
        orgId: "org-a",
        ownerUserId: "user-a",
        tokenUse: "agent-chat-turn",
        sessionId: "acs_warm",
      },
      async () => {
        await handleMemoryRecallToolInput({
          query: TOKEN,
          limit: 1,
          minScore: 0.01,
          sources: ["vault"],
        });
        return handleMemoryRecallToolInput({
          query: TOKEN,
          limit: 1,
          minScore: 0.01,
          sources: ["vault"],
        });
      }
    );

    const marks = await readState<{ sessions?: Record<string, { usedPrivateNote?: boolean }> }>(
      join(vault, "Dashboard", "agent-chat-private-threads.json")
    );
    expect(marks.sessions?.acs_warm?.usedPrivateNote).toBe(true);
  });
});
