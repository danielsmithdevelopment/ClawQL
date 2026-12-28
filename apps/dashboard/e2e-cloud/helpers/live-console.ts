/**
 * A production console with a real org, real members and no API mocks.
 *
 * The anti-demo gate stubs every managed API, so it cannot show what a screen does with saved
 * data. This helper starts `next start` on its own port and its own empty home, so a spec can
 * upload, approve and delete without touching the other specs. Only the sign-in provider and the
 * model provider are fakes.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Browser, BrowserContext, Page } from "@playwright/test";

const dashboardRoot = path.join(__dirname, "../..");

export type LivePerson = {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly token: string;
};

export type LiveConsole = {
  readonly origin: string;
  readonly home: string;
  readonly orgHome: string;
  readonly orgId: string;
  /** Request bodies the fake model provider received. */
  readonly modelRequests: string[];
  /** The next answers the fake model gives. It answers `ok` when the list is empty. */
  readonly modelAnswers: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly addPerson: (input: {
    readonly userId: string;
    readonly name: string;
    readonly role: "Org admin" | "Approver" | "Member";
  }) => Promise<LivePerson>;
  /** A signed-in browser. `passkey: true` adds a virtual authenticator that approves prompts. */
  readonly open: (
    browser: Browser,
    person: LivePerson,
    options?: { readonly passkey?: boolean }
  ) => Promise<{ readonly context: BrowserContext; readonly page: Page }>;
  readonly log: () => string;
  readonly close: () => Promise<void>;
};

function listen(server: Server): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
  );
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  const port = await new Promise<number>((resolve) =>
    probe.listen(0, "127.0.0.1", () => resolve((probe.address() as AddressInfo).port))
  );
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const JWT_SECRET = "live-console-supabase-jwt-secret-0123456789";

/** Signed the way Supabase signs access tokens. Deleting an org verifies the signature. */
function accessToken(issuer: string, userId: string, email: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const signed = `${part({ alg: "HS256", typ: "JWT" })}.${part({
    iss: `${issuer}/auth/v1`,
    aud: "authenticated",
    role: "authenticated",
    sub: userId,
    email,
    auth_time: now,
    iat: now,
    exp: now + 3600,
  })}`;
  return `${signed}.${createHmac("sha256", JWT_SECRET).update(signed).digest("base64url")}`;
}

function startModelProvider(requests: string[], answers: string[]): Server {
  return createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const send = (value: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "GET") return send({ data: [{ id: "fake-model", object: "model" }] });
      requests.push(body);
      const text = answers.shift() ?? "ok";
      const streamed = /"stream"\s*:\s*true/.test(body);
      if (!streamed) {
        return send({
          content: [{ type: "text", text }],
          choices: [{ index: 0, message: { role: "assistant", content: text } }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1, prompt_tokens: 1, completion_tokens: 1 },
        });
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (value: { type: string }) =>
        res.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
      if (req.url?.includes("/messages")) {
        event({ type: "content_block_delta", delta: { type: "text_delta", text } } as never);
        event({ type: "message_delta", delta: { stop_reason: "end_turn" } } as never);
        event({ type: "message_stop" });
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`
        );
        res.write("data: [DONE]\n\n");
      }
      res.end();
    });
  });
}

export async function startLiveConsole(orgId: string): Promise<LiveConsole> {
  const home = await mkdtemp(path.join(tmpdir(), "clawql-live-console-"));
  const users = new Map<string, unknown>();
  const signIn = createServer((req, res) => {
    const token = (req.headers.authorization ?? "").replace(/^bearer /i, "");
    const user = req.url?.startsWith("/auth/v1/user") ? users.get(token) : undefined;
    res.writeHead(user ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(user ?? { msg: "invalid claim" }));
  });
  const modelRequests: string[] = [];
  const modelAnswers: string[] = [];
  const model = startModelProvider(modelRequests, modelAnswers);
  const signInUrl = `http://127.0.0.1:${await listen(signIn)}`;
  const modelUrl = `http://127.0.0.1:${await listen(model)}`;
  const port = await freePort();
  const origin = `http://localhost:${port}`;

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "production",
    PORT: String(port),
    CLAWQL_HOME: home,
    CLAWQL_OBSIDIAN_VAULT_PATH: home,
    CLAWQL_CONSOLE_SURFACE: "managed",
    NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: "managed",
    CLAWQL_CONSOLE_ORIGIN: origin,
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_MANAGED_ORG_ID: orgId,
    CLAWQL_SUPABASE_URL: signInUrl,
    CLAWQL_SUPABASE_ANON_KEY: "live-console-anon",
    CLAWQL_ENABLE_SUPABASE: "1",
    CLAWQL_SUPABASE_JWT_SECRET: JWT_SECRET,
    CLAWQL_SUPABASE_JWKS_URL: "",
    NEXT_PUBLIC_SUPABASE_URL: signInUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "live-console-anon",
    CLAWQL_CONNECTION_SECRETS_KEY: "d".repeat(64),
    CLAWQL_ANTHROPIC_BASE_URL: `${modelUrl}/v1`,
    CLAWQL_OPENAI_BASE_URL: `${modelUrl}/v1`,
    CLAWQL_PENDING_STORE: "sqlite",
    CLAWQL_WORM_ENABLED: "1",
    CLAWQL_WORM_LOCAL: "memory",
    CLAWQL_WORM_REMOTE: "memory",
    CLAWQL_WORM_RECONCILE_MS: "0",
    NEXT_TELEMETRY_DISABLED: "1",
  };

  const payments = await import("clawql-payments");
  const seedEnv = { ...env, CLAWQL_CREDITS_ENABLED: "1" };
  await payments.createOrg(
    {
      orgId,
      billingAdminTenantId: "live-seed-admin",
      billingAdminEmail: "seed-admin@live.example",
      planId: "internal",
    },
    seedEnv
  );

  let output = "";
  const server: ChildProcess = spawn(
    process.execPath,
    [
      require.resolve("next/dist/bin/next", { paths: [dashboardRoot] }),
      "start",
      "--port",
      String(port),
      "--hostname",
      "127.0.0.1",
    ],
    { cwd: dashboardRoot, env, stdio: ["ignore", "pipe", "pipe"] }
  );
  server.stdout?.on("data", (chunk) => (output += chunk));
  server.stderr?.on("data", (chunk) => (output += chunk));

  const deadline = Date.now() + 90_000;
  for (;;) {
    const ready = await fetch(`http://127.0.0.1:${port}/api/k8s/health`).then(
      () => true,
      () => false
    );
    if (ready) break;
    if (server.exitCode !== null || Date.now() > deadline) {
      server.kill("SIGKILL");
      throw new Error(`console did not start:\n${output.slice(-4000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  return {
    origin,
    home,
    orgHome: path.join(home, "orgs", orgId),
    orgId,
    modelRequests,
    modelAnswers,
    env,
    addPerson: async ({ userId, name, role }) => {
      const email = `${userId}@live.example`;
      const token = accessToken(signInUrl, userId, email);
      users.set(token, {
        id: userId,
        email,
        email_confirmed_at: new Date().toISOString(),
        app_metadata: { role, org_id: orgId, org_name: "Live Org", plan_label: "Team plan" },
        user_metadata: { full_name: name },
      });
      await payments.addOrgMember(
        {
          orgId,
          actorTenantId: "live-seed-admin",
          memberTenantId: userId,
          allocationRoleId: "staff",
          orgRole: role === "Org admin" ? "billing_admin" : "member",
          email,
          bypassSeatCheck: true,
        },
        seedEnv
      );
      return { userId, name, email, token };
    },
    open: async (browser, person, options) => {
      const context = await browser.newContext({ baseURL: origin });
      await context.addCookies([
        {
          name: "clawql-supabase-access-token",
          value: person.token,
          domain: "localhost",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      context.setDefaultTimeout(30_000);
      const page = await context.newPage();
      if (options?.passkey) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("WebAuthn.enable");
        await cdp.send("WebAuthn.addVirtualAuthenticator", {
          options: {
            protocol: "ctap2",
            transport: "usb",
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            automaticPresenceSimulation: true,
          },
        });
      }
      return { context, page };
    },
    log: () => output,
    close: async () => {
      const exited = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGTERM");
      await exited;
      signIn.closeAllConnections();
      model.closeAllConnections();
      signIn.close();
      model.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

/** Files under `dir` whose bytes hold `text`. */
export async function filesHolding(dir: string, text: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if ((await readFile(file)).includes(text)) found.push(file);
  }
  return found;
}
