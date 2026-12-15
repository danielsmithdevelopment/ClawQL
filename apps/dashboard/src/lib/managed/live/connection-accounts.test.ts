import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decryptConnectionSecret } from "clawql-auth";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

import {
  addOrRotateConnectionAccountEffect,
  CONNECTION_SECRETS_REL_PATH,
  enableConnectionProviderEffect,
  listConnectionAccountsEffect,
  materializeOrgConnectionVaultDataEffect,
  removeConnectionAccountEffect,
} from "./connection-accounts";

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

describe("connection accounts live layer", () => {
  let home: string | undefined;
  const key = "b".repeat(64);

  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
    home = undefined;
  });

  it("adds an encrypted account, returns lastFour only, and materializes for gateway", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-conn-acc-"));
    const orgId = "org_conn_add";
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      NODE_ENV: "test",
    };
    const session = freshSession(orgId);

    await Effect.runPromise(
      enableConnectionProviderEffect({ session, providerId: "github", env }),
    );

    const added = await Effect.runPromise(
      addOrRotateConnectionAccountEffect({
        session,
        providerId: "github",
        secret: "ghp_example_secret_token_WXYZ",
        handle: "work-bot",
        ownership: "org",
        env,
      }),
    );

    expect(added.lastFour).toBe("WXYZ");
    expect(JSON.stringify(added)).not.toContain("ghp_example_secret_token_WXYZ");

    const listed = await Effect.runPromise(
      listConnectionAccountsEffect({ orgId, env }),
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.lastFour).toBe("WXYZ");

    const secretsRaw = await readFile(
      join(home, "orgs", orgId, CONNECTION_SECRETS_REL_PATH),
      "utf8",
    );
    expect(secretsRaw).not.toContain("ghp_example_secret_token_WXYZ");
    expect(secretsRaw).toContain("clawql-conn-v1:");

    const cipher = JSON.parse(secretsRaw).secrets[added.account.id] as string;
    expect(
      decryptConnectionSecret(cipher, env, {
        orgId,
        accountId: added.account.id,
      }),
    ).toBe("ghp_example_secret_token_WXYZ");
    expect(() =>
      decryptConnectionSecret(cipher, env, {
        orgId: "org_other",
        accountId: added.account.id,
      }),
    ).toThrow();

    const materialized = await Effect.runPromise(
      materializeOrgConnectionVaultDataEffect({
        orgHome: join(home, "orgs", orgId),
        orgId,
        env,
      }),
    );
    expect(materialized.vault.githubToken).toBe("ghp_example_secret_token_WXYZ");
    expect(materialized.decryptFailures).toEqual([]);

    await Effect.runPromise(
      removeConnectionAccountEffect({
        session,
        accountId: added.account.id,
        env,
      }),
    );
    const after = await Effect.runPromise(listConnectionAccountsEffect({ orgId, env }));
    expect(after).toHaveLength(0);
    const secretsAfter = JSON.parse(
      await readFile(join(home, "orgs", orgId, CONNECTION_SECRETS_REL_PATH), "utf8"),
    ) as { secrets: Record<string, string> };
    expect(secretsAfter.secrets[added.account.id]).toBeUndefined();
  });

  it("requires a fresh sign-in to add", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-conn-stale-"));
    const orgId = "org_conn_stale";
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      NODE_ENV: "test",
    };
    const staleAuth = Math.floor(Date.now() / 1000) - 600;
    const payload = Buffer.from(JSON.stringify({ auth_time: staleAuth })).toString("base64url");
    const session = {
      ...MOCK_MANAGED_SESSION,
      orgId,
      role: "Billing admin",
      mode: "live" as const,
      accessToken: `hdr.${payload}.sig`,
    };

    await expect(
      Effect.runPromise(
        enableConnectionProviderEffect({ session, providerId: "github", env }),
      ),
    ).rejects.toMatchObject({ code: "reauthentication_required" });
  });
});
