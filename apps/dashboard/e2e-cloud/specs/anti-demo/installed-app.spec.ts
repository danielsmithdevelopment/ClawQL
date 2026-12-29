/**
 * T40 (ACM-05, ACM-06): the console installed as an app.
 *
 * Runs in the production build with a new organization, a real paired computer
 * and a scripted coding agent. Chromium installs and opens the app through its
 * own web app installer, so nothing here is read from the manifest file alone.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { connect, createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  ensureInternalWireMember,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "../../../src/test-utils/d6b-wire-harness";
import {
  PROJECT_ID,
  setUpComputer,
  waitFor,
  type ComputerHandle,
} from "../../../test-utils/paired-computer";

const ORG = "org_installed_app";
const TOKEN = "tok-installed-app";
const REPLY = "Quarterly numbers for the MARIGOLD project";
const REQUEST = "Save marigold.txt";

let scratch: string;
let stub: SupabaseStub;
let server: ChildProcess;
let computer: ComputerHandle;
let app: BrowserContext;
/** The console's own address, for requests made by the test. */
let direct: string;
/** The address the browser uses. It goes through `network`. */
let base: string;
let network: Awaited<ReturnType<typeof startNetwork>>;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

/**
 * The browser's only way to the console, so it can really be cut. Playwright's
 * offline setting alone does not reach a service worker that has restarted.
 */
async function startNetwork(target: number) {
  const open = new Set<Socket>();
  const track = (socket: Socket) => {
    open.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => open.delete(socket));
  };
  const relay = createServer((inbound) => {
    const outbound = connect(target, "127.0.0.1");
    track(inbound);
    track(outbound);
    inbound.pipe(outbound).pipe(inbound);
    inbound.once("close", () => outbound.destroy());
    outbound.once("close", () => inbound.destroy());
  });
  const listen = (port: number) =>
    new Promise<void>((resolve) => relay.listen(port, "127.0.0.1", resolve));
  await listen(0);
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    cut: () =>
      new Promise<void>((resolve) => {
        relay.close(() => resolve());
        for (const socket of open) socket.destroy();
      }),
    restore: () => listen(address.port),
  };
}

async function api(
  route: string,
  body?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const response = await fetch(`${direct}${route}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
  return (await response.json()) as Record<string, unknown>;
}

type Thread = { readonly id: string; readonly status: string; readonly pendingPermission: unknown };
const readThread = async (id: string) =>
  (await api(`/api/managed/agent-chat?sessionId=${id}`)).session as Thread;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  scratch = await mkdtemp(path.join(tmpdir(), "clawql-installed-app-"));
  const home = path.join(scratch, "home");
  const port = await freePort();
  direct = `http://127.0.0.1:${port}`;
  network = await startNetwork(port);
  // Browsers treat localhost as secure, which a service worker needs.
  base = `http://localhost:${network.port}`;

  stub = await startSupabaseStub();
  stub.users.set(TOKEN, {
    id: "user_installed_app",
    email: "owner@installed.test",
    app_metadata: { role: "Member", org_id: ORG, org_name: "Installed App" },
    user_metadata: {},
  });
  const previousHome = process.env.CLAWQL_HOME;
  process.env.CLAWQL_HOME = home;
  await provisionInternalWireOrg(ORG);
  await ensureInternalWireMember({
    orgId: ORG,
    userId: "user_installed_app",
    email: "owner@installed.test",
    orgRole: "member",
  });
  if (previousHome === undefined) delete process.env.CLAWQL_HOME;
  else process.env.CLAWQL_HOME = previousHome;

  server = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "--port", String(port), "--hostname", "127.0.0.1"],
    {
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        CLAWQL_HOME: home,
        CLAWQL_OBSIDIAN_VAULT_PATH: home,
        CLAWQL_ERASURE_TOMBSTONES_PATH: path.join(scratch, "tombstones.jsonl"),
        CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_CONSOLE_ORIGIN: base,
        CLAWQL_MANAGED_DATA_SOURCE: "live",
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_MANAGED_HOSTING: "1",
        CLAWQL_PASSKEY_RP_ID: "localhost",
        CLAWQL_RATE_LIMIT_HMAC_SECRET: "installed-app-rate-limit-secret-0123456789",
        CLAWQL_MCP_OAUTH_SIGNING_SECRET: "installed-app-turn-token-secret-0123456789",
        CLAWQL_PUBLIC_GATEWAY_URL: "https://gateway.example.test",
        CLAWQL_SUPABASE_URL: stub.baseUrl,
        CLAWQL_SUPABASE_ANON_KEY: stub.anonKey,
        // Hosted startup refuses to run without it. Same test value as hosted-startup.test.ts.
        CLAWQL_SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
        NEXT_PUBLIC_SUPABASE_URL: stub.baseUrl,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: stub.anonKey,
        CLAWQL_PENDING_STORE: "sqlite",
        CLAWQL_WORM_LOCAL: "memory",
        CLAWQL_WORM_REMOTE: "memory",
        CLAWQL_WORM_RECONCILE_MS: "0",
      },
    }
  );
  await waitFor(
    "the console to start",
    () =>
      fetch(`${direct}/api/healthz`).then(
        (response) => response.ok,
        () => false
      ),
    60_000
  );

  computer = await setUpComputer({
    scratch,
    cloudUrl: direct,
    options: {
      turns: {
        ask: `say(${JSON.stringify(REPLY)}); await ask(${JSON.stringify(REQUEST)}, { path: "marigold.txt" });`,
      },
    },
    pair: async (label) => {
      const issued = await api("/api/managed/runners", { action: "issue_code" });
      return (await api("/api/runner/v1/pair", {
        code: issued.code,
        label,
        platform: "darwin",
        runnerVersion: "8.0.0",
      })) as { runnerId: string; token: string };
    },
  });
  computer.connect();
  await waitFor("the computer to appear online", async () => {
    const listed = await api("/api/managed/agent-chat");
    const providers = listed.providers as { id: string; available: boolean }[];
    return providers.some((row) => row.id === "opencode" && row.available);
  });

  // An installed app needs a normal profile and the full browser, not the headless shell.
  app = await chromium.launchPersistentContext(path.join(scratch, "profile"), {
    channel: "chromium",
    args: ["--enable-devtools-pwa-handler"],
  });
  await app.addCookies([
    { name: "clawql-supabase-access-token", value: TOKEN, domain: "localhost", path: "/" },
  ]);
});

test.afterAll(async () => {
  await app?.close();
  await network?.cut().catch(() => undefined);
  await computer?.disconnect();
  if (server && server.exitCode === null) {
    const ended = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    await ended;
  }
  await stub?.close();
  await rm(scratch, { recursive: true, force: true });
});

const isStandalone = (page: Page) =>
  page.evaluate(() => matchMedia("(display-mode: standalone)").matches);

/** Installs the console from an open tab and returns the app's own window. */
async function installAndOpen(): Promise<Page> {
  const tab = await app.newPage();
  await tab.goto(`${base}/agent-chat`);
  await tab.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const cdp = await app.newCDPSession(tab);

  const manifest = (await cdp.send("Page.getAppManifest")) as {
    url: string;
    errors: unknown[];
    manifest?: { scope?: string; startUrl?: string; display?: string };
  };
  expect(manifest.errors).toEqual([]);
  expect(manifest.url).toBe(`${base}/manifest.webmanifest`);
  expect(manifest.manifest).toMatchObject({
    scope: `${base}/`,
    startUrl: `${base}/`,
    display: "kStandalone",
  });
  expect(await cdp.send("Page.getInstallabilityErrors")).toEqual({ installabilityErrors: [] });
  expect(await isStandalone(tab)).toBe(false);

  const manifestId = `${base}/`;
  // Playwright's types do not list the browser's PWA commands.
  const pwa = cdp as unknown as {
    send: (method: string, params: Record<string, string>) => Promise<unknown>;
  };
  await pwa.send("PWA.install", { manifestId, installUrlOrBundleUrl: manifestId });
  // What the browser's own Install button chooses: open in a window, not a tab.
  await pwa.send("PWA.changeAppUserSettings", { manifestId, displayMode: "standalone" });
  const opened = app.waitForEvent("page");
  await pwa.send("PWA.launch", { manifestId });
  const window = await opened;
  await window.waitForLoadState("load");
  await tab.close();
  return window;
}

test("ACM-05 and ACM-06: the installed app opens on its own and keeps no thread data for offline use", async () => {
  test.setTimeout(180_000);
  const sent = await api("/api/managed/agent-chat", {
    prompt: "run:ask",
    providerId: "opencode",
    modelId: "Agent default",
    runnerId: computer.runnerId,
    projectId: PROJECT_ID,
  });
  const thread = await waitFor("the agent to ask for permission", async () => {
    const row = await readThread((sent.session as Thread).id);
    return row.status === "waiting_approval" && row.pendingPermission ? row : null;
  });

  const window = await installAndOpen();
  expect(await isStandalone(window)).toBe(true);
  expect(new URL(window.url()).origin).toBe(base);
  await expect(window.getByTestId("managed-nav-home")).toBeVisible();

  // Moving around stays inside the app, because its scope is the whole site.
  await window.goto(`${base}/agent-chat?session=${thread.id}`);
  expect(await isStandalone(window)).toBe(true);
  await expect(window.getByText(REPLY).first()).toBeVisible();
  await expect(window.getByText(REQUEST).first()).toBeVisible();
  await expect(window.getByTestId("managed-offline-banner")).toHaveCount(0);

  await network.cut();
  await app.setOffline(true);
  await expect(window.getByTestId("managed-offline-banner")).toContainText("You are offline.");
  await expect(window.getByTestId("managed-offline-banner")).toContainText("Check your network");
  await window.screenshot({ path: test.info().outputPath("offline.png") });

  const offline = await window.evaluate(async (id) => {
    const read = (url: string) =>
      fetch(url).then(
        async (response) => ({ served: true, text: await response.text() }),
        () => ({ served: false, text: "" })
      );
    return {
      thread: await read(`/api/managed/agent-chat?sessionId=${id}`),
      page: await read(`/agent-chat?session=${id}`),
      caches: await caches.keys(),
    };
  }, thread.id);
  expect(offline).toEqual({
    thread: { served: false, text: "" },
    page: { served: false, text: "" },
    caches: [],
  });

  // Opening the app again without a network says so, with neither the thread nor the request.
  for (const route of [`/agent-chat?session=${thread.id}`, "/review", "/"]) {
    await window.goto(`${base}${route}`);
    await expect(window.getByRole("heading")).toHaveText("Ontologiql needs a network connection");
    const shown = await window.content();
    expect(shown).not.toContain("MARIGOLD");
    expect(shown).not.toContain("marigold.txt");
  }
  expect(await window.evaluate(() => caches.keys())).toEqual([]);
  expect((await readThread(thread.id)).status).toBe("waiting_approval");

  await window.goto(`${base}/agent-chat?session=${thread.id}`);
  await network.restore();
  await app.setOffline(false);
  await window.getByRole("link", { name: "Try again" }).click();
  await expect(window.getByText(REQUEST).first()).toBeVisible();
  await expect(window.getByTestId("managed-offline-banner")).toHaveCount(0);
});
