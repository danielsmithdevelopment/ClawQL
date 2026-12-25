import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
  meshLocalHandoffIfVerifiedEffect,
  rememberBrowserLocalCompleteEffect,
  takeBrowserLocalCompleteEffect,
} from "./agent-chat-browser-local";
import { EMPTY_LOCAL_INFERENCE, saveLocalInferenceEffect } from "./local-inference-store";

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
});
