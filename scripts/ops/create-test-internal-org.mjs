#!/usr/bin/env node
/**
 * Test-only CLI command that creates an organization on the `internal` plan
 * (linked to a local Supabase Auth user) in Postgres `clawql_state`.
 *
 * STRICTLY REFUSED in production. Never exposed as an HTTP endpoint.
 *
 * Usage:
 *   CLAWQL_ALLOW_TEST_INTERNAL_ORG=1 node scripts/ops/create-test-internal-org.mjs \
 *     --org-name "Journey Org A" \
 *     --email "org-a@journey.local" \
 *     --password "JourneyPassword123!"
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

export const INTERNAL_PLAN_ID = "internal";

const ALLOWED_LOCAL_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "postgres",
  "console",
  "console-2",
  "console-v2",
  "console-tls",
  "console-tls-ha",
  "caddy-lb",
  "gateway",
  "gateway-2",
  "supabase-auth",
  "gotrue",
]);

const FORBIDDEN_PROD_DOMAIN_RE =
  /(?:^|\.)(?:ontologiql\.com|clawql\.com|supabase\.co|supabase\.in|supabase\.net)$/i;

const FORBIDDEN_CLOUD_RUNTIME_ENVS = [
  "KUBERNETES_SERVICE_HOST",
  "VERCEL",
  "RAILWAY_ENVIRONMENT",
  "FLY_APP_NAME",
  "AWS_EXECUTION_ENV",
  "ECS_CONTAINER_METADATA_URI",
  "GOOGLE_CLOUD_PROJECT",
];

const FORBIDDEN_HARNESS_ENVS = [
  "CLAWQL_E2E_HARNESS",
  "CLAWQL_MANAGED_AUTH_MOCK",
  "CLAWQL_DESKTOP_MANAGED_FIXTURE",
];

const CHECKED_URL_ENVS = [
  "CLAWQL_CONSOLE_ORIGIN",
  "NEXT_PUBLIC_SUPABASE_URL",
  "CLAWQL_SUPABASE_URL",
  "CLAWQL_PUBLIC_GATEWAY_URL",
  "CLAWQL_MANAGED_GATEWAY_URL",
  "CLAWQL_STATE_DATABASE_URL",
  "CLAWQL_STATE_SYSTEM_DATABASE_URL",
];

function hostnameFromUrl(raw, envName) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Refusing to run: ${envName} is not a valid URL (${value})`);
  }
  return parsed.hostname.toLowerCase();
}

/**
 * Fail-closed production guard. Throws on any production, cloud, hosted-domain,
 * harness, or non-local configuration.
 */
export function assertSafeTestInternalOrgEnv(env = process.env, opts = {}) {
  if (env.CLAWQL_ALLOW_TEST_INTERNAL_ORG !== "1") {
    throw new Error(
      "Refusing to create a test internal-plan org: set CLAWQL_ALLOW_TEST_INTERNAL_ORG=1 on an isolated local test server."
    );
  }

  for (const name of FORBIDDEN_HARNESS_ENVS) {
    const v = String(env[name] ?? "")
      .trim()
      .toLowerCase();
    if (v === "1" || v === "true") {
      throw new Error(
        `Refusing to run with ${name}=${env[name]}: test internal-org seeding never runs with harness or mock flags.`
      );
    }
  }

  for (const name of FORBIDDEN_CLOUD_RUNTIME_ENVS) {
    if (String(env[name] ?? "").trim()) {
      throw new Error(
        `Refusing to run in hosted/cloud runtime (${name} is set). This command is strictly for isolated local test servers.`
      );
    }
  }

  const nodeEnv = String(env.NODE_ENV ?? "")
    .trim()
    .toLowerCase();
  if (nodeEnv === "production" && env.CLAWQL_TEST_INTERNAL_ORG_ISOLATED !== "1") {
    throw new Error(
      "Refusing to run with NODE_ENV=production without explicit isolated test flag CLAWQL_TEST_INTERNAL_ORG_ISOLATED=1."
    );
  }

  if (opts.planId && opts.planId !== INTERNAL_PLAN_ID) {
    throw new Error(
      `Refusing plan "${opts.planId}": this test-only command only provisions the "${INTERNAL_PLAN_ID}" plan.`
    );
  }

  for (const envName of CHECKED_URL_ENVS) {
    const raw = env[envName];
    if (!raw || !String(raw).trim()) continue;
    const host = hostnameFromUrl(raw, envName);
    if (!host) continue;
    if (FORBIDDEN_PROD_DOMAIN_RE.test(host)) {
      throw new Error(
        `Refusing to run against production/hosted domain: ${envName} points to "${host}".`
      );
    }
    if (!ALLOWED_LOCAL_HOSTS.has(host)) {
      throw new Error(
        `Refusing to run against non-local host: ${envName} points to "${host}". Only loopback and local compose hosts are allowed.`
      );
    }
  }
}

export function parseArgs(argv) {
  const out = {
    orgId: "",
    orgName: "",
    email: "",
    password: "",
    displayName: "",
    planId: INTERNAL_PLAN_ID,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--org-id" && next !== undefined) {
      out.orgId = next.trim();
      i++;
    } else if (arg === "--org-name" && next !== undefined) {
      out.orgName = next.trim();
      i++;
    } else if (arg === "--email" && next !== undefined) {
      out.email = next.trim().toLowerCase();
      i++;
    } else if (arg === "--password" && next !== undefined) {
      out.password = next;
      i++;
    } else if (arg === "--display-name" && next !== undefined) {
      out.displayName = next.trim();
      i++;
    } else if (arg === "--plan" && next !== undefined) {
      out.planId = next.trim();
      i++;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return out;
}

async function importClawqlPayments() {
  const candidates = [
    "/packages/clawql-payments/dist/index.js",
    join(repoRoot, "packages/clawql-payments/dist/index.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return import(pathToFileURL(candidate).href);
    }
  }
  return import("clawql-payments");
}

async function createSupabaseAdminUser({
  supabaseUrl,
  serviceRoleKey,
  email,
  password,
  orgId,
  orgName,
  displayName,
}) {
  const base = supabaseUrl.replace(/\/$/, "");
  const res = await fetch(`${base}/auth/v1/admin/users`, {
    method: "POST",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      app_metadata: {
        org_id: orgId,
        org_name: orgName,
        role: "Billing admin",
        plan: "internal plan",
        plan_label: "Internal plan",
      },
      user_metadata: {
        full_name: displayName || orgName,
      },
    }),
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new Error(
      `Local Supabase Auth admin user creation failed (${res.status}): ${text.slice(0, 300)}`
    );
  }
  const userId = String(body?.id ?? body?.user?.id ?? "").trim();
  if (!userId) {
    throw new Error(`Local Supabase Auth response missing user id: ${text.slice(0, 200)}`);
  }
  return { userId, email: String(body?.email ?? body?.user?.email ?? email).trim() };
}

export async function createTestInternalOrg(opts, env = process.env) {
  assertSafeTestInternalOrgEnv(env, opts);

  const email = String(opts.email ?? "")
    .trim()
    .toLowerCase();
  const password = String(opts.password || env.CLAWQL_TEST_ORG_PASSWORD || "");
  const orgName =
    String(opts.orgName ?? "").trim() || `Journey Org ${randomBytes(3).toString("hex")}`;
  const orgId =
    String(opts.orgId ?? "")
      .trim()
      .toLowerCase() || `org_test_${randomBytes(6).toString("hex")}`;
  const displayName = String(opts.displayName ?? "").trim() || orgName;

  if (!email || !email.includes("@")) {
    throw new Error("--email is required and must be a valid email address");
  }
  if (!password || password.length < 8) {
    throw new Error("--password (or CLAWQL_TEST_ORG_PASSWORD) must be at least 8 characters");
  }

  const supabaseUrl = (env.CLAWQL_SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceRoleKey = (env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      "Local Supabase Auth requires CLAWQL_SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and CLAWQL_SUPABASE_SERVICE_ROLE_KEY."
    );
  }

  const createdUser = await createSupabaseAdminUser({
    supabaseUrl,
    serviceRoleKey,
    email,
    password,
    orgId,
    orgName,
    displayName,
  });

  const payments = await importClawqlPayments();
  const provisioningEnv = {
    ...env,
    CLAWQL_CREDITS_ENABLED: "1",
  };
  const org = await payments.createOrg(
    {
      orgId,
      displayName: orgName,
      billingAdminTenantId: createdUser.userId,
      billingAdminEmail: createdUser.email,
      planId: INTERNAL_PLAN_ID,
      createdVia: "enterprise_sales",
      billingMode: "credits_only",
    },
    provisioningEnv
  );

  return {
    orgId: org.orgId,
    orgName: org.displayName,
    planId: org.planId,
    userId: createdUser.userId,
    email: createdUser.email,
  };
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  (async () => {
    try {
      const opts = parseArgs(process.argv.slice(2));
      const result = await createTestInternalOrg(opts, process.env);
      process.stdout.write(`${JSON.stringify(result)}\n`, () => {
        process.exit(0);
      });
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  })();
}
