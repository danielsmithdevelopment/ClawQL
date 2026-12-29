import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertSafeTestInternalOrgEnv, parseArgs } from "./create-test-internal-org.mjs";

const SAFE_LOCAL_ENV = Object.freeze({
  CLAWQL_ALLOW_TEST_INTERNAL_ORG: "1",
  CLAWQL_CONSOLE_ORIGIN: "http://127.0.0.1:23040",
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:29999",
  CLAWQL_STATE_DATABASE_URL:
    "postgresql://clawql_state_app:clawql_state_app_pw@127.0.0.1:25432/clawql_journey",
  CLAWQL_STATE_SYSTEM_DATABASE_URL:
    "postgresql://clawql_state_system_login:clawql_state_system_pw@127.0.0.1:25432/clawql_journey",
});

describe("create-test-internal-org production refusal guards", () => {
  it("refuses when CLAWQL_ALLOW_TEST_INTERNAL_ORG is not explicitly enabled", () => {
    assert.throws(
      () => assertSafeTestInternalOrgEnv({ CLAWQL_CONSOLE_ORIGIN: "http://127.0.0.1:23040" }),
      /CLAWQL_ALLOW_TEST_INTERNAL_ORG=1/
    );
  });

  it("refuses when NODE_ENV=production without explicit isolated test flag", () => {
    assert.throws(
      () =>
        assertSafeTestInternalOrgEnv({
          ...SAFE_LOCAL_ENV,
          NODE_ENV: "production",
        }),
      /NODE_ENV=production/
    );
    assert.doesNotThrow(() =>
      assertSafeTestInternalOrgEnv({
        ...SAFE_LOCAL_ENV,
        NODE_ENV: "production",
        CLAWQL_TEST_INTERNAL_ORG_ISOLATED: "1",
      })
    );
  });

  it("refuses production ontologiql.com and clawql.com console origins even with all test flags set", () => {
    for (const origin of [
      "https://cloud.ontologiql.com",
      "https://ontologiql.com",
      "https://staging.ontologiql.com",
      "https://app.clawql.com",
      "https://clawql.com",
    ]) {
      assert.throws(
        () =>
          assertSafeTestInternalOrgEnv({
            ...SAFE_LOCAL_ENV,
            CLAWQL_TEST_INTERNAL_ORG_ISOLATED: "1",
            CLAWQL_CONSOLE_ORIGIN: origin,
          }),
        /production\/hosted domain/i,
        origin
      );
    }
  });

  it("refuses hosted Supabase project URLs and remote Postgres hosts", () => {
    assert.throws(
      () =>
        assertSafeTestInternalOrgEnv({
          ...SAFE_LOCAL_ENV,
          NEXT_PUBLIC_SUPABASE_URL: "https://abcdefg.supabase.co",
        }),
      /production\/hosted domain/i
    );
    assert.throws(
      () =>
        assertSafeTestInternalOrgEnv({
          ...SAFE_LOCAL_ENV,
          CLAWQL_STATE_DATABASE_URL:
            "postgresql://user:pass@prod-db.us-east-1.rds.amazonaws.com:5432/clawql",
        }),
      /non-local host/i
    );
  });

  it("refuses inside Kubernetes or hosted cloud runtimes", () => {
    assert.throws(
      () =>
        assertSafeTestInternalOrgEnv({
          ...SAFE_LOCAL_ENV,
          KUBERNETES_SERVICE_HOST: "10.96.0.1",
        }),
      /hosted\/cloud runtime/i
    );
    assert.throws(
      () =>
        assertSafeTestInternalOrgEnv({
          ...SAFE_LOCAL_ENV,
          VERCEL: "1",
        }),
      /hosted\/cloud runtime/i
    );
  });

  it("refuses harness and auth-mock flags", () => {
    for (const flag of [
      "CLAWQL_E2E_HARNESS",
      "CLAWQL_MANAGED_AUTH_MOCK",
      "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    ]) {
      assert.throws(
        () =>
          assertSafeTestInternalOrgEnv({
            ...SAFE_LOCAL_ENV,
            [flag]: "1",
          }),
        new RegExp(flag)
      );
    }
  });

  it("refuses any plan other than internal", () => {
    assert.throws(
      () => assertSafeTestInternalOrgEnv(SAFE_LOCAL_ENV, { planId: "free" }),
      /only provisions the "internal" plan/i
    );
    assert.throws(
      () => assertSafeTestInternalOrgEnv(SAFE_LOCAL_ENV, { planId: "team" }),
      /only provisions the "internal" plan/i
    );
  });

  it("allows isolated local loopback and compose-local test configuration", () => {
    assert.doesNotThrow(() => assertSafeTestInternalOrgEnv(SAFE_LOCAL_ENV));
    assert.doesNotThrow(() =>
      assertSafeTestInternalOrgEnv({
        CLAWQL_ALLOW_TEST_INTERNAL_ORG: "1",
        CLAWQL_CONSOLE_ORIGIN: "http://127.0.0.1:23042",
        CLAWQL_SUPABASE_URL: "http://supabase-auth:9999",
        CLAWQL_STATE_DATABASE_URL: "postgresql://clawql_state_app:pw@postgres:5432/clawql_journey",
      })
    );
  });

  it("parses CLI flags cleanly", () => {
    const parsed = parseArgs([
      "--org-id",
      "org_a",
      "--org-name",
      "Org A",
      "--email",
      "Admin@Example.Local",
      "--password",
      "SecretPass123!",
    ]);
    assert.equal(parsed.orgId, "org_a");
    assert.equal(parsed.orgName, "Org A");
    assert.equal(parsed.email, "admin@example.local");
    assert.equal(parsed.planId, "internal");
  });
});
