import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

import {
  addOrRotateConnectionAccountEffect,
  ConnectionAccountsError,
  enableConnectionProviderEffect,
} from "./connection-accounts";
import { listConnectionCatalogForConsole } from "./connection-catalog";
import { startConnectionOAuthEffect } from "./connection-oauth";

function freshSession(orgId: string) {
  const authTime = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ auth_time: authTime })).toString("base64url");
  return {
    ...MOCK_MANAGED_SESSION,
    orgId,
    role: "Billing admin",
    mode: "mock" as const,
    accessToken: `hdr.${payload}.sig`,
  };
}

describe("hosted Google connect is refused", () => {
  let home: string | undefined;
  const key = "c".repeat(64);

  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
    home = undefined;
  });

  function hostedEnv(): NodeJS.ProcessEnv {
    return {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      CLAWQL_OAUTH_GOOGLE_CLIENT_ID: "google-client",
      CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET: "google-secret",
      CLAWQL_CONSOLE_ORIGIN: "https://console.example",
      NODE_ENV: "test",
    };
  }

  it("hides Google from the hosted catalog", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-google-hide-"));
    const ids = listConnectionCatalogForConsole(hostedEnv()).map((entry) => entry.id);
    expect(ids).not.toContain("google");
    expect(ids).toContain("github");
  });

  it("refuses hosted Google enable, account add, and OAuth start through the API layer", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-google-refuse-"));
    const env = hostedEnv();
    const session = freshSession("org_google_hosted");

    const enable = await Effect.runPromise(
      enableConnectionProviderEffect({ session, providerId: "google", env }).pipe(Effect.flip),
    );
    expect(enable).toBeInstanceOf(ConnectionAccountsError);
    expect(enable.status).toBeGreaterThanOrEqual(400);
    expect(enable.code).toBe("google_connect_unavailable");

    const add = await Effect.runPromise(
      addOrRotateConnectionAccountEffect({
        session,
        providerId: "google",
        secret: "google-token-secret",
        env,
      }).pipe(Effect.flip),
    );
    expect(add).toBeInstanceOf(ConnectionAccountsError);
    expect(add.code).toBe("google_connect_unavailable");

    const oauth = await Effect.runPromise(
      startConnectionOAuthEffect({ session, providerId: "google", env }).pipe(Effect.flip),
    );
    expect(oauth).toBeInstanceOf(ConnectionAccountsError);
    expect(oauth.code).toBe("google_connect_unavailable");
  });

  it("still lists Google when hosted mode is off", () => {
    const ids = listConnectionCatalogForConsole({
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    }).map((entry) => entry.id);
    expect(ids).toContain("google");
  });
});
