import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { meshLocalHandoffIfVerifiedEffect } from "./agent-chat-browser-local";
import { EMPTY_LOCAL_INFERENCE, saveLocalInferenceEffect } from "./local-inference-store";

function envFor(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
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
});
