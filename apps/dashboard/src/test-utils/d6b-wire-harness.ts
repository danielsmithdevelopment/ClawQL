/**
 * D6b harness — loopback Supabase `/auth/v1/user` stub + JWT-shaped access tokens.
 * @see docs/security/dynamic-pass-d6-wire-surfaces.md Part B / C
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export type StubUser = {
  id: string;
  email: string;
  app_metadata?: Record<string, unknown>;
  user_metadata?: Record<string, unknown>;
};

export type SupabaseStub = {
  baseUrl: string;
  anonKey: string;
  /** Map bearer token → user body (or null to 401). */
  users: Map<string, StubUser | null>;
  close: () => Promise<void>;
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startSupabaseStub(): Promise<SupabaseStub> {
  const users = new Map<string, StubUser | null>();
  const anonKey = `anon-${randomBytes(8).toString("hex")}`;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/auth/v1/user") {
      const auth = req.headers.authorization ?? "";
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      const user = users.get(token);
      if (!token || user === undefined || user === null) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ msg: "invalid claim" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(user));
      return;
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/auth/v1/admin/users/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
      return;
    }
    await readBody(req);
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  // Tests that block this process for a few seconds would otherwise reuse a
  // connection the server has just closed, and sign-in would fail.
  server.keepAliveTimeout = 120_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no listen address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    anonKey,
    users,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
      }),
  };
}

/** Unverified JWT shape for accessTokenAuthTimeSec (CC2) — payload only matters. */
export function mintAccessTokenJwt(claims: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${hdr}.${payload}.sig`;
}

export async function makeClawqlHome(prefix = "clawql-d6b-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/**
 * D6b suites bind a managed org id, which turns hosted billing rules on.
 * Those test orgs use the internal plan. Customers cannot get that plan.
 */
export async function provisionInternalWireOrg(...orgIds: string[]): Promise<void> {
  const { createOrg, getOrg } = await import("clawql-payments");
  const previousCredits = process.env.CLAWQL_CREDITS_ENABLED;
  process.env.CLAWQL_CREDITS_ENABLED = "1";
  try {
    for (const orgId of orgIds) {
      if (await getOrg(orgId)) continue;
      await createOrg({
        orgId,
        billingAdminTenantId: "wire-admin",
        billingAdminEmail: "wire-admin@example.test",
        planId: "internal",
      });
    }
  } finally {
    if (previousCredits === undefined) delete process.env.CLAWQL_CREDITS_ENABLED;
    else process.env.CLAWQL_CREDITS_ENABLED = previousCredits;
  }
}

/** Once a wire org record exists, console auth requires an active membership. */
export async function ensureInternalWireMember(input: {
  orgId: string;
  userId: string;
  email: string;
  orgRole?: "billing_admin" | "manager" | "member";
}): Promise<void> {
  const { addOrgMember } = await import("clawql-payments");
  const previousCredits = process.env.CLAWQL_CREDITS_ENABLED;
  process.env.CLAWQL_CREDITS_ENABLED = "1";
  try {
    await addOrgMember({
      orgId: input.orgId,
      actorTenantId: "wire-admin",
      memberTenantId: input.userId,
      allocationRoleId: "staff",
      orgRole: input.orgRole ?? "member",
      email: input.email,
      bypassSeatCheck: true,
    });
  } finally {
    if (previousCredits === undefined) delete process.env.CLAWQL_CREDITS_ENABLED;
    else process.env.CLAWQL_CREDITS_ENABLED = previousCredits;
  }
}

export function applyManagedEnv(input: {
  home: string;
  stub: SupabaseStub;
  extra?: Record<string, string | undefined>;
}): void {
  process.env.CLAWQL_HOME = input.home;
  process.env.CLAWQL_OBSIDIAN_VAULT_PATH = input.home;
  process.env.CLAWQL_CONSOLE_SURFACE = "managed";
  process.env.NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE = "managed";
  process.env.NEXT_PUBLIC_SUPABASE_URL = input.stub.baseUrl;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = input.stub.anonKey;
  process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
  process.env.CLAWQL_PENDING_STORE = "sqlite";
  process.env.CLAWQL_WORM_ENABLED = "1";
  process.env.CLAWQL_WORM_LOCAL = "memory";
  process.env.CLAWQL_WORM_REMOTE = "memory";
  process.env.CLAWQL_WORM_RECONCILE_MS = "0";
  process.env.NODE_ENV = "development";
  delete process.env.CLAWQL_E2E_HARNESS;
  delete process.env.CLAWQL_MANAGED_AUTH_MOCK;
  delete process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
  delete process.env.CLAWQL_DESKTOP_MODE;
  delete process.env.CLAWQL_MANAGED_ORG_ID;
  for (const [k, v] of Object.entries(input.extra ?? {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

export function managedRequest(
  token: string,
  init: RequestInit & { host?: string } = {}
): Request {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("content-type", "application/json");
  headers.set("host", init.host ?? "127.0.0.1:3040");
  return new Request("http://127.0.0.1:3040/api/managed/review", {
    ...init,
    headers,
  });
}

export async function parkHighRiskChange(home: string, operationId = "patchItem"): Promise<string> {
  const { parkMandateExecute } = await import("clawql-api");
  const parked = await parkMandateExecute({
    operationId,
    args: { id: `d6b-${Date.now()}` },
    risk: {
      level: "HIGH",
      policy: "mandate",
      source: "spec-default",
      reason: "d6b-wire",
    },
    home,
  });
  return parked.executionId;
}

export async function writeMarker(home: string, name: string, body: string): Promise<void> {
  await writeFile(join(home, name), body, "utf8");
}
