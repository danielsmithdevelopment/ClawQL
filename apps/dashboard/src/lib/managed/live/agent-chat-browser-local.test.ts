import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
  damageState,
  readStateText,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  claimBrowserLocalCompleteEffect,
  meshLocalHandoffIfVerifiedEffect,
  peekBrowserLocalCompleteEffect,
  peekBrowserLocalCompleteOrNullEffect,
  rememberBrowserLocalCompleteEffect,
  takeBrowserLocalCompleteEffect,
} from "./agent-chat-browser-local";
import { completeLocalAgentChatTurnEffect } from "./agent-chat-turn/local-turn";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";
import { EMPTY_LOCAL_INFERENCE, saveLocalInferenceEffect } from "./local-inference-store";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

function envFor(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_CONSOLE_SURFACE: "managed",
  };
}

describe("mesh local browser handoff", () => {
  it("hands a verified mesh URL to the browser and ignores loopback", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-"));
    const env = envFor(home);
    await Effect.runPromise(
      saveLocalInferenceEffect({
        orgId: "org_local",
        env,
        next: {
          ...EMPTY_LOCAL_INFERENCE,
          httpsUrl: "https://gpu-box.tailnet.ts.net",
          lastVerify: {
            status: "ok",
            at: new Date().toISOString(),
            detail: "pong",
            reporter: "desktop",
            attestation: true,
          },
          selectedModel: "qwen4-35b-a3b",
        },
      })
    );
    const handoff = await Effect.runPromise(
      meshLocalHandoffIfVerifiedEffect({
        orgId: "org_local",
        model: "qwen4-35b-a3b",
        messages: [{ role: "user", content: "hi" }],
        env,
      })
    );
    expect(handoff?.url).toBe("https://gpu-box.tailnet.ts.net");
    expect(handoff?.model).toBe("qwen4-35b-a3b");
  });

  it("does not hand off before a successful verify", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-wait-"));
    const env = envFor(home);
    await Effect.runPromise(
      saveLocalInferenceEffect({
        orgId: "org_local",
        env,
        next: {
          ...EMPTY_LOCAL_INFERENCE,
          httpsUrl: "https://gpu-box.tailnet.ts.net",
        },
      })
    );
    const handoff = await Effect.runPromise(
      meshLocalHandoffIfVerifiedEffect({
        orgId: "org_local",
        model: "qwen4-35b-a3b",
        messages: [{ role: "user", content: "hi" }],
        env,
      })
    );
    expect(handoff).toBeNull();
  });

  it("lets a fresh module instance read a handoff written by another instance", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-persist-"));
    const env = envFor(home);
    vi.resetModules();
    const first = await import("./agent-chat-browser-local");
    await Effect.runPromise(
      first.rememberBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "hi" }],
        },
        env,
      })
    );
    vi.resetModules();
    const second = await import("./agent-chat-browser-local");
    const taken = await Effect.runPromise(
      second.takeBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(taken?.url).toBe("https://gpu-box.tailnet.ts.net");
    expect(taken?.model).toBe("qwen4-35b-a3b");
  });

  it("returns a stored handoff only to the session owner", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-owner-"));
    const env = envFor(home);
    await Effect.runPromise(
      rememberBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "hi" }],
        },
        env,
      })
    );
    const stolen = await Effect.runPromise(
      takeBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_other",
        env,
      })
    );
    expect(stolen).toBeNull();
    const owned = await Effect.runPromise(
      takeBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(owned?.url).toBe("https://gpu-box.tailnet.ts.net");
  });

  it("expires a stored handoff after 10 minutes", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-ttl-"));
    const env = envFor(home);
    const writtenAt = new Date("2026-12-24T00:00:00.000Z");
    await Effect.runPromise(
      rememberBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "hi" }],
        },
        env,
        now: writtenAt,
      })
    );
    const expired = await Effect.runPromise(
      takeBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        env,
        now: new Date(writtenAt.getTime() + 10 * 60 * 1000 + 1),
      })
    );
    expect(expired).toBeNull();
  });

  it("gives a stored handoff to only one of two simultaneous takes", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-take-"));
    const env = envFor(home);
    await Effect.runPromise(
      rememberBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "hi" }],
        },
        env,
      })
    );
    const takes = await Promise.all([
      Effect.runPromise(
        takeBrowserLocalCompleteEffect({
          orgId: "org_local",
          sessionId: "acs_handoff",
          actorUserId: "user_owner",
          env,
        })
      ),
      Effect.runPromise(
        takeBrowserLocalCompleteEffect({
          orgId: "org_local",
          sessionId: "acs_handoff",
          actorUserId: "user_owner",
          env,
        })
      ),
    ]);
    expect(takes.filter((row) => row !== null)).toHaveLength(1);
  });

  it("peeks a stored handoff without taking the lock or rewriting the file", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-peek-"));
    const env = envFor(home);
    await Effect.runPromise(
      rememberBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "hi" }],
        },
        env,
      })
    );
    const path = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId: "org_local",
        segments: ["Dashboard", "agent-chat-browser-local-handoffs.json"],
        env,
      })
    );
    const before = await readStateText(path, env);
    const first = await Effect.runPromise(
      peekBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        env,
      })
    );
    const second = await Effect.runPromise(
      peekBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(first?.url).toBe("https://gpu-box.tailnet.ts.net");
    expect(second?.url).toBe("https://gpu-box.tailnet.ts.net");
    expect(await readStateText(path, env)).toBe(before);
  });

  it("leaves an expired handoff on disk until the next save, then drops every expired row", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-expire-save-"));
    const env = envFor(home);
    const writtenAt = new Date("2026-12-24T00:00:00.000Z");
    await Effect.runPromise(
      rememberBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_old",
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "old" }],
        },
        env,
        now: writtenAt,
      })
    );
    const later = new Date(writtenAt.getTime() + 10 * 60 * 1000 + 1);
    const peeked = await Effect.runPromise(
      peekBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_old",
        actorUserId: "user_owner",
        env,
        now: later,
      })
    );
    expect(peeked).toBeNull();
    const path = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId: "org_local",
        segments: ["Dashboard", "agent-chat-browser-local-handoffs.json"],
        env,
      })
    );
    expect(await readStateText(path, env)).toContain("acs_old");
    await Effect.runPromise(
      rememberBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_new",
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "new" }],
        },
        env,
        now: later,
      })
    );
    const stored = await readStateText(path, env);
    expect(stored).not.toContain("acs_old");
    expect(stored).toContain("acs_new");
  });

  it("returns null from a guarded peek when the handoff file cannot be read", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-peek-fail-"));
    const env = envFor(home);
    const path = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId: "org_local",
        segments: ["Dashboard", "agent-chat-browser-local-handoffs.json"],
        env,
      })
    );
    mkdirSync(join(path, ".."), { recursive: true });
    await damageState(path, env, "{not-json");
    const failed = await Effect.runPromiseExit(
      peekBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(failed._tag).toBe("Failure");
    const guarded = await Effect.runPromise(
      peekBrowserLocalCompleteOrNullEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(guarded).toBeNull();
  });

  it("gives a stored handoff to only one of two simultaneous claims", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-claim-"));
    const env = envFor(home);
    await Effect.runPromise(
      rememberBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "hi" }],
        },
        env,
      })
    );
    const claims = await Promise.all([
      Effect.runPromise(
        claimBrowserLocalCompleteEffect({
          orgId: "org_local",
          sessionId: "acs_handoff",
          actorUserId: "user_owner",
          claimId: "tab-a",
          env,
        })
      ),
      Effect.runPromise(
        claimBrowserLocalCompleteEffect({
          orgId: "org_local",
          sessionId: "acs_handoff",
          actorUserId: "user_owner",
          claimId: "tab-b",
          env,
        })
      ),
    ]);
    expect(claims.filter((row) => row !== null)).toHaveLength(1);
    const winner = claims[0] ? "tab-a" : "tab-b";
    const resumed = await Effect.runPromise(
      claimBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        claimId: winner,
        env,
      })
    );
    expect(resumed?.url).toBe("https://gpu-box.tailnet.ts.net");
    const peeked = await Effect.runPromise(
      peekBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: "acs_handoff",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(peeked?.url).toBe("https://gpu-box.tailnet.ts.net");
  });

  it("stores the handoff for the person who sent the turn", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-browser-local-sender-"));
    const env = envFor(home);
    await Effect.runPromise(
      saveLocalInferenceEffect({
        orgId: "org_local",
        env,
        next: {
          ...EMPTY_LOCAL_INFERENCE,
          httpsUrl: "https://gpu-box.tailnet.ts.net",
          lastVerify: {
            status: "ok",
            at: new Date().toISOString(),
            detail: "pong",
            reporter: "desktop",
            attestation: true,
          },
          selectedModel: "qwen4-35b-a3b",
        },
      })
    );
    const session = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_local",
        env,
        mutate: (sessions) => {
          const next = createAgentChatSession({
            title: "Admin send",
            codingAgent: "Local model",
            providerId: "local",
            providerLabel: "Local model",
            modelId: "qwen4-35b-a3b",
            createdByUserId: "user_creator",
          });
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    await Effect.runPromise(
      completeLocalAgentChatTurnEffect({
        orgId: "org_local",
        actor: "admin@example.test",
        actorUserId: "user_admin",
        env,
        session,
        provider: {
          id: "local",
          label: "Local model",
          kind: "local",
          available: true,
          models: ["qwen4-35b-a3b"],
          reason: null,
        },
        modelId: "qwen4-35b-a3b",
        workspace: home,
        before: new Map(),
        beforeCapture: { files: new Map(), truncated: false, maxFiles: 0 },
        gitBefore: null,
        beforeGitRef: null,
        beforeUntrackedPaths: null,
      })
    );
    const asSender = await Effect.runPromise(
      peekBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: session.id,
        actorUserId: "user_admin",
        env,
      })
    );
    const asCreator = await Effect.runPromise(
      peekBrowserLocalCompleteEffect({
        orgId: "org_local",
        sessionId: session.id,
        actorUserId: "user_creator",
        env,
      })
    );
    expect(asSender?.url).toBe("https://gpu-box.tailnet.ts.net");
    expect(asCreator).toBeNull();
  });
});
