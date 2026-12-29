/**
 * T36 area 3 — the console's own reader of stored connections, which gives Agent Chat its
 * GitHub token and model keys. Each stored secret is locked to one company and one account,
 * so company A's encrypted secret is useless when it is copied to company B.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encryptConnectionSecret } from "clawql-auth";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  plantFile,
  stateUrls,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { materializeOrgConnectionVaultDataEffect } from "@/lib/managed/live/connection-accounts";

const ENC_KEY = "b".repeat(64);
const ENC_ENV = { CLAWQL_CONNECTION_SECRETS_KEY: ENC_KEY, NODE_ENV: "test" } as NodeJS.ProcessEnv;

const A_GITHUB = "ghp_consoleA_github_AAAA";
const B_GITHUB = "ghp_consoleB_github_BBBB";

async function writeGithubAccount(
  root: string,
  orgId: string,
  accountId: string,
  cipher: string
): Promise<string> {
  const orgHome = join(root, "orgs", orgId);
  mkdirSync(join(orgHome, "Connections"), { recursive: true });
  mkdirSync(join(orgHome, "vault"), { recursive: true });
  await plantFile(
    join(orgHome, "Connections", "accounts.json"),
    JSON.stringify({
      version: 1,
      accounts: [
        {
          id: accountId,
          connectionId: "github",
          providerId: "github",
          ownership: "org",
          status: "connected",
          authMethod: "api_key",
          vaultProperty: "githubToken",
          lastFour: "AAAA",
        },
      ],
    }),
    { ...stateUrls(), CLAWQL_HOME: root }
  );
  writeFileSync(
    join(orgHome, "vault", "connection-secrets.json"),
    JSON.stringify({ version: 1, secrets: { [accountId]: cipher } })
  );
  return orgHome;
}

describe("T36 — stored connections on the console", () => {
  let root: string | undefined;
  const stateEnv = (): NodeJS.ProcessEnv => ({ ...ENC_ENV, ...stateUrls(), CLAWQL_HOME: root });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "clawql-t36-conn-"));
  });
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it("positive control: each org reads only its own GitHub token", async () => {
    const aCipher = encryptConnectionSecret(A_GITHUB, ENC_ENV, {
      orgId: "org_a",
      accountId: "acc_a",
    });
    const bCipher = encryptConnectionSecret(B_GITHUB, ENC_ENV, {
      orgId: "org_b",
      accountId: "acc_b",
    });
    const aHome = await writeGithubAccount(root!, "org_a", "acc_a", aCipher);
    const bHome = await writeGithubAccount(root!, "org_b", "acc_b", bCipher);

    const a = await Effect.runPromise(
      materializeOrgConnectionVaultDataEffect({ orgHome: aHome, orgId: "org_a", env: stateEnv() })
    );
    const b = await Effect.runPromise(
      materializeOrgConnectionVaultDataEffect({ orgHome: bHome, orgId: "org_b", env: stateEnv() })
    );
    expect(a.vault.githubToken).toBe(A_GITHUB);
    expect(b.vault.githubToken).toBe(B_GITHUB);
    expect(a.vault.githubToken).not.toBe(b.vault.githubToken);
  });

  it("org A's ciphertext under org B's id/home fails to decrypt (AAD bound, no leak)", async () => {
    // org A ciphertext, bound to orgId=org_a.
    const aCipher = encryptConnectionSecret(A_GITHUB, ENC_ENV, {
      orgId: "org_a",
      accountId: "acc_a",
    });
    // Attacker copies it into org B's home under an org B account id.
    const bHome = await writeGithubAccount(root!, "org_b", "acc_b", aCipher);
    const b = await Effect.runPromise(
      materializeOrgConnectionVaultDataEffect({ orgHome: bHome, orgId: "org_b", env: stateEnv() })
    );
    expect(b.vault.githubToken).toBeUndefined();
    expect(b.decryptFailures).toContain("acc_b");
  });

  it("reading org B's home while claiming org A's id (wrong AAD) yields nothing", async () => {
    const bCipher = encryptConnectionSecret(B_GITHUB, ENC_ENV, {
      orgId: "org_b",
      accountId: "acc_b",
    });
    const bHome = await writeGithubAccount(root!, "org_b", "acc_b", bCipher);
    // Materialize org_b's home but pass orgId=org_a as the AAD → decrypt must fail.
    const mismatched = await Effect.runPromise(
      materializeOrgConnectionVaultDataEffect({ orgHome: bHome, orgId: "org_a", env: stateEnv() })
    );
    expect(mismatched.vault.githubToken).toBeUndefined();
    expect(mismatched.decryptFailures).toContain("acc_b");
  });
});
