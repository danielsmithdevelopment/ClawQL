#!/usr/bin/env node
/**
 * Production empty-org webServer for the anti-demo Playwright gate.
 *
 * - Starts a loopback Supabase `/auth/v1/user` stub with EMPTY_ORG claims
 * - Ensures a Next production build exists
 * - Spawns `next start` with NODE_ENV=production, managed surface, live data,
 *   no CLAWQL_E2E_HARNESS / CLAWQL_MANAGED_AUTH_MOCK (V1 refuse)
 * - No CLAWQL_ANTI_DEMO_EMPTY_ORG product bypass — layout resolves session via
 *   the stub + Playwright cookie only
 *
 * Playwright sets clawql-supabase-access-token = anti-demo-empty-org-token.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dashboardRoot = path.join(__dirname, "../..");
const port = Number(process.env.CLAWQL_ANTI_DEMO_PORT ?? "3042");
const stubPort = Number(process.env.CLAWQL_ANTI_DEMO_STUB_PORT ?? "3099");
const token = "anti-demo-empty-org-token";

const emptyOrgUser = {
  id: "user_empty_org_owner",
  email: "owner@neworg.test",
  app_metadata: {
    role: "Org admin",
    org_id: "org_empty_new",
    org_name: "New Organization",
    plan_label: "Free plan",
  },
  user_metadata: {
    full_name: "Empty Org Owner",
  },
};

function startSupabaseStub() {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${stubPort}`);
      if (req.method === "GET" && url.pathname === "/auth/v1/user") {
        const auth = req.headers.authorization ?? "";
        const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
        if (bearer !== token) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ msg: "invalid claim" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(emptyOrgUser));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    server.listen(stubPort, "127.0.0.1", () => {
      console.error(`[anti-demo] supabase stub on http://127.0.0.1:${stubPort}`);
      resolve(server);
    });
    server.on("error", reject);
  });
}

/**
 * Vault's KV v2 reads and writes, in memory. Hosted mode encrypts the audit log with a key
 * per organization from Vault, and refuses to write entries without one.
 */
function startVaultStub() {
  const secrets = new Map();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const reply = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const key = new URL(req.url ?? "/", "http://vault").pathname.replace(/^\/v1\//, "");
      if (key === "sys/health") return reply(200, { initialized: true, sealed: false });
      const versions = secrets.get(key) ?? [];
      if (req.method === "GET") {
        const data = versions.at(-1);
        if (!data) return reply(404, { errors: [] });
        return reply(200, { data: { data, metadata: { version: versions.length } } });
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const cas = body.options?.cas;
      if (cas !== undefined && cas !== versions.length) {
        return reply(400, {
          errors: ["check-and-set parameter did not match the current version"],
        });
      }
      secrets.set(key, [...versions, body.data ?? {}]);
      reply(200, { data: { version: versions.length + 1 } });
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function ensureBuild() {
  const nextDir = path.join(dashboardRoot, ".next");
  if (
    existsSync(path.join(nextDir, "BUILD_ID")) &&
    process.env.CLAWQL_ANTI_DEMO_FORCE_BUILD !== "1"
  ) {
    console.error("[anti-demo] reusing existing .next build");
    return;
  }
  console.error("[anti-demo] building Next production bundle…");
  await new Promise((resolve, reject) => {
    const child = spawn("npm", ["run", "build"], {
      cwd: dashboardRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_TELEMETRY_DISABLED: "1",
      },
    });
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`build exited ${code}`))
    );
  });
}

/** The org record that sign-up creates. Without it Team and Usage have nothing to read. */
async function provisionEmptyOrg(home) {
  const { createOrg } = await import("clawql-payments");
  process.env.CLAWQL_CREDITS_ENABLED = "1";
  await createOrg(
    {
      orgId: emptyOrgUser.app_metadata.org_id,
      displayName: emptyOrgUser.app_metadata.org_name,
      billingAdminTenantId: emptyOrgUser.id,
      billingAdminEmail: emptyOrgUser.email,
      planId: "internal",
    },
    { ...process.env, CLAWQL_HOME: home }
  );
}

async function main() {
  const home = mkdtempSync(path.join(tmpdir(), "clawql-anti-demo-"));
  await provisionEmptyOrg(home);
  const stub = await startSupabaseStub();
  const vault = await startVaultStub();
  await ensureBuild();

  const stubUrl = `http://127.0.0.1:${stubPort}`;
  const env = {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    CLAWQL_HOME: home,
    CLAWQL_OBSIDIAN_VAULT_PATH: home,
    CLAWQL_CONSOLE_SURFACE: "managed",
    NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: "managed",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_SUPABASE_URL: stubUrl,
    CLAWQL_SUPABASE_ANON_KEY: "anti-demo-anon",
    NEXT_PUBLIC_SUPABASE_URL: stubUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "anti-demo-anon",
    CLAWQL_CREDITS_ENABLED: "1",
    // Hosted mode, as on Cloud. These are the settings it refuses to start without.
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONSOLE_ORIGIN: `http://127.0.0.1:${port}`,
    CLAWQL_PASSKEY_RP_ID: "localhost",
    CLAWQL_RATE_LIMIT_HMAC_SECRET: "anti-demo-rate-limit-secret-0123456789",
    // Must differ from the public anon key. Hosted startup refuses a shared value.
    CLAWQL_SUPABASE_SERVICE_ROLE_KEY: "anti-demo-service-role-key",
    CLAWQL_ERASURE_TOMBSTONES_PATH: path.join(tmpdir(), "clawql-anti-demo-tombstones.json"),
    CLAWQL_CONNECTION_SECRETS_KEY: "a".repeat(64),
    VAULT_ADDR: `http://127.0.0.1:${vault.address().port}`,
    VAULT_TOKEN: "anti-demo-vault-token",
    CLAWQL_PENDING_STORE: "sqlite",
    CLAWQL_PUBLIC_GATEWAY_URL: "https://gateway.neworg.test",
    CLAWQL_WORM_ENABLED: "1",
    CLAWQL_WORM_LOCAL: "memory",
    CLAWQL_WORM_REMOTE: "memory",
    CLAWQL_WORM_RECONCILE_MS: "0",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  // Production managed must not honor harness / mock (instrumentation refuses).
  delete env.CLAWQL_E2E_HARNESS;
  delete env.CLAWQL_MANAGED_AUTH_MOCK;
  delete env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
  delete env.CLAWQL_DESKTOP_MODE;
  delete env.CLAWQL_MANAGED_ORG_ID;
  delete env.CLAWQL_ANTI_DEMO_EMPTY_ORG;

  // Docker runner still uses `next start` with output:standalone (warns, still serves).
  console.error(
    `[anti-demo] next start on http://127.0.0.1:${port} (NODE_ENV=production, supabase stub + cookie)`
  );
  const child = spawn("npx", ["next", "start", "--port", String(port), "--hostname", "127.0.0.1"], {
    cwd: dashboardRoot,
    stdio: "inherit",
    env,
  });

  const shutdown = () => {
    child.kill("SIGTERM");
    stub.close();
    vault.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  child.on("exit", (code) => {
    stub.close();
    process.exit(code ?? 1);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
