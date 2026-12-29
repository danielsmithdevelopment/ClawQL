import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { noopAuthEventSink } from "../audit/auth-events.js";
import {
  ID_JAG_ISSUER_SHARED_KEY_WARNING,
  MCP_OAUTH_AUDIT_DISABLED_WARNING,
  MCP_OAUTH_HS256_ONLY_WARNING,
  warnIfIdJagIssuerSharesMcpOAuthKey,
  warnIfMcpOAuthAuditDisabled,
  warnIfMcpOAuthHs256Only,
} from "../audit/mcp-oauth-startup-warnings.js";
import { createMemorySecretStore } from "../stores/memory.js";
import { createIdJagIssuerFromEnv } from "./id-jag-issuer-env.js";
import { createMcpOAuthFromEnv, isMcpOAuthEnabled } from "./mcp-oauth-env.js";

const selfHosted: NodeJS.ProcessEnv = {
  CLAWQL_MCP_OAUTH_SIGNING_SECRET: "enable-rule-signing-secret-at-least-32-bytes",
};
const hosted: NodeJS.ProcessEnv = { ...selfHosted, CLAWQL_MANAGED_MULTI_TENANT: "1" };
const FLAGS = ["CLAWQL_MCP_OAUTH_ENABLED", "CLAWQL_MCP_OAUTH"];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP OAuth enable rule", () => {
  it("stays off in hosted multi-tenant mode with only the secret", async () => {
    expect(Effect.runSync(isMcpOAuthEnabled(hosted))).toBe(false);
    const runtime = await Effect.runPromise(
      createMcpOAuthFromEnv({
        env: hosted,
        secretStore: createMemorySecretStore(),
        eventSink: noopAuthEventSink,
      })
    );
    expect(runtime).toBeNull();
  });

  it.each(FLAGS)("turns on in hosted mode with %s=1", (flag) => {
    expect(Effect.runSync(isMcpOAuthEnabled({ ...hosted, [flag]: "1" }))).toBe(true);
  });

  it("still turns on from the secret alone when self-hosted", () => {
    expect(Effect.runSync(isMcpOAuthEnabled(selfHosted))).toBe(true);
    expect(
      Effect.runSync(isMcpOAuthEnabled({ ...selfHosted, CLAWQL_MANAGED_MULTI_TENANT: "0" }))
    ).toBe(true);
  });

  it("still turns on from an RS256 key in hosted mode", () => {
    const env = { ...hosted, CLAWQL_MCP_OAUTH_SIGNING_PRIVATE_KEY_PEM: "pem" };
    expect(Effect.runSync(isMcpOAuthEnabled(env))).toBe(true);
  });
});

describe("MCP OAuth startup warnings in hosted mode", () => {
  const warnAll = (env: NodeJS.ProcessEnv) => {
    const withAuditOff = { ...env, CLAWQL_AUTH_AUDIT_STORE: "off" };
    Effect.runSync(warnIfMcpOAuthAuditDisabled(withAuditOff));
    Effect.runSync(warnIfMcpOAuthHs256Only(withAuditOff));
    Effect.runSync(warnIfIdJagIssuerSharesMcpOAuthKey(withAuditOff));
  };

  it("prints nothing for the secret alone", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    warnAll(hosted);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([{ ...hosted, CLAWQL_MCP_OAUTH_ENABLED: "1" }, selfHosted])(
    "still warns when the OAuth server is on",
    (env) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      warnAll(env);
      expect(warn).toHaveBeenCalledWith(MCP_OAUTH_AUDIT_DISABLED_WARNING);
      expect(warn).toHaveBeenCalledWith(MCP_OAUTH_HS256_ONLY_WARNING);
      expect(warn).toHaveBeenCalledWith(ID_JAG_ISSUER_SHARED_KEY_WARNING);
    }
  );
});

describe("ID-JAG issuer fallback to the shared secret", () => {
  const issuer = (env: NodeJS.ProcessEnv) =>
    createIdJagIssuerFromEnv({
      env: { ...env, CLAWQL_ID_JAG_ISSUER_ENABLED: "1", CLAWQL_ID_JAG_ISSUER_ORG_ID: "acme" },
      secretStore: createMemorySecretStore(),
      eventSink: noopAuthEventSink,
    });

  it("refuses to borrow the turn-token secret in hosted mode", async () => {
    const error = await Effect.runPromise(issuer(hosted).pipe(Effect.flip));
    expect(error.reason).toBe("missing_signing_material");
  });

  it("uses a dedicated issuer secret in hosted mode", async () => {
    const runtime = await Effect.runPromise(
      issuer({
        ...hosted,
        CLAWQL_ID_JAG_ISSUER_SIGNING_SECRET: "dedicated-issuer-secret-32-bytes!!",
      })
    );
    expect(runtime).not.toBeNull();
  });

  it.each([{ ...hosted, CLAWQL_MCP_OAUTH_ENABLED: "1" }, selfHosted])(
    "borrows the shared secret when the OAuth server is on",
    async (env) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(await Effect.runPromise(issuer(env))).not.toBeNull();
    }
  );
});
