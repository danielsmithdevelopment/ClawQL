import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { readStateText } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  consumeLocalInferencePairingEffect,
  issueLocalInferencePairingEffect,
} from "./local-inference-pairing";
import {
  EMPTY_LOCAL_INFERENCE,
  resolveLocalInferencePathEffect,
  saveLocalInferenceEffect,
} from "./local-inference-store";

function envFor(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONSOLE_SURFACE: "managed",
    CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET: "test-local-inference-pairing-secret",
  };
}

async function seedVerified(home: string, env: NodeJS.ProcessEnv) {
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
        lastVerify: {
          status: "ok",
          at: new Date().toISOString(),
          detail: "desktop provisional",
          reporter: "desktop",
          attestation: true,
        },
        stepsCompleted: ["register", "verify"],
      },
    }),
  );
}

describe("local inference pairing", () => {
  const turnSecret = "shared-turn-token-signing-secret-32-bytes";

  it("needs its own secret in hosted mode even when the turn-token secret is set", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-pair-hosted-"));
    const dedicated = { ...envFor(home), CLAWQL_MCP_OAUTH_SIGNING_SECRET: turnSecret };
    await seedVerified(home, dedicated);
    const input = { orgId: "org_local", consoleOrigin: "https://cloud.ontologiql.com" };
    const issued = await Effect.runPromise(
      issueLocalInferencePairingEffect({ ...input, env: dedicated }),
    );
    const token = new URL(issued.url).searchParams.get("t")!;
    const onlyTurnSecret = { ...dedicated, CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET: "" };
    const refusal = /set CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET before showing a QR/;
    await expect(
      Effect.runPromise(issueLocalInferencePairingEffect({ ...input, env: onlyTurnSecret })),
    ).rejects.toThrow(refusal);
    await expect(
      Effect.runPromise(
        consumeLocalInferencePairingEffect({ orgId: "org_local", token, env: onlyTurnSecret }),
      ),
    ).rejects.toThrow(refusal);
    const consumed = await Effect.runPromise(
      consumeLocalInferencePairingEffect({ orgId: "org_local", token, env: dedicated }),
    );
    expect(consumed.httpsUrl).toBe("https://gpu-box.tailnet.ts.net");
  });

  it("keeps the fallback to the MCP OAuth secret when self-hosted", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-pair-self-"));
    const env: NodeJS.ProcessEnv = {
      ...envFor(home),
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_MANAGED_ORG_ID: "",
      NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID: "",
      CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET: "",
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: turnSecret,
    };
    await seedVerified(home, env);
    const issued = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "http://127.0.0.1:3040",
        env,
      }),
    );
    const token = new URL(issued.url).searchParams.get("t")!;
    const consumed = await Effect.runPromise(
      consumeLocalInferencePairingEffect({ orgId: "org_local", token, env }),
    );
    expect(consumed.httpsUrl).toBe("https://gpu-box.tailnet.ts.net");
  });


  it("refuses to mint a QR before the desktop endpoint check passes", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-pair-early-"));
    const env = envFor(home);
    await Effect.runPromise(
      saveLocalInferenceEffect({
        orgId: "org_local",
        env,
        next: {
          ...EMPTY_LOCAL_INFERENCE,
          httpsUrl: "https://gpu-box.tailnet.ts.net",
          nodeName: "gpu-box",
        },
      }),
    );
    await expect(
      Effect.runPromise(
        issueLocalInferencePairingEffect({
          orgId: "org_local",
          consoleOrigin: "https://cloud.ontologiql.com",
          env,
        }),
      ),
    ).rejects.toThrow(/desktop endpoint check/);
  });

  it("issues a short-lived token, consumes it once, and never stores the token", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-pair-ok-"));
    const env = envFor(home);
    await seedVerified(home, env);
    const issued = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "https://cloud.ontologiql.com",
        env,
        now: 1_000_000,
      }),
    );
    expect(issued.url).toMatch(/^https:\/\/cloud\.ontologiql\.com\/local-inference\/pair\?t=/);
    expect(issued.channel).toBe("qr");
    const token = new URL(issued.url).searchParams.get("t");
    expect(token).toBeTruthy();
    const path = await Effect.runPromise(
      resolveLocalInferencePathEffect({ orgId: "org_local", env }),
    );
    expect(await readStateText(path, env)).not.toContain(token!);

    const consumed = await Effect.runPromise(
      consumeLocalInferencePairingEffect({
        orgId: "org_local",
        token: token!,
        env,
        now: 1_000_000 + 1_000,
      }),
    );
    expect(consumed.httpsUrl).toBe("https://gpu-box.tailnet.ts.net");

    await expect(
      Effect.runPromise(
        consumeLocalInferencePairingEffect({
          orgId: "org_local",
          token: token!,
          env,
          now: 1_000_000 + 2_000,
        }),
      ),
    ).rejects.toThrow(/already used/);
  });

  it("refuses an expired token", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-pair-exp-"));
    const env = envFor(home);
    await seedVerified(home, env);
    const issued = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "https://cloud.ontologiql.com",
        env,
        now: 1_000_000,
      }),
    );
    const token = new URL(issued.url).searchParams.get("t")!;
    await expect(
      Effect.runPromise(
        consumeLocalInferencePairingEffect({
          orgId: "org_local",
          token,
          env,
          now: 1_000_000 + 120_001,
        }),
      ),
    ).rejects.toThrow(/expired/);
  });

  it("ties the link token to the QR intent and invalidates the other path on redeem", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-pair-link-"));
    const env = envFor(home);
    await seedVerified(home, env);
    const qr = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "http://cloud.ontologiql.com",
        channel: "qr",
        env,
        now: 1_000_000,
      }),
    );
    const link = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "http://cloud.ontologiql.com",
        channel: "link",
        env,
        now: 1_000_000,
      }),
    );
    expect(qr.url.startsWith("https://cloud.ontologiql.com/")).toBe(true);
    expect(link.url.startsWith("https://cloud.ontologiql.com/")).toBe(true);
    expect(qr.url).not.toBe(link.url);

    const qrToken = new URL(qr.url).searchParams.get("t")!;
    const linkToken = new URL(link.url).searchParams.get("t")!;
    await Effect.runPromise(
      consumeLocalInferencePairingEffect({
        orgId: "org_local",
        token: qrToken,
        env,
        now: 1_000_000 + 1_000,
      }),
    );
    await expect(
      Effect.runPromise(
        consumeLocalInferencePairingEffect({
          orgId: "org_local",
          token: linkToken,
          env,
          now: 1_000_000 + 2_000,
        }),
      ),
    ).rejects.toThrow(/already used/);
  });

  it("lets a link redeem invalidate the QR for the same pairing intent", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-pair-link-first-"));
    const env = envFor(home);
    await seedVerified(home, env);
    const qr = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "https://cloud.ontologiql.com",
        channel: "qr",
        env,
        now: 1_000_000,
      }),
    );
    const link = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "https://cloud.ontologiql.com",
        channel: "link",
        env,
        now: 1_000_000,
      }),
    );
    await Effect.runPromise(
      consumeLocalInferencePairingEffect({
        orgId: "org_local",
        token: new URL(link.url).searchParams.get("t")!,
        env,
        now: 1_000_000 + 1_000,
      }),
    );
    await expect(
      Effect.runPromise(
        consumeLocalInferencePairingEffect({
          orgId: "org_local",
          token: new URL(qr.url).searchParams.get("t")!,
          env,
          now: 1_000_000 + 2_000,
        }),
      ),
    ).rejects.toThrow(/already used/);
  });

  it("rotates the QR on the same intent without extending the window", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-pair-rotate-"));
    const env = envFor(home);
    await seedVerified(home, env);
    const first = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "https://cloud.ontologiql.com",
        channel: "qr",
        env,
        now: 1_000_000,
      }),
    );
    const rotated = await Effect.runPromise(
      issueLocalInferencePairingEffect({
        orgId: "org_local",
        consoleOrigin: "https://cloud.ontologiql.com",
        channel: "qr",
        env,
        now: 1_000_000 + 90_000,
      }),
    );
    expect(rotated.expiresAt).toBe(first.expiresAt);
    await expect(
      Effect.runPromise(
        consumeLocalInferencePairingEffect({
          orgId: "org_local",
          token: new URL(first.url).searchParams.get("t")!,
          env,
          now: 1_000_000 + 91_000,
        }),
      ),
    ).rejects.toThrow(/rotated out/);
    const consumed = await Effect.runPromise(
      consumeLocalInferencePairingEffect({
        orgId: "org_local",
        token: new URL(rotated.url).searchParams.get("t")!,
        env,
        now: 1_000_000 + 91_000,
      }),
    );
    expect(consumed.httpsUrl).toBe("https://gpu-box.tailnet.ts.net");
  });
});
