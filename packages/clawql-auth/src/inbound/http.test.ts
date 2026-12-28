import express from "express";
import { Effect } from "effect";
import { SignJWT, exportPKCS8, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";

import { generateCodeChallenge, generateCodeVerifier } from "../oauth/auth-code.js";
import { ID_JAG_ASSERTION_TYPE } from "./id-jag.js";
import {
  attachMcpOAuthRoutes,
  parseHttpBasicClientAuth,
  parseMcpOAuthTokenBody,
  MCP_OAUTH_AUTHORIZE_PATH,
  MCP_OAUTH_DEVICE_AUTHORIZATION_PATH,
  MCP_OAUTH_DEVICE_VERIFY_PATH,
  MCP_OAUTH_GRANTS_ADMIN_PATH,
  MCP_OAUTH_PROTECTED_RESOURCE_PATH,
  MCP_OAUTH_REVOKE_PATH,
  MCP_OAUTH_TOKEN_PATH,
} from "./http.js";
import { createMcpOAuthForTests } from "./mcp-oauth-env.js";
import { DEVICE_CODE_GRANT } from "./mcp-device-flow.js";
import { loadMcpOAuthSigningMaterialEffect } from "./mcp-oauth-signing.js";
import { hashMcpClientSecret } from "./mcp-oauth.js";

async function withTestApp(
  fn: (baseUrl: string, runtime: import("./mcp-oauth-env.js").McpOAuthRuntime) => Promise<void>,
  options?: {
    adminApiKey?: string;
    resolveAuthorizeClaims?: true;
    redirectUri?: string;
    deviceFlow?: boolean;
    grantAsKey?: boolean;
  }
): Promise<void> {
  const idpSecret = "test-idp-hs256-secret-at-least-32-chars!!";
  const signingSecret = "test-mcp-oauth-signing-secret-32b!!";
  const audience = "https://mcp.clawql.test/";
  const redirectUri = options?.redirectUri ?? "http://127.0.0.1:9999/callback";
  const confidentialSalt = "http-basic-test-salt";
  const confidentialSecret = "client-secret-value";

  const runtime = await Effect.runPromise(
    createMcpOAuthForTests({
      issuer: "https://auth.clawql.test",
      signingSecret,
      resourceAudience: audience,
      grantAsKey: options?.grantAsKey,
      deviceFlow: options?.deviceFlow
        ? { verificationUri: "https://auth.clawql.test/oauth/device" }
        : undefined,
      clients: [
        {
          clientId: "cursor-desktop",
          defaultScope: ["execute", "search"],
          defaultRole: "operator",
          orgId: "acme",
          redirectUris: [redirectUri],
        },
        {
          clientId: "cline-agent",
          salt: confidentialSalt,
          clientSecretHash: hashMcpClientSecret(confidentialSalt, confidentialSecret),
          defaultScope: ["execute", "search", "memory"],
          defaultRole: "operator",
          orgId: "acme",
        },
      ],
    })
  );

  await Effect.runPromise(
    runtime.emaStore.saveOrgConfig({
      orgId: "acme",
      idpJwksUri: "https://idp.test/jwks",
      idpIssuer: "https://idp.test/",
      audience,
      hs256Secret: idpSecret,
      groupMappings: [{ idpGroup: "engineering", scope: ["execute", "search"] }],
    })
  );

  const app = express();
  app.use(MCP_OAUTH_TOKEN_PATH, express.urlencoded({ extended: false }));
  app.use(MCP_OAUTH_REVOKE_PATH, express.urlencoded({ extended: false }));
  app.use(MCP_OAUTH_DEVICE_AUTHORIZATION_PATH, express.urlencoded({ extended: false }));
  app.use(MCP_OAUTH_DEVICE_VERIFY_PATH, express.urlencoded({ extended: false }));
  app.use("/oauth/ema", express.json());
  attachMcpOAuthRoutes(app, runtime.server, {
    wellKnown: { issuer: runtime.config.issuer, resourceAudience: audience },
    resolveAuthorizeClaims: options?.resolveAuthorizeClaims
      ? async () => ({
          sub: "alice@acme.test",
          role: "operator",
          scope: ["execute", "search", "memory"],
          orgId: "acme",
        })
      : undefined,
    emaAdmin: options?.adminApiKey
      ? { store: runtime.emaStore, adminApiKey: options.adminApiKey }
      : undefined,
    mcpClientsAdmin: options?.adminApiKey
      ? { registry: runtime.clientRegistry, adminApiKey: options.adminApiKey }
      : undefined,
    grantAdmin: options?.adminApiKey ? { adminApiKey: options.adminApiKey } : undefined,
  });

  const server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`, runtime);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

describe("attachMcpOAuthRoutes", () => {
  it("parses oauth token form bodies", () => {
    const req = parseMcpOAuthTokenBody({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: "jwt-here",
      org_id: "acme",
    });
    expect(req.grantType).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(req.assertion).toBe("jwt-here");
    expect(req.orgId).toBe("acme");
  });

  it("parses authorization_code token bodies", () => {
    const req = parseMcpOAuthTokenBody({
      grant_type: "authorization_code",
      client_id: "cursor-desktop",
      code: "mca_abc",
      code_verifier: "verifier",
      redirect_uri: "http://127.0.0.1:9999/callback",
    });
    expect(req.grantType).toBe("authorization_code");
    expect(req.code).toBe("mca_abc");
    expect(req.codeVerifier).toBe("verifier");
    expect(req.redirectUri).toBe("http://127.0.0.1:9999/callback");
  });

  it("parses HTTP Basic client credentials", () => {
    const encoded = Buffer.from("cline-agent:client-secret-value", "utf8").toString("base64");
    expect(parseHttpBasicClientAuth(`Basic ${encoded}`)).toEqual({
      clientId: "cline-agent",
      clientSecret: "client-secret-value",
    });
  });

  it("GET /.well-known/oauth-protected-resource serves RFC 9728 metadata", async () => {
    await withTestApp(async (baseUrl) => {
      const res = await fetch(`${baseUrl}${MCP_OAUTH_PROTECTED_RESOURCE_PATH}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        resource: string;
        authorization_servers: string[];
        scopes_supported: string[];
        bearer_methods_supported: string[];
      };
      expect(body.resource).toBe("https://mcp.clawql.test");
      expect(body.authorization_servers).toEqual(["https://auth.clawql.test"]);
      expect(body.scopes_supported).toContain("execute");
      expect(body.bearer_methods_supported).toEqual(["header"]);
    });
  });

  it("POST /oauth/token rejects mismatched RFC 8707 resource", async () => {
    await withTestApp(async (baseUrl) => {
      const basic = Buffer.from("cline-agent:client-secret-value", "utf8").toString("base64");
      const res = await fetch(`${baseUrl}${MCP_OAUTH_TOKEN_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basic}`,
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          resource: "https://other.example/mcp",
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; error_description?: string };
      expect(body.error).toBe("invalid_target");
    });
  });

  it("POST /oauth/token accepts client_secret_basic without body credentials", async () => {
    await withTestApp(async (baseUrl, runtime) => {
      const basic = Buffer.from("cline-agent:client-secret-value", "utf8").toString("base64");
      const res = await fetch(`${baseUrl}${MCP_OAUTH_TOKEN_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basic}`,
        },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { access_token: string; refresh_token?: string };
      expect(body.access_token).toBeTruthy();
      const claims = await Effect.runPromise(runtime.validateBearer(body.access_token));
      expect(claims.sub).toBe("cline-agent");
      expect(claims.orgId).toBe("acme");
    });
  });

  it("POST /oauth/revoke revokes refresh tokens and rejects reuse", async () => {
    await withTestApp(async (baseUrl) => {
      const basic = Buffer.from("cline-agent:client-secret-value", "utf8").toString("base64");
      const issued = await fetch(`${baseUrl}${MCP_OAUTH_TOKEN_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basic}`,
        },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      });
      expect(issued.status).toBe(200);
      const tokenBody = (await issued.json()) as { refresh_token: string };

      const revoked = await fetch(`${baseUrl}${MCP_OAUTH_REVOKE_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basic}`,
        },
        body: new URLSearchParams({ token: tokenBody.refresh_token }),
      });
      expect(revoked.status).toBe(200);
      expect(await revoked.json()).toEqual({});

      const reuse = await fetch(`${baseUrl}${MCP_OAUTH_TOKEN_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basic}`,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokenBody.refresh_token,
        }),
      });
      expect(reuse.status).toBe(400);
      const err = (await reuse.json()) as { error: string };
      expect(err.error).toBe("invalid_grant");
    });
  });

  it("POST /oauth/token exchanges ID-JAG assertions", async () => {
    const idpSecret = "test-idp-hs256-secret-at-least-32-chars!!";
    const audience = "https://mcp.clawql.test/";

    await withTestApp(async (baseUrl) => {
      const assertion = await new SignJWT({
        groups: ["engineering"],
        org_id: "acme",
        token_type: ID_JAG_ASSERTION_TYPE,
      })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject("user-42")
        .setIssuer("https://idp.test/")
        .setAudience(audience)
        .setExpirationTime(Math.floor(Date.now() / 1000) + 300)
        .sign(new TextEncoder().encode(idpSecret));

      const res = await fetch(`${baseUrl}${MCP_OAUTH_TOKEN_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
          org_id: "acme",
        }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { access_token: string; scope: string };
      expect(body.access_token).toBeTruthy();
      expect(body.scope).toBe("execute search");
    });
  });

  it("GET /.well-known/oauth-authorization-server includes token endpoint", async () => {
    await withTestApp(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        token_endpoint: string;
        revocation_endpoint: string;
        grant_types_supported: string[];
        authorization_endpoint?: string;
        device_authorization_endpoint?: string;
        token_endpoint_auth_methods_supported: string[];
      };
      expect(body.token_endpoint).toContain("/oauth/token");
      expect(body.revocation_endpoint).toContain(MCP_OAUTH_REVOKE_PATH);
      expect(body.token_endpoint_auth_methods_supported).toContain("client_secret_basic");
      expect(body.grant_types_supported).toContain("urn:ietf:params:oauth:grant-type:jwt-bearer");
      expect(body.grant_types_supported).toContain("authorization_code");
      expect(body.authorization_endpoint).toBeUndefined();
      expect(body.device_authorization_endpoint).toBeUndefined();
      expect(body.grant_types_supported).not.toContain(DEVICE_CODE_GRANT);
    });
  });

  it("device authorization → verify → token mints ATR JWT with human subject", async () => {
    await withTestApp(
      async (baseUrl) => {
        const discovery = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
        const meta = (await discovery.json()) as {
          device_authorization_endpoint: string;
          grant_types_supported: string[];
        };
        expect(meta.device_authorization_endpoint).toContain(MCP_OAUTH_DEVICE_AUTHORIZATION_PATH);
        expect(meta.grant_types_supported).toContain(DEVICE_CODE_GRANT);

        const authRes = await fetch(`${baseUrl}${MCP_OAUTH_DEVICE_AUTHORIZATION_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: "cursor-desktop" }),
        });
        expect(authRes.status).toBe(200);
        const issued = (await authRes.json()) as {
          device_code: string;
          user_code: string;
          verification_uri: string;
        };
        expect(issued.device_code).toMatch(/^dvc_/);

        const pending = await fetch(`${baseUrl}${MCP_OAUTH_TOKEN_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: DEVICE_CODE_GRANT,
            device_code: issued.device_code,
            client_id: "cursor-desktop",
          }),
        });
        expect(pending.status).toBe(400);
        expect(((await pending.json()) as { error: string }).error).toBe("authorization_pending");

        const verify = await fetch(
          `${baseUrl}${MCP_OAUTH_DEVICE_VERIFY_PATH}?user_code=${encodeURIComponent(issued.user_code)}`
        );
        expect(verify.status).toBe(200);

        const tokenRes = await fetch(`${baseUrl}${MCP_OAUTH_TOKEN_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: DEVICE_CODE_GRANT,
            device_code: issued.device_code,
            client_id: "cursor-desktop",
          }),
        });
        expect(tokenRes.status).toBe(200);
        const token = (await tokenRes.json()) as { access_token: string };
        const payload = JSON.parse(
          Buffer.from(token.access_token.split(".")[1]!, "base64url").toString("utf8")
        ) as { atr?: { sub?: string } };
        expect(payload.atr?.sub).toBe("alice@acme.test");
      },
      { deviceFlow: true, resolveAuthorizeClaims: true }
    );
  });

  it("authorize → token PKCE round-trip redirects and mints ATR JWT", async () => {
    const redirectUri = "http://127.0.0.1:9999/callback";
    await withTestApp(
      async (baseUrl, runtime) => {
        const discovery = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
        const meta = (await discovery.json()) as {
          authorization_endpoint: string;
          code_challenge_methods_supported: string[];
        };
        expect(meta.authorization_endpoint).toContain(MCP_OAUTH_AUTHORIZE_PATH);
        expect(meta.code_challenge_methods_supported).toEqual(["S256"]);

        const verifier = generateCodeVerifier();
        const challenge = generateCodeChallenge(verifier);
        const authorizeUrl = new URL(`${baseUrl}${MCP_OAUTH_AUTHORIZE_PATH}`);
        authorizeUrl.searchParams.set("client_id", "cursor-desktop");
        authorizeUrl.searchParams.set("redirect_uri", redirectUri);
        authorizeUrl.searchParams.set("response_type", "code");
        authorizeUrl.searchParams.set("code_challenge", challenge);
        authorizeUrl.searchParams.set("code_challenge_method", "S256");
        authorizeUrl.searchParams.set("scope", "execute");
        authorizeUrl.searchParams.set("state", "s1");

        const authRes = await fetch(authorizeUrl, { redirect: "manual" });
        expect(authRes.status).toBe(302);
        const location = authRes.headers.get("location");
        expect(location).toBeTruthy();
        const redirected = new URL(location!);
        expect(redirected.origin + redirected.pathname).toBe(redirectUri);
        const code = redirected.searchParams.get("code");
        expect(code).toMatch(/^mca_/);
        expect(redirected.searchParams.get("state")).toBe("s1");

        const tokenRes = await fetch(`${baseUrl}${MCP_OAUTH_TOKEN_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: "cursor-desktop",
            code: code!,
            code_verifier: verifier,
            redirect_uri: redirectUri,
          }),
        });
        expect(tokenRes.status).toBe(200);
        const tokenBody = (await tokenRes.json()) as { access_token: string; scope: string };
        const claims = await Effect.runPromise(runtime.validateBearer(tokenBody.access_token));
        expect(claims.sub).toBe("alice@acme.test");
        expect(claims.scope).toEqual(["execute"]);
      },
      { resolveAuthorizeClaims: true, redirectUri }
    );
  });

  it("PUT /oauth/ema/orgs/:orgId persists org config when admin key matches", async () => {
    await withTestApp(
      async (baseUrl) => {
        const put = await fetch(`${baseUrl}/oauth/ema/orgs/acme-corp`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": "admin-test-key",
          },
          body: JSON.stringify({
            provider: "okta",
            oktaDomain: "acme.okta.com",
            audience: "https://mcp.clawql.test/",
            groupMappings: [{ idpGroup: "platform", scope: ["memory"] }],
          }),
        });
        expect(put.status).toBe(200);

        const get = await fetch(`${baseUrl}/oauth/ema/orgs/acme-corp`, {
          headers: { "x-api-key": "admin-test-key" },
        });
        expect(get.status).toBe(200);
        const saved = (await get.json()) as { orgId: string; idpIssuer: string };
        expect(saved.orgId).toBe("acme-corp");
        expect(saved.idpIssuer).toContain("acme.okta.com");
      },
      { adminApiKey: "admin-test-key" }
    );
  });

  it("GET /.well-known/jwks.json publishes RS256 verifying keys", async () => {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    const signing = await Effect.runPromise(
      loadMcpOAuthSigningMaterialEffect({
        privateKeyPem: await exportPKCS8(privateKey),
      })
    );
    const audience = "https://mcp.clawql.test/";
    const runtime = await Effect.runPromise(
      createMcpOAuthForTests({
        issuer: "https://auth.clawql.test",
        signing,
        resourceAudience: audience,
      })
    );

    const app = express();
    attachMcpOAuthRoutes(app, runtime.server, {
      wellKnown: { issuer: runtime.config.issuer, resourceAudience: audience },
      jwks: runtime.jwks,
    });

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/.well-known/jwks.json`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { keys: Array<{ alg?: string; kid?: string }> };
      expect(body.keys.length).toBeGreaterThan(0);
      expect(body.keys[0]?.alg).toBe("RS256");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("CRUD MCP clients under /oauth/ema/clients with admin key", async () => {
    await withTestApp(
      async (baseUrl) => {
        const put = await fetch(`${baseUrl}/oauth/ema/clients/new-agent`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": "admin-test-key",
          },
          body: JSON.stringify({
            defaultScope: ["execute", "search"],
            defaultRole: "operator",
            orgId: "acme",
            clientSecret: "super-secret-client",
          }),
        });
        expect(put.status).toBe(200);
        const saved = (await put.json()) as {
          clientId: string;
          hasClientSecret: boolean;
          clientSecretHash?: string;
        };
        expect(saved.clientId).toBe("new-agent");
        expect(saved.hasClientSecret).toBe(true);
        expect(saved.clientSecretHash).toBeUndefined();

        const list = await fetch(`${baseUrl}/oauth/ema/clients`, {
          headers: { "x-api-key": "admin-test-key" },
        });
        expect(list.status).toBe(200);
        const listed = (await list.json()) as { clients: Array<{ clientId: string }> };
        expect(listed.clients.some((c) => c.clientId === "new-agent")).toBe(true);

        const del = await fetch(`${baseUrl}/oauth/ema/clients/new-agent`, {
          method: "DELETE",
          headers: { "x-api-key": "admin-test-key" },
        });
        expect(del.status).toBe(204);
      },
      { adminApiKey: "admin-test-key" }
    );
  });

  it("DELETE /oauth/grants/:virtualKeyId ends grant-as-key tokens", async () => {
    await withTestApp(
      async (baseUrl, runtime) => {
        const issued = await Effect.runPromise(
          runtime.server.issueToken({
            grantType: "client_credentials",
            clientId: "cline-agent",
            clientSecret: "client-secret-value",
            resource: "https://mcp.clawql.test/",
          })
        );
        const atr = await Effect.runPromise(runtime.server.validateToken(issued.access_token));
        expect(atr.virtualKeyId).toMatch(/^mgr_/);

        const bad = await fetch(`${baseUrl}${MCP_OAUTH_GRANTS_ADMIN_PATH}/not-a-grant`, {
          method: "DELETE",
          headers: { "x-api-key": "admin-test-key" },
        });
        expect(bad.status).toBe(400);

        const del = await fetch(`${baseUrl}${MCP_OAUTH_GRANTS_ADMIN_PATH}/${atr.virtualKeyId}`, {
          method: "DELETE",
          headers: { "x-api-key": "admin-test-key" },
        });
        expect(del.status).toBe(204);

        const validateExit = await Effect.runPromiseExit(
          runtime.server.validateToken(issued.access_token)
        );
        expect(validateExit._tag).toBe("Failure");
      },
      { adminApiKey: "admin-test-key", grantAsKey: true }
    );
  });

  it("accepts EMA admin via resolveAdminClaims with admin role", async () => {
    const idpSecret = "test-idp-hs256-secret-at-least-32-chars!!";
    const signingSecret = "test-mcp-oauth-signing-secret-32b!!";
    const audience = "https://mcp.clawql.test/";
    const runtime = await Effect.runPromise(
      createMcpOAuthForTests({
        issuer: "https://auth.clawql.test",
        signingSecret,
        resourceAudience: audience,
      })
    );

    const app = express();
    app.use("/oauth/ema", express.json());
    attachMcpOAuthRoutes(app, runtime.server, {
      emaAdmin: {
        store: runtime.emaStore,
        resolveAdminClaims: () =>
          Effect.succeed({
            sub: "cqk-admin",
            role: "admin",
            scope: ["ema:admin"],
          }),
      },
    });
    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/oauth/ema/orgs`, {
        headers: { authorization: "Bearer ignored-for-resolver" },
      });
      expect(res.status).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
    void idpSecret;
  });

  it("rate-limits oauth/token when quota exceeded", async () => {
    const { resetMcpOAuthRateLimitBucketsForTests } = await import("./oauth-rate-limit.js");
    resetMcpOAuthRateLimitBucketsForTests();
    const prev = process.env.CLAWQL_MCP_OAUTH_RATE_LIMIT_PER_MIN;
    process.env.CLAWQL_MCP_OAUTH_RATE_LIMIT_PER_MIN = "2";
    try {
      await withTestApp(async (baseUrl) => {
        const body = new URLSearchParams({
          grant_type: "client_credentials",
          client_id: "cursor-desktop",
        });
        const a = await fetch(`${baseUrl}/oauth/token`, { method: "POST", body });
        const b = await fetch(`${baseUrl}/oauth/token`, { method: "POST", body });
        const c = await fetch(`${baseUrl}/oauth/token`, { method: "POST", body });
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(c.status).toBe(429);
      });
    } finally {
      if (prev === undefined) delete process.env.CLAWQL_MCP_OAUTH_RATE_LIMIT_PER_MIN;
      else process.env.CLAWQL_MCP_OAUTH_RATE_LIMIT_PER_MIN = prev;
      resetMcpOAuthRateLimitBucketsForTests();
    }
  });

  it("counts one caller once, whatever X-Forwarded-For it sends", async () => {
    const { resetMcpOAuthRateLimitBucketsForTests } = await import("./oauth-rate-limit.js");
    const saved = { ...process.env };
    process.env.CLAWQL_MCP_OAUTH_RATE_LIMIT_PER_MIN = "2";
    const statuses = async (header: string, value: (i: number) => string): Promise<number[]> => {
      resetMcpOAuthRateLimitBucketsForTests();
      const out: number[] = [];
      await withTestApp(async (baseUrl) => {
        for (let i = 0; i < 5; i += 1) {
          const res = await fetch(`${baseUrl}/oauth/token`, {
            method: "POST",
            headers: { [header]: value(i) },
            body: new URLSearchParams({
              grant_type: "client_credentials",
              client_id: "cursor-desktop",
            }),
          });
          out.push(res.status);
        }
      });
      return out;
    };
    try {
      delete process.env.CLAWQL_CLIENT_IP_SOURCE;
      const limited = [200, 200, 429, 429, 429];
      expect(await statuses("x-forwarded-for", (i) => `203.0.113.${i}`)).toEqual(limited);
      expect(await statuses("cf-connecting-ip", (i) => `203.0.113.${i}`)).toEqual(limited);

      // One trusted proxy: it appends the real peer last, and the caller invents the rest.
      process.env.CLAWQL_CLIENT_IP_SOURCE = "xff:1";
      expect(await statuses("x-forwarded-for", (i) => `203.0.113.${i}, 198.51.100.7`)).toEqual(
        limited
      );
      // Two real callers behind that proxy do not share one allowance.
      expect(await statuses("x-forwarded-for", (i) => `198.51.100.${i % 2 === 0 ? 7 : 8}`)).toEqual(
        [200, 200, 200, 200, 429]
      );
    } finally {
      process.env = saved;
      resetMcpOAuthRateLimitBucketsForTests();
    }
  });
});
