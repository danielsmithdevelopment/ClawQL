/**
 * Production Helm chart env -> startup -> sign-in integration test.
 *
 * Renders `manifests/charts/clawql-mcp/values-managed-production.yaml` via
 * `helm template`, extracts the EXACT env vars rendered onto the console
 * container (filling ONLY `secretKeyRef` entries actually present in the
 * rendered YAML — zero undeclared extra env vars), verifies
 * `assertHostedConsoleStartupEffect(renderedEnv)` passes, and runs real
 * `POST /api/auth/login`, `POST /api/auth/magic`, and `POST /api/auth/reset`
 * calls (with `CLAWQL_CLIENT_IP_SOURCE=cloudflare` from the chart) against a
 * stub Supabase Auth endpoint.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resetAbuseProtectionStateForTests } from "clawql-auth";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assertHostedConsoleStartupEffect } from "@/lib/managed/hosted-startup";
import {
  managedRateLimitBucketKeysForTests,
  resetManagedRateLimitBucketsForTests,
} from "@/lib/managed/rate-limit";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../../../..");
const CHART_DIR = path.join(REPO_ROOT, "manifests/charts/clawql-mcp");
const VALUES_LINT = path.join(CHART_DIR, "values-lint.yaml");
const VALUES_PROD = path.join(CHART_DIR, "values-managed-production.yaml");

type RenderedSecretRef = {
  readonly envName: string;
  readonly secretName: string;
  readonly secretKey: string;
};

/**
 * Parse the console Deployment's container `env:` list directly from rendered
 * Helm YAML so this test has zero extra dependencies and stays faithful to
 * what Kubernetes actually injects.
 */
function extractConsoleEnvFromHelmYaml(renderedYaml: string): {
  readonly plainEnv: Record<string, string>;
  readonly secretRefs: readonly RenderedSecretRef[];
} {
  const docs = renderedYaml.split(/^---$/m);
  const consoleDoc = docs.find(
    (d) => d.includes("kind: Deployment") && d.includes("app.kubernetes.io/component: dashboard")
  );
  if (!consoleDoc) {
    throw new Error("Could not locate dashboard Deployment in rendered Helm YAML");
  }

  const lines = consoleDoc.split(/\r?\n/);
  const envHeaderIdx = lines.findIndex((line) => /^ {10}env:\s*$/.test(line));
  if (envHeaderIdx === -1) {
    throw new Error("Could not locate container env: block in dashboard Deployment");
  }

  const plainEnv: Record<string, string> = {};
  const secretRefs: RenderedSecretRef[] = [];

  for (let i = envHeaderIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    // Stop when indentation exits the `env:` block (10 spaces or fewer).
    if (/^\s*$/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= 10) break;

    const nameMatch = /^ {12}- name:\s*(.+)$/.exec(line);
    if (!nameMatch) continue;
    const envName = nameMatch[1]!.trim().replace(/^["']|["']$/g, "");

    const nextLine = lines[i + 1] ?? "";
    const valMatch = /^ {14}value:\s*(.*)$/.exec(nextLine);
    if (valMatch) {
      plainEnv[envName] = valMatch[1]!.trim().replace(/^["']|["']$/g, "");
      continue;
    }

    if (/^ {14}valueFrom:\s*$/.test(nextLine)) {
      let secretName = "";
      let secretKey = "";
      for (let j = i + 2; j < Math.min(i + 8, lines.length); j += 1) {
        const sub = lines[j]!;
        if (/^ {12}- name:/.test(sub)) break;
        const n = /^ {18}name:\s*(.+)$/.exec(sub);
        if (n) secretName = n[1]!.trim().replace(/^["']|["']$/g, "");
        const k = /^ {18}key:\s*(.+)$/.exec(sub);
        if (k) secretKey = k[1]!.trim().replace(/^["']|["']$/g, "");
      }
      if (!secretName || !secretKey) {
        throw new Error(`Incomplete secretKeyRef for ${envName} in rendered dashboard Deployment`);
      }
      secretRefs.push({ envName, secretName, secretKey });
    }
  }

  return { plainEnv, secretRefs };
}

function fakeJwt(sub = "user-prod-signin", expOffsetSec = 3600): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    })
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

// It runs Helm and three sign-in flows: about 3 s in CI, and over 5 s on a slow machine.
describe("production Helm chart rendered env -> startup + sign-in", { timeout: 60_000 }, () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetManagedRateLimitBucketsForTests();
    resetAbuseProtectionStateForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    vi.restoreAllMocks();
  });

  it("passes hosted startup and completes password, magic-link, and reset flows using ONLY env vars rendered from values-managed-production.yaml", { timeout: 30_000 }, async () => {
    const renderedYaml = execFileSync(
      "helm",
      [
        "template",
        "prod-check",
        CHART_DIR,
        "--namespace",
        "clawql",
        "-f",
        VALUES_LINT,
        "-f",
        VALUES_PROD,
        "--set",
        "kyverno.imageSignaturePolicy.enabled=false",
        // Operator-filled fields left empty in values-managed-production.yaml:
        "--set",
        "dashboard.home.existingClaim=prod-dashboard-home",
        "--set",
        "dashboard.managed.erasureTombstonesExistingClaim=prod-erasure-tombstones",
        "--set",
        "dashboard.managed.supabaseUrl=https://prod-stub.supabase.test",
        "--set",
        "dashboard.managed.natsUrl=tls://nats.prod.test:4222",
        "--set",
        "dashboard.managed.vaultAddr=https://vault.prod.test:8200",
        "--set",
        "dashboard.managed.pendingDatabaseUrlExistingSecret.name=prod-console-secrets",
        "--set",
        "dashboard.managed.supabaseAnonKeyExistingSecret.name=prod-console-secrets",
        "--set",
        "dashboard.managed.supabaseServiceRoleKeyExistingSecret.name=prod-console-secrets",
        "--set",
        "dashboard.managed.rateLimitHmacSecretExistingSecret.name=prod-console-secrets",
        "--set",
        "dashboard.managed.connectionSecretsKeyExistingSecret.name=prod-console-secrets",
        "--set",
        "dashboard.managed.mcpOAuthSigningSecretExistingSecret.name=prod-console-secrets",
        "--set",
        "dashboard.managed.localInferencePairingSecretExistingSecret.name=prod-console-secrets",
        "--set",
        "dashboard.managed.natsExistingSecret.name=prod-console-secrets",
        "--set",
        "wormPostgresUrlExistingSecret.name=prod-console-secrets",
      ],
      { encoding: "utf8" }
    );

    const { plainEnv, secretRefs } = extractConsoleEnvFromHelmYaml(renderedYaml);

    // Fill ONLY the secretKeyRef keys actually rendered by values-managed-production.yaml.
    const secretFixtureByKey: Record<string, string> = {
      pendingDatabaseUrl: "postgresql://pending:pw@pg.internal:5432/clawql",
      supabaseAnonKey: "prod-stub-anon-key",
      supabaseServiceRoleKey: "prod-stub-service-role-key",
      rateLimitHmacSecret: "prod-rendered-hmac-secret-9f8e7d6c5b4a39281706f5e4d3c2b1a0",
      connectionSecretsKey: "c".repeat(64),
      mcpOAuthSigningSecret: "prod-rendered-signing-secret-1a2b3c4d5e6f708192a3b4c5d6e7f809",
      localInferencePairingSecret: "prod-rendered-pairing-secret-9f8e7d6c5b4a",
      natsUser: "clawql-console",
      natsPass: "nats-prod-pass",
      wormPostgresUrl: "postgresql://worm:pw@pg.internal:5432/clawql",
    };

    const renderedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      ...plainEnv,
    };
    for (const ref of secretRefs) {
      const value = secretFixtureByKey[ref.secretKey];
      expect(
        value,
        `Unexpected secretKeyRef ${ref.envName} -> ${ref.secretName}.${ref.secretKey}`
      ).toBeTruthy();
      renderedEnv[ref.envName] = value;
    }

    // Confirm the HMAC secret is dedicated: its own secretKeyRef, and no other secret it could fall back to.
    expect(secretRefs.some((r) => r.envName === "CLAWQL_RATE_LIMIT_HMAC_SECRET")).toBe(true);
    expect(renderedEnv.CLAWQL_CONNECTION_SECRETS_KEY).toBe(secretFixtureByKey.connectionSecretsKey);
    expect(renderedEnv.CLAWQL_MCP_OAUTH_SIGNING_SECRET).toBe(
      secretFixtureByKey.mcpOAuthSigningSecret
    );
    expect(renderedEnv.CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET).toBe(
      secretFixtureByKey.localInferencePairingSecret
    );
    expect(renderedEnv.CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET).not.toBe(
      renderedEnv.CLAWQL_MCP_OAUTH_SIGNING_SECRET
    );
    expect(renderedEnv.CLAWQL_RATE_LIMIT_HMAC_SECRET).not.toBe(
      renderedEnv.CLAWQL_CONNECTION_SECRETS_KEY
    );
    expect(renderedEnv.CLAWQL_SESSION_SECRET).toBeUndefined();
    expect(renderedEnv.CLAWQL_SUPABASE_JWT_SECRET).toBeUndefined();
    expect(renderedEnv.CLAWQL_MANAGED_MULTI_TENANT).toBe("1");
    expect(renderedEnv.CLAWQL_CLIENT_IP_SOURCE).toBe("cloudflare");

    // 1. Hosted console startup check MUST pass with ONLY the chart's rendered env.
    expect(() => Effect.runSync(assertHostedConsoleStartupEffect(renderedEnv))).not.toThrow();

    // 2. Replace process.env with ONLY PATH + the exact rendered env (no undeclared secrets!).
    for (const key of Object.keys(process.env)) {
      if (key !== "PATH") delete process.env[key];
    }
    Object.assign(process.env, renderedEnv);

    const jwt = fakeJwt();
    globalThis.fetch = vi.fn(async (url, init) => {
      const u = String(url);
      if (u === "https://prod-stub.supabase.test/auth/v1/token?grant_type=password") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email?: string;
          password?: string;
        };
        if (body.password === "ProdPassword123!") {
          return new Response(
            JSON.stringify({
              access_token: jwt,
              refresh_token: "rt_prod",
              expires_in: 3600,
              user: { id: "user-prod-signin", email: body.email },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_code: "invalid_credentials",
            error_description: "Invalid login credentials",
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
      if (u.startsWith("https://prod-stub.supabase.test/auth/v1/otp?redirect_to=")) {
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.startsWith("https://prod-stub.supabase.test/auth/v1/recover?redirect_to=")) {
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u === "https://prod-stub.supabase.test/auth/v1/user") {
        return new Response("{}", { status: 401 });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const { POST: postLogin } = await import("./login/route");
    const { POST: postMagic } = await import("./magic/route");
    const { POST: postReset } = await import("./reset/route");

    const consoleOrigin = renderedEnv.CLAWQL_CONSOLE_ORIGIN!;
    const consoleHost = new URL(consoleOrigin).host;
    const clientIp = "198.51.100.42";
    const email = "daniel@ontologiql.com";

    // Wrong password exercises failed-login HMAC counter write without throwing.
    const wrongRes = await postLogin(
      new Request(`${consoleOrigin}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: consoleHost,
          origin: consoleOrigin,
          "cf-connecting-ip": clientIp,
        },
        body: JSON.stringify({ email, password: "WrongPassword!" }),
      })
    );
    expect(wrongRes.status).toBe(401);

    // Real password sign-in succeeds cleanly with ONLY the Helm-rendered env.
    const okRes = await postLogin(
      new Request(`${consoleOrigin}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: consoleHost,
          origin: consoleOrigin,
          "cf-connecting-ip": clientIp,
        },
        body: JSON.stringify({ email, password: "ProdPassword123!" }),
      })
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { ok?: boolean; email?: string };
    expect(okBody.ok).toBe(true);
    expect(okBody.email).toBe(email);

    // Magic-link and password-reset routes also succeed cleanly with ONLY the Helm-rendered env.
    const magicRes = await postMagic(
      new Request(`${consoleOrigin}/api/auth/magic`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: consoleHost,
          origin: consoleOrigin,
          "cf-connecting-ip": clientIp,
        },
        body: JSON.stringify({ email }),
      })
    );
    expect(magicRes.status).toBe(200);

    const resetRes = await postReset(
      new Request(`${consoleOrigin}/api/auth/reset`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: consoleHost,
          origin: consoleOrigin,
          "cf-connecting-ip": clientIp,
        },
        body: JSON.stringify({ email }),
      })
    );
    expect(resetRes.status).toBe(200);

    // Verify all stored auth rate-limit bucket keys used keyed HMAC (zero plaintext email/IP).
    const keys = managedRateLimitBucketKeysForTests();
    expect(keys.length).toBeGreaterThanOrEqual(6);
    for (const k of keys) {
      expect(k).toContain("hmac_v1:");
      expect(k).not.toContain(email);
      expect(k).not.toContain(clientIp);
    }
  });
});
