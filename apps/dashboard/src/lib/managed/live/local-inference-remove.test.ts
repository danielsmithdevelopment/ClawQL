import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { sendAgentChatTurnEffect } from "./agent-chat-turn";
import { createAgentChatSession, mutateAgentChatJournalEffect } from "./agent-session-journal";
import {
  completeLocalChat,
  probeLocalModelProviderEffect,
  resolveLocalChatBaseUrlEffect,
} from "./agent-chat-local";
import { meshLocalHandoffIfVerifiedEffect } from "./agent-chat-browser-local";
import {
  registerLocalInferenceEndpointEffect,
  removeLocalInferenceEndpointEffect,
} from "./local-inference";
import {
  consumeLocalInferencePairingEffect,
  issueLocalInferencePairingEffect,
} from "./local-inference-pairing";
import {
  EMPTY_LOCAL_INFERENCE,
  loadLocalInferenceEffect,
  saveLocalInferenceEffect,
} from "./local-inference-store";

const REMOVED = "The local inference endpoint was removed.";

function envFor(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const surface =
    extra.CLAWQL_CONSOLE_SURFACE ?? extra.NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE ?? "managed";
  return {
    ...process.env,
    ...extra,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONSOLE_SURFACE: surface,
    NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: surface,
    CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET: "test-local-inference-pairing-secret",
  };
}

async function seedRegistered(input: {
  orgId: string;
  env: NodeJS.ProcessEnv;
  httpsUrl?: string;
}): Promise<void> {
  await Effect.runPromise(
    saveLocalInferenceEffect({
      orgId: input.orgId,
      env: input.env,
      next: {
        ...EMPTY_LOCAL_INFERENCE,
        httpsUrl: input.httpsUrl ?? "https://gpu-box.tailnet.ts.net",
        nodeName: "gpu-box",
        certTier: "own-domain",
        registeredAt: new Date().toISOString(),
        lastVerify: {
          status: "ok",
          at: new Date().toISOString(),
          detail: "desktop provisional",
          reporter: "desktop",
          attestation: true,
        },
        pairingIssued: [
          {
            intentId: "intent-open",
            qrJti: "qr-open",
            linkJti: "link-open",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            usedAt: null,
          },
        ],
        stepsCompleted: ["register", "verify"],
      },
    })
  );
}

describe("remove local inference endpoint", () => {
  it("clears the registered address and pairings", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-remove-"));
    const env = envFor(home);
    await seedRegistered({ orgId: "org_local", env });

    const saved = await Effect.runPromise(
      removeLocalInferenceEndpointEffect({
        orgId: "org_local",
        actor: "admin@example.test",
        env,
      })
    );

    expect(saved.httpsUrl).toBeNull();
    expect(saved.pairingIssued).toEqual([]);
    const loaded = await Effect.runPromise(loadLocalInferenceEffect({ orgId: "org_local", env }));
    expect(loaded.httpsUrl).toBeNull();
    expect(loaded.pairingIssued).toEqual([]);
  });

  it("refuses a pairing token after the endpoint is removed", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-remove-pair-"));
    const env = envFor(home);
    await seedRegistered({ orgId: "org_local", env });
    const issued = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "https://cloud.ontologiql.com",
        env,
        now: 1_000_000,
      })
    );
    const token = new URL(issued.url).searchParams.get("t");
    expect(token).toBeTruthy();

    await Effect.runPromise(
      removeLocalInferenceEndpointEffect({
        orgId: "org_local",
        actor: "admin@example.test",
        env,
      })
    );

    await expect(
      Effect.runPromise(
        consumeLocalInferencePairingEffect({
          orgId: "org_local",
          token: token!,
          env,
          now: 1_000_000 + 1_000,
        })
      )
    ).rejects.toThrow(/unknown or was rotated out|registered endpoint|removed/i);
  });

  it("does not clear another org's endpoint", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-remove-iso-"));
    const env = envFor(home);
    await seedRegistered({ orgId: "org_a", env, httpsUrl: "https://org-a.tailnet.ts.net" });
    await seedRegistered({ orgId: "org_b", env, httpsUrl: "https://org-b.tailnet.ts.net" });

    await Effect.runPromise(
      removeLocalInferenceEndpointEffect({
        orgId: "org_a",
        actor: "admin@example.test",
        env,
      })
    );

    const orgA = await Effect.runPromise(loadLocalInferenceEffect({ orgId: "org_a", env }));
    const orgB = await Effect.runPromise(loadLocalInferenceEffect({ orgId: "org_b", env }));
    expect(orgA.httpsUrl).toBeNull();
    expect(orgB.httpsUrl).toBe("https://org-b.tailnet.ts.net");
    expect(orgB.pairingIssued.length).toBe(1);
  });

  it("fails the next local resolve, probe, handoff, and completion with the removed message", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-remove-turn-"));
    const env = envFor(home, {
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: "http://127.0.0.1:11434",
    });
    await seedRegistered({ orgId: "org_local", env });
    await Effect.runPromise(
      removeLocalInferenceEndpointEffect({
        orgId: "org_local",
        actor: "admin@example.test",
        env,
      })
    );

    await expect(
      Effect.runPromise(resolveLocalChatBaseUrlEffect({ env, orgId: "org_local" }))
    ).rejects.toThrow(REMOVED);

    const provider = await Effect.runPromise(probeLocalModelProviderEffect(env, "org_local"));
    expect(provider.available).toBe(false);
    expect(provider.reason).toBe(REMOVED);

    await expect(
      Effect.runPromise(
        meshLocalHandoffIfVerifiedEffect({
          orgId: "org_local",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "hi" }],
          env,
        })
      )
    ).rejects.toThrow(REMOVED);

    await expect(
      completeLocalChat({
        model: "qwen4-35b-a3b",
        messages: [{ role: "user", content: "hi" }],
        env,
        orgId: "org_local",
      })
    ).rejects.toThrow(REMOVED);
  });

  it("says the endpoint was removed on the next local Agent Chat turn", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-remove-chat-"));
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ message: { role: "assistant", content: "pong from local model" } })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = envFor(home, {
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
      CLAWQL_E2E_HARNESS: "1",
      NODE_ENV: "test",
    });
    process.env.CLAWQL_E2E_HARNESS = "1";
    try {
      await seedRegistered({ orgId: "org_live", env });
      await Effect.runPromise(
        removeLocalInferenceEndpointEffect({
          orgId: "org_live",
          actor: "admin@example.test",
          env,
        })
      );
      const created = createAgentChatSession({
        title: "Local after remove",
        codingAgent: null,
        providerId: "local",
        providerLabel: "Local model",
        modelId: "qwen2.5:0.5b",
        createdByUserId: "user_local_removed",
      });
      await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: "org_live",
          env,
          mutate: (sessions) => ({
            sessions: [created, ...sessions],
            result: created,
          }),
        })
      );
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping",
          sessionId: created.id,
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          actorUserId: "user_local_removed",
          env,
        })
      );
      expect(session.status).toBe("blocked");
      expect(session.reason).toBe(REMOVED);
      expect(session.messages.some((message) => message.text === REMOVED)).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("on self-hosted console returns to the default local address after remove", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-remove-selfhost-"));
    const env = envFor(home, {
      CLAWQL_CONSOLE_SURFACE: "self-hosted",
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: "http://127.0.0.1:11434",
    });
    await seedRegistered({ orgId: "org_local", env });
    await Effect.runPromise(
      removeLocalInferenceEndpointEffect({
        orgId: "org_local",
        actor: "admin@example.test",
        env,
      })
    );
    const resolved = await Effect.runPromise(
      resolveLocalChatBaseUrlEffect({ env, orgId: "org_local" })
    );
    expect(resolved.registeredHttpsUrl).toBeNull();
    expect(resolved.base).toBe(env.CLAWQL_AGENT_CHAT_LOCAL_BASE_URL ?? "http://127.0.0.1:11434");
    const provider = await Effect.runPromise(probeLocalModelProviderEffect(env, "org_local"));
    expect(provider.reason).not.toBe(REMOVED);
  });

  it("lets a later register restore local turns", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-remove-reregister-"));
    const env = envFor(home);
    await seedRegistered({ orgId: "org_local", env });
    await Effect.runPromise(
      removeLocalInferenceEndpointEffect({
        orgId: "org_local",
        actor: "admin@example.test",
        env,
      })
    );
    const restored = await Effect.runPromise(
      registerLocalInferenceEndpointEffect({
        orgId: "org_local",
        httpsUrl: "https://gpu-box.tailnet.ts.net",
        nodeName: "gpu-box",
        env,
      })
    );
    expect(restored.httpsUrl).toBe("https://gpu-box.tailnet.ts.net");
    const resolved = await Effect.runPromise(
      resolveLocalChatBaseUrlEffect({ env, orgId: "org_local" })
    );
    expect(resolved.registeredHttpsUrl).toBe("https://gpu-box.tailnet.ts.net");
  });
});
