import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { consumeLocalInferenceMeshEffect } from "./local-inference";
import {
  loadLocalInferenceEffect,
  resolveLocalInferencePathEffect,
  saveLocalInferenceEffect,
  EMPTY_LOCAL_INFERENCE,
} from "./local-inference-store";
import { localInferenceTelemetryEnabled } from "./local-inference-telemetry";
import { applyLocalInferenceVerifyReportEffect } from "./local-inference-verify";
import {
  assertLocalHttpUrl,
  probeLocalModelProviderEffect,
  resolveLocalChatBaseUrlEffect,
} from "./agent-chat-local";
import { createServer } from "node:http";

function envFor(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONSOLE_SURFACE: "managed",
    ...extra,
  };
}

describe("local inference store and verify", () => {
  it("does not write the tailnet auth key to Dashboard/local-inference.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-key-"));
    const env = envFor(home);
    const authKey = "tskey-auth-k-secret-do-not-store";
    const refused = await Effect.runPromiseExit(
      consumeLocalInferenceMeshEffect({
        orgId: "org_local",
        authKey,
        controlPlane: "tailscale",
        certTier: "own-domain",
        hostHeader: "cloud.ontologiql.com",
        env,
      })
    );
    expect(refused._tag).toBe("Failure");
    await Effect.runPromise(
      consumeLocalInferenceMeshEffect({
        orgId: "org_local",
        authKey: "",
        controlPlane: "tailscale",
        certTier: "own-domain",
        hostHeader: "cloud.ontologiql.com",
        env,
      })
    );
    const path = await Effect.runPromise(
      resolveLocalInferencePathEffect({ orgId: "org_local", env })
    );
    const raw = existsSync(path) ? readFileSync(path, "utf8") : "";
    expect(raw).not.toContain(authKey);
    expect(raw).not.toMatch(/authKey|auth_key|tskey-auth/i);
    const stored = await Effect.runPromise(loadLocalInferenceEffect({ orgId: "org_local", env }));
    expect(stored.meshControlPlane).toBe("tailscale");
    expect(stored.certTier).toBe("own-domain");
    expect(JSON.stringify(stored)).not.toContain(authKey);
  });

  it("advances verify only with a successful completion payload", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-verify-"));
    const env = envFor(home);
    await Effect.runPromise(
      saveLocalInferenceEffect({
        orgId: "org_local",
        env,
        next: {
          ...EMPTY_LOCAL_INFERENCE,
          httpsUrl: "https://gpu-box.tailnet.ts.net",
          nodeName: "gpu-box",
          certTier: "own-domain",
          registeredAt: new Date().toISOString(),
          stepsCompleted: ["register"],
        },
      })
    );

    const healthOnly = await Effect.runPromise(
      applyLocalInferenceVerifyReportEffect({
        orgId: "org_local",
        env,
        report: {
          healthOk: true,
          healthStatus: 200,
          completionOk: false,
          completionChars: 0,
          completionTimedOut: false,
          browserError: null,
          mixedContent: false,
          corsBlocked: false,
          endpointIsHttp: false,
          pageIsHttps: true,
          reporter: "desktop",
          tlsOrDnsFailed: false,
        },
      })
    );
    expect(healthOnly.advanced).toBe(false);
    expect(healthOnly.stored.stepsCompleted).not.toContain("verify");
    expect(healthOnly.stored.lastVerify?.status).toBe("failed");
    expect(healthOnly.diagnosis?.step).toBe("Verify");
    expect(healthOnly.diagnosis?.remedy.length).toBeGreaterThan(10);

    const ok = await Effect.runPromise(
      applyLocalInferenceVerifyReportEffect({
        orgId: "org_local",
        env,
        report: {
          healthOk: true,
          healthStatus: 200,
          completionOk: true,
          completionChars: 4,
          completionTimedOut: false,
          browserError: null,
          mixedContent: false,
          corsBlocked: false,
          endpointIsHttp: false,
          pageIsHttps: true,
          reporter: "desktop",
          tlsOrDnsFailed: false,
        },
      })
    );
    expect(ok.advanced).toBe(true);
    expect(ok.stored.stepsCompleted).toContain("verify");
    expect(ok.stored.lastVerify?.status).toBe("ok");
    expect(ok.stored.lastVerify?.detail).toMatch(/provisional/i);
    expect(ok.stored.lastVerify?.attestation).toBe(true);

    const phone = await Effect.runPromise(
      applyLocalInferenceVerifyReportEffect({
        orgId: "org_local",
        env,
        report: {
          healthOk: true,
          healthStatus: 200,
          completionOk: true,
          completionChars: 4,
          completionTimedOut: false,
          browserError: null,
          mixedContent: false,
          corsBlocked: false,
          endpointIsHttp: false,
          pageIsHttps: true,
          reporter: "phone",
          tlsOrDnsFailed: false,
        },
      })
    );
    expect(phone.advanced).toBe(true);
    expect(phone.stored.stepsCompleted).toContain("phone-verify");
    expect(phone.stored.phoneVerify?.status).toBe("ok");
    expect(phone.stored.phoneVerify?.detail).toMatch(/attestation/i);
  });

  it("gates funnel telemetry to the hosted console", async () => {
    expect(localInferenceTelemetryEnabled({ CLAWQL_CONSOLE_SURFACE: "managed" })).toBe(true);
    expect(localInferenceTelemetryEnabled({ CLAWQL_CONSOLE_SURFACE: "self-hosted" })).toBe(false);
    expect(localInferenceTelemetryEnabled({})).toBe(false);
    expect(
      localInferenceTelemetryEnabled({
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_TELEMETRY_DISABLED: "1",
      })
    ).toBe(false);

    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-tel-"));
    const selfHosted = envFor(home, {
      CLAWQL_CONSOLE_SURFACE: "self-hosted",
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    });
    await Effect.runPromise(
      consumeLocalInferenceMeshEffect({
        orgId: "org_local",
        authKey: "tskey-auth-k-not-persisted",
        controlPlane: "headscale",
        certTier: "airgap",
        loginServer: "https://headscale.example.test",
        hostHeader: "console.example.test",
        env: selfHosted,
      })
    );
    const funnel = join(home, "orgs", "org_local", "Dashboard", "local-inference-funnel.jsonl");
    expect(existsSync(funnel)).toBe(false);
  });
});

describe("agent chat local URL with registered endpoint", () => {
  it("still refuses a remote http URL when nothing is registered", () => {
    expect(() => assertLocalHttpUrl("http://192.168.0.9:11434")).toThrow(/this machine|registered/);
  });

  it("probes a loopback server the same way as before", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-probe-"));
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    try {
      const provider = await Effect.runPromise(
        probeLocalModelProviderEffect(
          envFor(home, {
            CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
          }),
          "org_local"
        )
      );
      expect(provider.available).toBe(true);
      expect(provider.models).toContain("qwen2.5:0.5b");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("uses the registered HTTPS URL for probe/complete resolution when present", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-local-inf-complete-"));
    const env = envFor(home, {
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: "http://127.0.0.1:11434",
    });
    await Effect.runPromise(
      saveLocalInferenceEffect({
        orgId: "org_local",
        env,
        next: {
          ...EMPTY_LOCAL_INFERENCE,
          httpsUrl: "https://gpu-box.tailnet.ts.net",
          nodeName: "gpu-box",
          certTier: "internal-acme",
          registeredAt: new Date().toISOString(),
        },
      })
    );
    const resolved = await Effect.runPromise(
      resolveLocalChatBaseUrlEffect({ env, orgId: "org_local" })
    );
    expect(resolved.base).toBe("https://gpu-box.tailnet.ts.net");
    expect(resolved.registeredHttpsUrl).toBe("https://gpu-box.tailnet.ts.net");
  });
});
