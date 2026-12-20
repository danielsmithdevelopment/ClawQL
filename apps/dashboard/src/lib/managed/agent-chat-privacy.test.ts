import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const FILES = [
  "lib/managed/live/agent-chat-inventory.ts",
  "lib/managed/live/agent-chat-acp-hatch.ts",
  "lib/managed/live/agent-chat-local.ts",
  "lib/managed/live/agent-chat-pi.ts",
  "lib/managed/live/agent-chat-models.ts",
  "lib/managed/live/agent-chat-runtime.ts",
  "lib/managed/live/agent-chat-workspace.ts",
  "lib/managed/live/agent-chat-workspace-invariant.ts",
  "lib/managed/live/agent-chat-pr.ts",
  "lib/managed/live/agent-chat-revert.ts",
  "lib/managed/live/agent-chat-diff-modes.ts",
  "lib/managed/live/agent-chat-provision.ts",
  "lib/managed/live/agent-chat-git-checkpoint.ts",
  "lib/managed/agent-chat-diff-view.ts",
  "lib/managed/live/agent-chat-permissions.ts",
  "lib/managed/live/agent-chat-turn.ts",
  "lib/managed/live/agent-chat-automations.ts",
  "lib/managed/live/agent-chat-governance.ts",
  "lib/managed/agent-chat-governance-view.ts",
  "lib/managed/live/agent-session-journal.ts",
  "lib/managed/live/sessions.ts",
  "components/managed/AgentChatPage.tsx",
  "components/managed/AgentChatSetupPage.tsx",
  "components/managed/AgentChatAutomationsPanel.tsx",
  "app/agent-chat/page.tsx",
  "app/agent-chat/setup/page.tsx",
  "app/api/managed/agent-chat/route.ts",
  "app/api/managed/agent-chat/automations/route.ts",
  "app/api/agent-chat/hooks/[automationId]/route.ts",
];

const FORBIDDEN = [
  /\.credentials\.json/,
  /\.claude\/\.credentials/,
  /t3code/i,
  /pingdotgg/i,
  /Full access/,
  /allow-always/,
];

const ATTRIBUTION_ONLY = new Set(["t3code", "pingdotgg"]);

/** License headers may name an upstream project. The same names stay forbidden elsewhere. */
export function stripAttributionHeaders(source: string): string {
  return source.replace(
    /\/\* BEGIN LICENSE ATTRIBUTION \*\/[\s\S]*?\/\* END LICENSE ATTRIBUTION \*\//g,
    ""
  );
}

describe("cloud agent chat privacy guard", () => {
  it("does not mention credential files, third-party cockpit imports, or Full access", () => {
    for (const rel of FILES) {
      const text = readFileSync(join(root, rel), "utf8");
      const withoutAttribution = stripAttributionHeaders(text);
      for (const pattern of FORBIDDEN) {
        const scanned = ATTRIBUTION_ONLY.has(pattern.source) ? withoutAttribution : text;
        expect(scanned, `${rel} matched ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("allows a project name only inside a license attribution header", () => {
    const header =
      "/* BEGIN LICENSE ATTRIBUTION */\nCopied from t3code at a pinned commit.\n/* END LICENSE ATTRIBUTION */\nexport const ok = true;\n";
    expect(stripAttributionHeaders(header)).not.toMatch(/t3code/i);
    expect(stripAttributionHeaders("import x from 't3code'")).toMatch(/t3code/i);
    expect(header).toMatch(/t3code/i);
  });

  it("defaults Cloud sessions to approval required", () => {
    const journal = readFileSync(join(root, "lib/managed/live/agent-session-journal.ts"), "utf8");
    expect(journal).toContain('permissionPolicy: "approval-required"');
  });

  it("does not stop turns when Agent Chat page effects clean up (Track D4)", () => {
    const page = readFileSync(join(root, "components/managed/AgentChatPage.tsx"), "utf8");
    // Cleanup may cancel fetches; it must not call stopManagedAgentChat.
    const cleanups = [...page.matchAll(/return \(\) => \{([\s\S]*?)\};/g)].map((m) => m[1] ?? "");
    for (const body of cleanups) {
      expect(body).not.toMatch(/stopManagedAgentChat/);
    }
  });

  it("provisions git via askpass and never embeds credentials in clone URLs (E4)", () => {
    const provision = readFileSync(join(root, "lib/managed/live/agent-chat-provision.ts"), "utf8");
    expect(provision).toContain("GIT_ASKPASS");
    expect(provision).toContain("x-access-token");
    expect(provision).toMatch(/isAllowedHttpsCloneUrl/);
    // Must not build https://x-access-token:…@host/… clone URLs.
    expect(provision).not.toMatch(/x-access-token:\$\{/);
    expect(provision).not.toMatch(/https:\/\/.*\$\{token\}/);
    // Refresh must not install askpass — agent-writable local config could redirect it.
    expect(provision).toMatch(/Deliberately no GIT_ASKPASS/);
    expect(provision).toContain("ls-remote");
    expect(provision).toContain("normalizeCloneUrlForCompare");
  });

  it("anchors beforeGitRef so stash-create objects survive gc (L2)", () => {
    const gitCkpt = readFileSync(
      join(root, "lib/managed/live/agent-chat-git-checkpoint.ts"),
      "utf8"
    );
    expect(gitCkpt).toContain("refs/clawql/checkpoints/");
    // Linked worktrees must not share checkpoint anchors in the common store.
    expect(gitCkpt).toContain("refs/worktree/clawql/checkpoints/");
    expect(gitCkpt).toContain("update-ref");
    expect(gitCkpt).toContain("load-bearing");
    expect(gitCkpt).toContain("isLinkedGitWorktree");
    const turn = readFileSync(join(root, "lib/managed/live/agent-chat-turn.ts"), "utf8");
    expect(turn).toContain("anchorGitCheckpointRef");
  });
});
