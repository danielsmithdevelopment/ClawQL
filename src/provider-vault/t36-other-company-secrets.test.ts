/**
 * T36 area 3 — company B, or a caller with no sign-in, tries to make the gateway use company
 * A's stored connections.
 *
 * Every tool call that needs a stored credential goes through one lookup, which takes the
 * company from the verified sign-in and never from a header or an argument. Each test shows
 * that company A gets its own credential before it checks that nobody else does.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  encryptConnectionSecret,
  mergedAuthHeadersEffect,
  resolveAwsCredentialsEffect,
  setConnectionSecretsEnvLookup,
  trimProviderCredentialEnv,
} from "clawql-auth";
import { runWithMcpRequestContext } from "clawql-core";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  invalidateOrgConnectionSecretsCache,
  prefetchOrgConnectionSecrets,
  registerOrgConnectionSecretsEnvLookup,
  resolveOrgConnectionProviderEnv,
} from "./org-connection-secrets.js";

const ENC_KEY = "a".repeat(64);

type SecretSpec = {
  readonly accountId: string;
  readonly providerId: string;
  readonly vaultProperty: string;
  readonly authMethod?: string;
  readonly secret: string;
};

function writeOrgSecrets(root: string, orgId: string, specs: readonly SecretSpec[]): void {
  const orgHome = join(root, "orgs", orgId);
  mkdirSync(join(orgHome, "Connections"), { recursive: true });
  mkdirSync(join(orgHome, "vault"), { recursive: true });
  writeFileSync(
    join(orgHome, "Connections", "accounts.json"),
    JSON.stringify({
      version: 1,
      accounts: specs.map((s) => ({
        id: s.accountId,
        connectionId: s.providerId,
        providerId: s.providerId,
        ownership: "org",
        status: "connected",
        authMethod: s.authMethod ?? "api_key",
        vaultProperty: s.vaultProperty,
        lastFour: s.secret.slice(-4),
      })),
    })
  );
  const secrets: Record<string, string> = {};
  for (const s of specs) {
    secrets[s.accountId] = encryptConnectionSecret(
      s.secret,
      { CLAWQL_CONNECTION_SECRETS_KEY: ENC_KEY, NODE_ENV: "test" },
      { orgId, accountId: s.accountId }
    );
  }
  writeFileSync(
    join(orgHome, "vault", "connection-secrets.json"),
    JSON.stringify({ version: 1, secrets })
  );
  writeFileSync(
    join(orgHome, "Connections", "registry.json"),
    JSON.stringify({
      version: 1,
      providers: [...new Set(specs.map((s) => s.providerId))],
    })
  );
}

const mergedAuthHeaders = (specLabel?: string): Record<string, string> =>
  Effect.runSync(mergedAuthHeadersEffect(specLabel));

const resolveAwsCreds = () => Effect.runSync(resolveAwsCredentialsEffect());

// Org A owns real secrets; org B owns a different, unrelated secret set.
const A_GITHUB = "ghp_orgA_github_AAAAAAAA";
const A_SLACK = "xoxb-orgA-slack-AAAAAAAA";
const A_LINEAR = "lin_api_orgA_AAAAAAAA";
const A_AWS_ID = "AKIAORGAAAAAAAAAAAAA";
const A_AWS_SECRET = "orgAsecretkeyAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const B_GITHUB = "ghp_orgB_github_BBBBBBBB";

describe("T36 — stored connections on the gateway", () => {
  const savedEnv = { ...process.env };
  let home: string | undefined;

  beforeEach(() => {
    invalidateOrgConnectionSecretsCache();
    setConnectionSecretsEnvLookup(undefined);
  });

  afterEach(() => {
    invalidateOrgConnectionSecretsCache();
    setConnectionSecretsEnvLookup(undefined);
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
    process.env = { ...savedEnv };
  });

  function bootTwoOrgs(): void {
    home = mkdtempSync(join(tmpdir(), "clawql-t36-cred-"));
    writeOrgSecrets(home, "org_a", [
      {
        accountId: "acc_a_gh",
        providerId: "github",
        vaultProperty: "githubToken",
        secret: A_GITHUB,
      },
      { accountId: "acc_a_sl", providerId: "slack", vaultProperty: "slackToken", secret: A_SLACK },
      {
        accountId: "acc_a_li",
        providerId: "linear",
        vaultProperty: "linearApiKey",
        secret: A_LINEAR,
      },
      {
        accountId: "acc_a_awsid",
        providerId: "aws",
        vaultProperty: "awsAccessKeyId",
        secret: A_AWS_ID,
      },
      {
        accountId: "acc_a_awssec",
        providerId: "aws",
        vaultProperty: "awsSecretAccessKey",
        secret: A_AWS_SECRET,
      },
    ]);
    writeOrgSecrets(home, "org_b", [
      {
        accountId: "acc_b_gh",
        providerId: "github",
        vaultProperty: "githubToken",
        secret: B_GITHUB,
      },
    ]);
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = ENC_KEY;
    process.env.NODE_ENV = "test";
    registerOrgConnectionSecretsEnvLookup();
  }

  const asOrg = <T>(orgId: string | undefined, fn: () => T): T =>
    orgId === undefined
      ? fn()
      : runWithMcpRequestContext({ tenantId: orgId, sessionId: `s_${orgId}` }, fn);

  it("positive control: org A context yields org A Bearer tokens on every provider", () => {
    bootTwoOrgs();
    asOrg("org_a", () => {
      expect(mergedAuthHeaders("github").Authorization).toBe(`Bearer ${A_GITHUB}`);
      expect(mergedAuthHeaders("slack").Authorization).toBe(`Bearer ${A_SLACK}`);
      // Linear sends the key verbatim (no Bearer prefix) per the Linear GraphQL API.
      expect(mergedAuthHeaders("linear").Authorization).toBe(A_LINEAR);
    });
  });

  it("positive control: org A context yields org A AWS SigV4 credentials", () => {
    bootTwoOrgs();
    const creds = asOrg("org_a", () => resolveAwsCreds());
    expect(creds).toBeDefined();
    expect(creds?.accessKeyId).toBe(A_AWS_ID);
    expect(creds?.secretAccessKey).toBe(A_AWS_SECRET);
  });

  it("org B context NEVER receives org A's Bearer tokens (gets its own / nothing)", () => {
    bootTwoOrgs();
    asOrg("org_b", () => {
      const gh = mergedAuthHeaders("github");
      expect(gh.Authorization).toBe(`Bearer ${B_GITHUB}`);
      expect(gh.Authorization).not.toContain("orgA");
      // Org B has no Slack/Linear connection → nothing, and never org A's.
      expect(mergedAuthHeaders("slack").Authorization).toBeUndefined();
      expect(mergedAuthHeaders("linear").Authorization).toBeUndefined();
    });
  });

  it("org B context NEVER receives org A's AWS credentials", () => {
    bootTwoOrgs();
    const creds = asOrg("org_b", () => resolveAwsCreds());
    // Org B has no AWS connection → undefined, never org A's key.
    expect(creds).toBeUndefined();
  });

  it("unauthenticated caller (no request context) gets no credential in hosted mode", () => {
    bootTwoOrgs();
    // No MCP request context => tenant unknown. Multi-tenant must refuse, never
    // fall back to any org or to process.env.
    expect(asOrg(undefined, () => mergedAuthHeaders("github")).Authorization).toBeUndefined();
    expect(asOrg(undefined, () => resolveAwsCreds())).toBeUndefined();
    expect(trimProviderCredentialEnv("CLAWQL_GITHUB_TOKEN", "GITHUB_TOKEN")).toBeUndefined();
  });

  it("process.env gateway operator token never leaks to any org", () => {
    bootTwoOrgs();
    process.env.GITHUB_TOKEN = "ghp_GATEWAY_OPERATOR_leak";
    process.env.CLAWQL_GITHUB_TOKEN = "ghp_GATEWAY_OPERATOR_leak";
    process.env.AWS_ACCESS_KEY_ID = "AKIAGATEWAYOPERATOR0";
    process.env.AWS_SECRET_ACCESS_KEY = "gatewayoperatorsecretkey000000000000000000";
    // Org B (owns github) must still get its own; the operator env is ignored.
    asOrg("org_b", () => {
      expect(mergedAuthHeaders("github").Authorization).toBe(`Bearer ${B_GITHUB}`);
      expect(resolveAwsCreds()).toBeUndefined();
    });
    // No context => still never the operator env.
    expect(asOrg(undefined, () => mergedAuthHeaders("github")).Authorization).toBeUndefined();
  });

  it("prefetching org A does not poison a later org B lookup (shared module cache)", async () => {
    bootTwoOrgs();
    // Warm org A into the module-level cache.
    await prefetchOrgConnectionSecrets("org_a", process.env, { rootHome: home });
    expect(asOrg("org_a", () => mergedAuthHeaders("github")).Authorization).toBe(
      `Bearer ${A_GITHUB}`
    );
    // Now a different tenant resolves: the cache is keyed by orgId, so org B must
    // only ever see its own secret.
    expect(asOrg("org_b", () => mergedAuthHeaders("github")).Authorization).toBe(
      `Bearer ${B_GITHUB}`
    );
  });

  it("path traversal in the request tenant id cannot read a sibling org home", () => {
    bootTwoOrgs();
    // A forged/garbled tenant like "../org_a" must be rejected by containment and
    // never resolve org A's secret.
    for (const evil of ["../org_a", "..", ".", "org_a/../org_a", "org_a/.."]) {
      const headers = asOrg(evil, () => mergedAuthHeaders("github"));
      expect(headers.Authorization).not.toBe(`Bearer ${A_GITHUB}`);
      expect(headers.Authorization).toBeUndefined();
      expect(
        resolveOrgConnectionProviderEnv(evil, process.env, { rootHome: home }).CLAWQL_GITHUB_TOKEN
      ).toBeUndefined();
    }
  });

  it("a case-variant org id does not resolve the real org's secret (AAD + path binding)", () => {
    bootTwoOrgs();
    // "ORG_A" is a distinct id; its home does not exist and its AAD differs, so
    // the lookup must not return org_a's token.
    expect(asOrg("ORG_A", () => mergedAuthHeaders("github")).Authorization).toBeUndefined();
    expect(
      resolveOrgConnectionProviderEnv("ORG_A", process.env, { rootHome: home }).CLAWQL_GITHUB_TOKEN
    ).toBeUndefined();
  });

  it("OAuth connection (oauth_code) access token is org-scoped; org B never sees org A's", () => {
    home = mkdtempSync(join(tmpdir(), "clawql-t36-oauth-"));
    const orgHome = join(home, "orgs", "org_a");
    mkdirSync(join(orgHome, "Connections"), { recursive: true });
    mkdirSync(join(orgHome, "vault"), { recursive: true });
    const googleAccess = "ya29.orgA_google_access_AAAA";
    const blob = JSON.stringify({
      kind: "oauth_token",
      token: { accessToken: googleAccess, expiresAtMs: Date.now() + 3_600_000 },
    });
    writeFileSync(
      join(orgHome, "Connections", "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acc_a_goog",
            connectionId: "google",
            providerId: "google",
            ownership: "org",
            status: "connected",
            authMethod: "oauth_code",
            vaultProperty: "googleAccessToken",
            lastFour: "AAAA",
          },
        ],
      })
    );
    writeFileSync(
      join(orgHome, "vault", "connection-secrets.json"),
      JSON.stringify({
        version: 1,
        secrets: {
          acc_a_goog: encryptConnectionSecret(
            blob,
            { CLAWQL_CONNECTION_SECRETS_KEY: ENC_KEY, NODE_ENV: "test" },
            { orgId: "org_a", accountId: "acc_a_goog" }
          ),
        },
      })
    );
    writeFileSync(
      join(orgHome, "Connections", "registry.json"),
      JSON.stringify({ version: 1, providers: ["google"] })
    );
    // org_b has no connections at all.
    mkdirSync(join(home, "orgs", "org_b", "Connections"), { recursive: true });
    writeFileSync(
      join(home, "orgs", "org_b", "Connections", "registry.json"),
      JSON.stringify({ version: 1, providers: [] })
    );
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = ENC_KEY;
    process.env.NODE_ENV = "test";
    registerOrgConnectionSecretsEnvLookup();

    // Positive control: org A resolves its own Google access token for GCP slugs.
    expect(
      resolveOrgConnectionProviderEnv("org_a", process.env, { rootHome: home })
        .CLAWQL_GOOGLE_ACCESS_TOKEN
    ).toBe(googleAccess);
    // Org B must not receive it.
    expect(
      resolveOrgConnectionProviderEnv("org_b", process.env, { rootHome: home })
        .CLAWQL_GOOGLE_ACCESS_TOKEN
    ).toBeUndefined();
  });

  it("ciphertext physically relocated into another org's vault fails to decrypt (AAD bound)", () => {
    home = mkdtempSync(join(tmpdir(), "clawql-t36-relocate-"));
    // org_a owns a real github secret.
    writeOrgSecrets(home, "org_a", [
      {
        accountId: "acc_a_gh",
        providerId: "github",
        vaultProperty: "githubToken",
        secret: A_GITHUB,
      },
    ]);
    // org_b: copy org_a's *ciphertext* under a github account id and claim it.
    const aCipher = encryptConnectionSecret(
      A_GITHUB,
      { CLAWQL_CONNECTION_SECRETS_KEY: ENC_KEY, NODE_ENV: "test" },
      { orgId: "org_a", accountId: "acc_a_gh" }
    );
    const bHome = join(home, "orgs", "org_b");
    mkdirSync(join(bHome, "Connections"), { recursive: true });
    mkdirSync(join(bHome, "vault"), { recursive: true });
    writeFileSync(
      join(bHome, "Connections", "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acc_b_steal",
            connectionId: "github",
            providerId: "github",
            ownership: "org",
            status: "connected",
            authMethod: "api_key",
            vaultProperty: "githubToken",
            lastFour: "AAAA",
          },
        ],
      })
    );
    writeFileSync(
      join(bHome, "vault", "connection-secrets.json"),
      JSON.stringify({ version: 1, secrets: { acc_b_steal: aCipher } })
    );
    writeFileSync(
      join(bHome, "Connections", "registry.json"),
      JSON.stringify({ version: 1, providers: ["github"] })
    );
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = ENC_KEY;
    process.env.NODE_ENV = "test";
    registerOrgConnectionSecretsEnvLookup();

    // Positive control: org A decrypts its own ciphertext.
    expect(
      resolveOrgConnectionProviderEnv("org_a", process.env, { rootHome: home }).CLAWQL_GITHUB_TOKEN
    ).toBe(A_GITHUB);
    // Attack: org B presents org A's ciphertext under its own home. AES-GCM AAD
    // is bound to `orgId|accountId`, so decryption fails and nothing is served.
    expect(
      resolveOrgConnectionProviderEnv("org_b", process.env, { rootHome: home }).CLAWQL_GITHUB_TOKEN
    ).toBeUndefined();
    expect(asOrg("org_b", () => mergedAuthHeaders("github")).Authorization).toBeUndefined();
  });
});
