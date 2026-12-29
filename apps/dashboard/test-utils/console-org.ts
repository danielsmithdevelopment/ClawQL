/**
 * One hosted org for tests that call console route handlers in this process and
 * keep state in Postgres, next to a gateway started by `gateway-harness`.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetOrgAuditKeyCacheForTests,
  resetStatePostgresPoolForTests,
  truncateStateTableForTests,
} from "clawql-core";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  managedRequest,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
} from "@/test-utils/d6b-wire-harness";

export type ConsoleOrgRole = "Billing admin" | "Approver" | "Member";

export type ConsoleOrg = {
  readonly consoleHome: string;
  readonly gatewayHome: string;
  /** State, tenant and encryption settings the gateway must share with the console. */
  readonly sharedEnv: NodeJS.ProcessEnv;
  /** Env for `startGateway`: the shared settings on the gateway's own disk. */
  readonly gatewayEnv: NodeJS.ProcessEnv;
  readonly signIn: (
    userId: string,
    input: {
      readonly role: ConsoleOrgRole;
      readonly orgId?: string;
      readonly authAgeSeconds?: number;
    }
  ) => Promise<string>;
  /** Create an API key through the console route. Returns the full key and its id. */
  readonly issueKey: (
    token: string,
    scope?: readonly string[]
  ) => Promise<{ readonly secret: string; readonly id: string }>;
  readonly close: () => Promise<void>;
};

/** Local default. The Postgres suite deletes the admin URL before each file. */
const defaultAdminDbUrl =
  "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state";

export async function startConsoleOrg(input: {
  readonly orgIds: readonly string[];
  readonly consoleEnv?: Record<string, string | undefined>;
  readonly sharedEnv?: Record<string, string | undefined>;
}): Promise<ConsoleOrg> {
  const savedEnv = { ...process.env };
  // Lock and truncate need the table owner. Pass that URL only into those calls.
  // The console and the gateway keep the app login.
  const adminEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_STATE_DATABASE_ADMIN_URL:
      process.env.CLAWQL_STATE_DATABASE_ADMIN_URL?.trim() || defaultAdminDbUrl,
  };
  await acquireStatePostgresTestLock(adminEnv);
  await resetStatePostgresPoolForTests();
  await truncateStateTableForTests(adminEnv);
  resetOrgAuditKeyCacheForTests();

  const stub = await startSupabaseStub();
  const consoleHome = await mkdtemp(join(tmpdir(), "clawql-org-console-"));
  const gatewayHome = await mkdtemp(join(tmpdir(), "clawql-org-gateway-"));
  const sharedEnv: Record<string, string | undefined> = {
    CLAWQL_STATE_HOME: `console-org-${randomBytes(4).toString("hex")}`,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONNECTION_SECRETS_KEY: randomBytes(32).toString("hex"),
    CLAWQL_DEV_AUDIT_KEY: "console-org-test-dev-audit-key",
    CLAWQL_STATE_DATABASE_URL: process.env.CLAWQL_STATE_DATABASE_URL,
    CLAWQL_STATE_SYSTEM_DATABASE_URL: process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL,
    VAULT_TOKEN: undefined,
    ...input.sharedEnv,
  };
  applyManagedEnv({
    home: consoleHome,
    stub,
    extra: { ...sharedEnv, CLAWQL_CREDITS_ENABLED: "1", ...input.consoleEnv },
  });
  await provisionInternalWireOrg(...input.orgIds);

  const signIn: ConsoleOrg["signIn"] = async (userId, options) => {
    const orgId = options.orgId ?? input.orgIds[0]!;
    const token = mintAccessTokenJwt({
      sub: userId,
      jti: randomBytes(4).toString("hex"),
      auth_time: Math.floor(Date.now() / 1000) - (options.authAgeSeconds ?? 0),
    });
    const email = `${userId}@example.test`;
    stub.users.set(token, {
      id: userId,
      email,
      app_metadata: { role: options.role, org_id: orgId, org_name: orgId },
    });
    await ensureInternalWireMember({
      orgId,
      userId,
      email,
      orgRole: options.role === "Billing admin" ? "billing_admin" : "member",
    });
    return token;
  };

  return {
    consoleHome,
    gatewayHome,
    sharedEnv,
    gatewayEnv: {
      ...sharedEnv,
      CLAWQL_HOME: gatewayHome,
      CLAWQL_OBSIDIAN_VAULT_PATH: gatewayHome,
      CLAWQL_ERASURE_TOMBSTONES_PATH: join(tmpdir(), "clawql-test-tombstones", "t.json"),
    },
    signIn,
    issueKey: async (token, scope = ["execute", "search", "memory"]) => {
      const { POST } = await import("@/app/api/managed/keys/route");
      const res = await POST(
        managedRequest(token, { method: "POST", body: JSON.stringify({ name: "agent", scope }) })
      );
      if (res.status !== 200) throw new Error(`key was not issued: ${await res.text()}`);
      const body = (await res.json()) as { secret: string; key: { id: string } };
      return { secret: body.secret, id: body.key.id };
    },
    close: async () => {
      await stub.close();
      await truncateStateTableForTests(adminEnv);
      await resetStatePostgresPoolForTests();
      await releaseStatePostgresTestLock();
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) delete process.env[key];
      }
      Object.assign(process.env, savedEnv);
      await rm(consoleHome, { recursive: true, force: true });
      await rm(gatewayHome, { recursive: true, force: true });
    },
  };
}
