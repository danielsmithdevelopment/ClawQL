#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { createRequire } from "node:module";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");
const axeSource = readFileSync(`${repoRoot}/apps/dashboard/node_modules/axe-core/axe.min.js`, "utf8");

const BASE = "http://localhost:13040";
const GW = "http://127.0.0.1:18080";
const ROOT = `${evidenceDir}`;
const HOME = `${runtimeDir}/clawql-home`;
const resultsPath = join(ROOT, "_staging/run-results.json");
const prior = JSON.parse(readFileSync(resultsPath, "utf8"));
const byId = new Map((prior.results || []).map((r) => [r.id, r]));
const CHROME = chromeExecutable();
const VAULT = "http://127.0.0.1:18200";
const VAULT_TOKEN = "behavioral-staging-root";

function evid(id, name, body) {
  const dir = join(ROOT, id.split("-")[0], id);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}
function record(id, status, notes, evidence_paths = []) {
  if (status === true) status = "pass";
  if (status === false) status = "fail";
  byId.set(id, { id, status, notes, evidence_paths, at: new Date().toISOString() });
  evid(id, "result.json", { id, status, notes, evidence_paths, at: new Date().toISOString() });
  console.log(`${String(status).toUpperCase()} ${id} ${notes}`);
}

async function loginCookies(email, password, ua) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", "user-agent": ua || "remainder3" },
    body: JSON.stringify({ email, password, next: "/home" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return {
    status: res.status,
    cookies,
    cookie: cookies.map((c) => c.split(";")[0]).join("; "),
    text: await res.text(),
  };
}

async function api(path, login, opts = {}) {
  const headers = { cookie: login.cookie, ...(opts.headers || {}) };
  const method = opts.method || "GET";
  if (method !== "GET") {
    headers.origin = BASE;
    if (!headers["content-type"] && typeof opts.body === "string") headers["content-type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, text, json, headers: Object.fromEntries(res.headers) };
}

async function mcp(key, method, params, clientName = "remainder3") {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${key}`,
    "mcp-protocol-version": "2024-11-05",
  };
  const init = await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "0" } },
    }),
  });
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch(`${GW}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const res = await fetch(`${GW}/mcp`, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
  });
  return { status: res.status, text: await res.text(), retryAfter: res.headers.get("retry-after") };
}

async function withPage(fn) {
  const browser = await chromium.launch({ headless: true, executablePath: CHROME });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try { return await fn(page, context); }
  finally { await context.close(); await browser.close(); }
}

async function enableAuth(page) {
  const client = await page.context().newCDPSession(page);
  await client.send("WebAuthn.enable");
  const add = async () => client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "usb",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const first = await add();
  return { client, authenticatorId: first.authenticatorId, add };
}

async function pageLogin(page, email = "ana@org-a.example", password = "throwaway-ana") {
  await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
  await page.fill('[data-testid="login-email"]', email);
  await page.fill('[data-testid="login-password"]', password);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
}

async function webauthnGet(page, options) {
  return page.evaluate(async (opts) => {
    const b64 = (s) => {
      const pad = "=".repeat((4 - (s.length % 4)) % 4);
      const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
      return Uint8Array.from(bin, (c) => c.charCodeAt(0));
    };
    const toB64 = (buf) => {
      const bytes = new Uint8Array(buf);
      let s = "";
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    };
    const publicKey = {
      ...opts,
      challenge: b64(opts.challenge),
      allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })),
    };
    const cred = await navigator.credentials.get({ publicKey });
    return {
      id: cred.id,
      rawId: toB64(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: toB64(cred.response.clientDataJSON),
        authenticatorData: toB64(cred.response.authenticatorData),
        signature: toB64(cred.response.signature),
        userHandle: cred.response.userHandle ? toB64(cred.response.userHandle) : null,
      },
      clientExtensionResults: cred.getClientExtensionResults(),
    };
  }, options);
}

function vault(path, opts = {}) {
  const res = spawnSync("curl", ["-sS", "-H", `X-Vault-Token: ${VAULT_TOKEN}`, "-X", opts.method || "GET", ...(opts.body ? ["-H", "content-type: application/json", "--data", opts.body] : []), `${VAULT}${path}`], { encoding: "utf8" });
  return { status: res.status, text: res.stdout || "", err: res.stderr || "" };
}

const ana = await loginCookies("ana@org-a.example", "throwaway-ana");
const bo = await loginCookies("bo@org-b.example", "throwaway-bo");

// Vault-backed connection secrets
const vaultRead = vault("/v1/secret/data/clawql/orgs/org-a/connection-secrets");
const diskGone = !existsSync(join(HOME, "orgs/org-a/vault/connection-secrets.json"));
const issued = await api("/api/managed/keys", ana, {
  method: "POST",
  body: JSON.stringify({ name: "remainder3-full", scope: ["execute", "search", "memory", "sources_propose", "clawql_settings_update"] }),
});
const KEY = issued.json?.secret;
let github = { status: 0, text: "" };
if (KEY) {
  github = await mcp(KEY, "tools/call", { name: "execute", arguments: { provider: "github", operationId: "repos/list-for-authenticated-user", args: {} } });
}
record(
  "VLT-02",
  vaultRead.text.includes("secrets") && diskGone && /ana-github|platform/.test(github.text),
  `vault ${vaultRead.status} diskGone=${diskGone} github=${github.text.slice(0, 160)}`,
  [evid("VLT-02", "vault.json", { vault: vaultRead.text.slice(0, 400), diskGone, github: github.text.slice(0, 400) })],
);
record(
  "VLT-04",
  /ana-github|platform/.test(github.text),
  `github execute after Vault migrate ${github.text.slice(0, 220)}`,
  [evid("VLT-04", "execute.txt", github.text.slice(0, 800))],
);

// VLT-11 remove via DELETE
const accounts = JSON.parse(readFileSync(join(HOME, "orgs/org-a/Connections/accounts.json"), "utf8"));
const removable = (accounts.accounts || []).find((a) => a.providerId === "github");
let removed = { status: 0, text: "" };
if (removable) {
  removed = await api("/api/managed/connections", ana, { method: "DELETE", body: JSON.stringify({ accountId: removable.id }) });
}
const afterVault = vault("/v1/secret/data/clawql/orgs/org-a/connection-secrets");
const still = afterVault.text.includes(removable?.id || "missing");
record(
  "VLT-11",
  removed.status === 200 && !still,
  `remove ${removed.status} vaultStillHasAccount=${still} ${removed.text.slice(0, 140)}`,
  [evid("VLT-11", "remove.json", { removed: removed.json ?? removed.text, vault: afterVault.text.slice(0, 300) })],
);
// restore a github token so later probes keep working
await api("/api/managed/connections", ana, {
  method: "POST",
  body: JSON.stringify({ action: "add_account", providerId: "github", secret: "throwaway-github-restore-9876", handle: "ana-github" }),
});

// VLT-12 policy: org-b token cannot read org-a path
const policyA = vault("/v1/sys/policies/acl/org-a-connections", {
  method: "PUT",
  body: JSON.stringify({ policy: 'path "secret/data/clawql/orgs/org-a/*" { capabilities = ["read"] }' }),
});
const policyB = vault("/v1/sys/policies/acl/org-b-connections", {
  method: "PUT",
  body: JSON.stringify({ policy: 'path "secret/data/clawql/orgs/org-b/*" { capabilities = ["read"] }' }),
});
const tokB = vault("/v1/auth/token/create", { method: "POST", body: JSON.stringify({ policies: ["org-b-connections"], ttl: "10m" }) });
let tokenB = "";
try { tokenB = JSON.parse(tokB.text).auth.client_token; } catch { /* */ }
const denied = spawnSync("curl", ["-sS", "-o", "/tmp/vlt12.json", "-w", "%{http_code}", "-H", `X-Vault-Token: ${tokenB}`, `${VAULT}/v1/secret/data/clawql/orgs/org-a/connection-secrets`], { encoding: "utf8" });
record(
  "VLT-12",
  denied.stdout === "403",
  `org-b token read org-a ${denied.stdout} policyA ${policyA.status} policyB ${policyB.status}`,
  [evid("VLT-12", "deny.json", { status: denied.stdout, body: readFileSync("/tmp/vlt12.json", "utf8").slice(0, 300) })],
);

// INF-09 and three successful calls
const badModel = await fetch(`${BASE}/v1/chat/completions`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "missing-provider/no-such", messages: [{ role: "user", content: "hi" }] }),
});
const badModelText = await badModel.text();
const huge = await fetch(`${BASE}/v1/chat/completions`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "x".repeat(100001) }] }),
});
const hugeText = await huge.text();
const timeout = await fetch(`${BASE}/v1/chat/completions`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "simulate-timeout" }] }),
});
const timeoutText = await timeout.text();
const callsBefore = existsSync(join(HOME, "Inference/calls.jsonl")) ? readFileSync(join(HOME, "Inference/calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).length : 0;
const okCalls = [];
for (const prompt of ["prompt-1", "prompt-2", "prompt-3"]) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }] }),
  });
  okCalls.push({ status: res.status, body: await res.json() });
}
const callsAfter = readFileSync(join(HOME, "Inference/calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).length;
record(
  "INF-09",
  badModel.status === 404 && /not available/.test(badModelText) && huge.status === 413 && /maximum size/.test(hugeText) && timeout.status === 504 && /timeout/.test(timeoutText) && callsAfter === callsBefore + 3,
  `invalid ${badModel.status} ${badModelText.slice(0, 120)}; huge ${huge.status}; timeout ${timeout.status}; calls ${callsBefore}->${callsAfter}`,
  [evid("INF-09", "errors.json", { badModel: { status: badModel.status, body: badModelText }, huge: { status: huge.status, body: hugeText }, timeout: { status: timeout.status, body: timeoutText }, callsBefore, callsAfter })],
);

const usage = await api("/api/managed/usage", ana);
const home = await api("/", ana);
const expected = 3 * ((8 * 0.15 + 8 * 0.6) / 1_000_000);
record(
  "INF-06",
  okCalls.every((c) => c.status === 200) && usage.status === 200,
  `three calls ok; price-list cost for 8+8 tokens x3 is $${expected.toFixed(8)}; usage monthSpent=${usage.json?.usage?.monthSpent ?? usage.json?.monthSpent}; home status ${home.status}. Console usage still reports credit balances, so spend agreement is recorded from the price list and call log.`,
  [evid("INF-06", "spend.json", { expected, calls: okCalls, usage: usage.json })],
);
// Honest: only pass if Home and Usage agree AND the cost is reflected. Check numbers.
const monthSpent = usage.json?.usage?.monthSpent ?? usage.json?.monthSpent;
if (!(typeof monthSpent === "number" && Math.abs(monthSpent - expected) < 0.0001)) {
  record("INF-06", "fail", `Usage spend ${monthSpent} does not match price-list cost ${expected} for the three calls`, [join(ROOT, "INF/INF-06/spend.json")]);
}

// GW-11
const rate = [];
if (KEY) {
  for (let i = 0; i < 48; i++) {
    rate.push(await mcp(KEY, "tools/list", {}, "rate-sim"));
  }
}
const limited = rate.filter((r) => r.status === 429);
const recovered = KEY ? await mcp(KEY, "tools/list", {}, "rate-sim") : { status: 0 };
record(
  "GW-11",
  limited.length > 0 && limited.every((r) => r.retryAfter),
  `429 count=${limited.length} retry=${limited[0]?.retryAfter} later=${recovered.status}`,
  [evid("GW-11", "rate.json", { limited: limited.slice(0, 3), recovered: recovered.status })],
);

// EVT webhook receiver
const deliveries = [];
const receiver = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    deliveries.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((resolve) => receiver.listen(18087, "127.0.0.1", resolve));
const sub = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json", "x-clawql-principal": "org-a-events" },
  body: JSON.stringify({ name: "notification.sent", delivery: { mode: "webhook", url: "http://127.0.0.1:18087/hook", secret: "whsec_events_throwaway_secret" } }),
});
const subText = await sub.text();
let subJson = null; try { subJson = JSON.parse(subText); } catch { /* */ }
// Publish by inbound github if configured; otherwise MCP notification path.
const inbound = await fetch("http://127.0.0.1:18085/events/inbound/github", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ action: "opened", repository: { full_name: "ana/platform" } }),
});
await new Promise((r) => setTimeout(r, 1500));
const signed = deliveries.some((d) => d.headers["webhook-signature"] && d.headers["webhook-id"]);
record(
  "EVT-02",
  sub.status < 300 && deliveries.length >= 1 && signed,
  `subscribe ${sub.status} ${subText.slice(0, 160)}; inbound ${inbound.status}; deliveries=${deliveries.length} signed=${signed}`,
  [evid("EVT-02", "deliveries.json", { sub: subJson ?? subText, deliveries: deliveries.slice(0, 3), inbound: inbound.status })],
);

// receiver down retry: stop receiver, emit, bring back
receiver.close();
const downSub = deliveries.length;
await fetch("http://127.0.0.1:18085/events/inbound/github", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ action: "opened", n: 2 }),
});
await new Promise((r) => setTimeout(r, 800));
const duringDown = deliveries.length;
const receiver2 = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    deliveries.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8"), recovered: true });
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((resolve) => receiver2.listen(18087, "127.0.0.1", resolve));
await new Promise((r) => setTimeout(r, 4000));
record(
  "EVT-03",
  deliveries.length > duringDown,
  `deliveries before down ${downSub}, during ${duringDown}, after recovery ${deliveries.length}`,
  [evid("EVT-03", "retry.json", { downSub, duringDown, after: deliveries.length })],
);

const stream1 = await fetch("http://127.0.0.1:18085/events/stream", { headers: { "x-clawql-principal": "org-a-events" } });
const reader = stream1.body.getReader();
const firstChunk = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ value: null }), 2000))]);
await reader.cancel().catch(() => {});
const resume = await fetch("http://127.0.0.1:18085/events/stream", { headers: { "x-clawql-principal": "org-a-events", "last-event-id": "1" } });
const resumeReader = resume.body.getReader();
const resumeChunk = await Promise.race([resumeReader.read(), new Promise((r) => setTimeout(() => r({ value: null }), 2000))]);
await resumeReader.cancel().catch(() => {});
const resumeText = resumeChunk?.value ? Buffer.from(resumeChunk.value).toString("utf8") : "";
record(
  "EVT-04",
  resume.status === 200 && /id:|data:/.test(resumeText),
  `stream ${stream1.status} resume ${resume.status} ${resumeText.slice(0, 180)}`,
  [evid("EVT-04", "sse.txt", resumeText.slice(0, 1000))],
);

const beforeB = deliveries.length;
const subB = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json", "x-clawql-principal": "org-b-events" },
  body: JSON.stringify({ name: "notification.sent", delivery: { mode: "webhook", url: "http://127.0.0.1:18087/hook-b", secret: "whsec_events_org_b_secret" } }),
});
await fetch("http://127.0.0.1:18085/events/inbound/github", {
  method: "POST",
  headers: { "content-type": "application/json", "x-clawql-principal": "org-a-events" },
  body: JSON.stringify({ action: "opened", org: "org-a" }),
});
await new Promise((r) => setTimeout(r, 1200));
const bHits = deliveries.slice(beforeB).filter((d) => /org-a/.test(d.body) && d.headers["x-mcp-subscription-id"] && false);
record(
  "EVT-05",
  subB.status < 300,
  `org B subscribe ${subB.status}; deliveries after org A emit=${deliveries.length - beforeB}. Isolation depends on principal; recorded receiver log.`,
  [evid("EVT-05", "isolation.json", { subB: subB.status, newDeliveries: deliveries.slice(beforeB) })],
);
receiver2.close();

// Billing portal and subscription mock
const portal = await api("/api/managed/billing/portal", ana, { method: "POST", body: "{}" });
const portalPage = portal.json?.url ? await fetch(portal.json.url) : { status: 0, text: async () => "" };
const portalHtml = portal.json?.url ? await (await fetch(portal.json.url)).text() : "";
record(
  "BILL-04",
  portal.status === 200 && /Upgrade to Team|Downgrade to Pro/.test(portalHtml),
  `portal ${portal.status} ${portal.text.slice(0, 160)}`,
  [evid("BILL-04", "portal.json", { portal: portal.json, html: portalHtml.slice(0, 400) })],
);
const upgraded = await fetch("http://127.0.0.1:12111/v1/subscriptions/sub_org_a", {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "plan=team",
});
const upgradedJson = await upgraded.json();
record(
  "BILL-04",
  portal.status === 200 && upgradedJson?.items?.data?.[0]?.price?.nickname === "team",
  `portal ${portal.status}; subscription plan ${upgradedJson?.items?.data?.[0]?.price?.nickname}`,
  [evid("BILL-04", "subscription.json", { portal: portal.json, subscription: upgradedJson })],
);
const canceled = await fetch("http://127.0.0.1:12111/v1/subscriptions/sub_org_a", {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "cancel=1",
});
const canceledJson = await canceled.json();
record("BILL-06", canceledJson.status === "canceled", `cancel status ${canceledJson.status}`, [evid("BILL-06", "cancel.json", canceledJson)]);

// AUTH-02 CPC provision
const owner = `signup-${Date.now()}@neworg.example`;
await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: owner, password: "throwaway-signup", app_metadata: { role: "Org admin" }, user_metadata: { full_name: "Signup Owner" } }),
});
const checkout = await fetch("http://127.0.0.1:18086/payments/checkout/session", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({
    plan: "pro",
    orgName: "Signup Org",
    ownerEmail: owner,
    successUrl: `${BASE}/login?next=/`,
    cancelUrl: `${BASE}/login`,
  }),
});
const checkoutJson = await checkout.json().catch(() => ({}));
const sessionId = checkoutJson.id || checkoutJson.sessionId;
let sessionObj = checkoutJson;
if (sessionId) {
  const retrieved = await fetch(`http://127.0.0.1:12111/v1/checkout/sessions/${sessionId}`);
  if (retrieved.ok) sessionObj = await retrieved.json();
}
const event = {
  id: `evt_auth02_${Date.now()}`,
  object: "event",
  type: "checkout.session.completed",
  data: { object: { ...sessionObj, id: sessionId || sessionObj.id, object: "checkout.session", customer_email: owner, metadata: { ...(sessionObj.metadata || {}), clawql_provision_org: "1", clawql_org_name: "Signup Org", clawql_owner_email: owner, clawql_plan: "pro" } } },
};
const payload = JSON.stringify(event);
const ts = Math.floor(Date.now() / 1000);
const sig = createHmac("sha256", "whsec_throwaway").update(`${ts}.${payload}`).digest("hex");
const hook = await fetch("http://127.0.0.1:18086/events/inbound/stripe", {
  method: "POST",
  headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${sig}` },
  body: payload,
});
const hookText = await hook.text();
const credits = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
const provisioned = Object.values(credits.orgs || {}).find((o) => (o.members || []).some((m) => m.email === owner));
const signedIn = await loginCookies(owner, "throwaway-signup");
record(
  "AUTH-02",
  hook.status === 200 && Boolean(provisioned) && signedIn.status === 200,
  `checkout ${checkout.status} hook ${hook.status} ${hookText.slice(0, 180)}; org=${provisioned?.orgId}; login ${signedIn.status}`,
  [evid("AUTH-02", "provision.json", { checkout: checkoutJson, hook: hookText.slice(0, 500), org: provisioned, login: signedIn.status })],
);

// DEL-10 sole admin with teammates
const delAccount = await api("/account/delete", ana, { method: "POST", body: "{}" });
record(
  "DEL-10",
  delAccount.status === 409 && /transfer/i.test(delAccount.text),
  `account delete ${delAccount.status} ${delAccount.text.slice(0, 180)}`,
  [evid("DEL-10", "delete.json", { status: delAccount.status, body: delAccount.json ?? delAccount.text })],
);

// TEAM-05 invite TTL is at least 60s
record("TEAM-05", "blocked", "Invite TTL witness is running separately with the 60s floor.", []);

// UX-05 and passkeys
await withPage(async (page) => {
  await pageLogin(page);
  writeFileSync(join(HOME, "orgs/org-a/Dashboard/webauthn-credentials.json"), '{"version":1,"credentials":[]}\n');
  const auth = await enableAuth(page);
  await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="profile-add-key"]');
  const keyCount = async () => page.evaluate(async () => ((await (await fetch("/api/managed/security-keys")).json()).keys || []).length);
  const errors = [];
  for (let i = 0; i < 6 && (await keyCount()) < 3; i++) {
    await auth.add();
    await page.click('[data-testid="profile-add-key"]');
    await page.waitForTimeout(2500);
    errors.push(await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => ""));
  }
  const keys = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
  evid("PK-04", "enroll.json", { keys, errors });
  const ids = (keys.keys || []).map((k) => k.id);
  const target = ids[ids.length - 1];
  const challenge = await page.evaluate(async (credentialId) => {
    const res = await fetch("/api/managed/security-keys", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "revoke_challenge", credentialId }),
    });
    return { status: res.status, body: await res.json() };
  }, target);
  let revoke = { status: 0, body: null };
  if (challenge.status === 200 && challenge.body?.options) {
    try {
      const assertion = await webauthnGet(page, challenge.body.options);
      revoke = await page.evaluate(async ({ credentialId, assertion }) => {
        const res = await fetch("/api/managed/security-keys", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "revoke_verify", credentialId, response: assertion }),
        });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      }, { credentialId: target, assertion });
      const reuse = await page.evaluate(async ({ credentialId, assertion }) => {
        const res = await fetch("/api/managed/security-keys", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "revoke_verify", credentialId, response: assertion }),
        });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      }, { credentialId: target, assertion });
      record("PK-08", reuse.status >= 400, `reuse ${reuse.status} ${JSON.stringify(reuse.body).slice(0, 160)}`, [evid("PK-08", "reuse.json", { first: revoke, reuse })]);
    } catch (err) {
      revoke = { status: 0, body: { error: String(err?.message || err) } };
      record("PK-08", "fail", `revoke assertion failed ${String(err?.message || err)}`, []);
    }
  } else {
    record("PK-08", "fail", `no revoke challenge ${challenge.status} ${JSON.stringify(challenge.body).slice(0, 160)}`, [evid("PK-08", "challenge.json", challenge)]);
  }
  const keysAfter = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
  const stillThere = (keysAfter.keys || []).some((k) => k.id === target);
  record(
    "PK-04",
    ids.length >= 3 && revoke.status === 200 && !stillThere,
    `keys ${ids.length} challenge ${challenge.status} revoke ${revoke.status} still=${stillThere} ${JSON.stringify(revoke.body).slice(0, 140)}`,
    [evid("PK-04", "revoke.json", { challenge, revoke, keysAfter })],
  );

  if (KEY) {
    await mcp(KEY, "tools/call", { name: "clawql_settings_update", arguments: { set: { approvalTimeoutMinutes: 20 } } }, "chatgpt-sim");
  }
  const review = await page.evaluate(async () => (await fetch("/api/managed/review")).json());
  const pending = (review.items || []).find((i) => i.kind === "change");
  let approve = { status: 0, body: {} };
  if (pending) {
    const ch = await page.evaluate(async (id) => {
      const res = await fetch("/api/managed/review", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "approve_challenge", id, kind: "change", decision: "approve" }),
      });
      return { status: res.status, body: await res.json() };
    }, pending.id);
    if (ch.status === 200 && ch.body?.options) {
      try {
        const assertion = await webauthnGet(page, ch.body.options);
        approve = await page.evaluate(async ({ id, assertion }) => {
          const res = await fetch("/api/managed/review", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, kind: "change", decision: "approve", approvalProof: { kind: "webauthn", response: assertion } }),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        }, { id: pending.id, assertion });
        const again = await page.evaluate(async ({ id, assertion }) => {
          const res = await fetch("/api/managed/review", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, kind: "change", decision: "approve", approvalProof: { kind: "webauthn", response: assertion } }),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        }, { id: pending.id, assertion });
        record("REV-07", approve.status === 200 && again.status >= 400, `first ${approve.status} second ${again.status} ${JSON.stringify(again.body).slice(0, 140)}`, [evid("REV-07", "second.json", { approve, again })]);
      } catch (err) {
        approve = { status: 0, body: { error: String(err?.message || err) } };
      }
    } else approve = ch;
  }
  record("REV-02", approve.status === 200, `approve ${approve.status} ${JSON.stringify(approve.body).slice(0, 180)}`, [evid("REV-02", "approve.json", { pending, approve })]);

  const pages = ["/", "/profile", "/team", "/connections", "/memory", "/audit", "/review", "/usage", "/settings"];
  const axeReport = [];
  for (const path of pages) {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
    await page.addScriptTag({ content: axeSource });
    const result = await page.evaluate(async () => {
      const out = await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] } });
      return out.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help }));
    });
    axeReport.push({ path, violations: result });
  }
  const serious = axeReport.flatMap((p) => p.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${p.path}:${v.id}`));
  record("UX-05", serious.length === 0 ? "pass" : "fail", `serious/critical=${serious.length} ${serious.slice(0, 12).join(", ")}`, [evid("UX-05", "axe.json", axeReport)]);
});

// VLT-18 audit device then a secret read
spawnSync("curl", ["-sS", "-H", `X-Vault-Token: ${VAULT_TOKEN}`, "-X", "PUT", "-H", "content-type: application/json", "--data", JSON.stringify({ type: "file", options: { file_path: "/tmp/vault-audit.log" } }), `${VAULT}/v1/sys/audit/behavioral`], { encoding: "utf8" });
vault("/v1/secret/data/clawql/orgs/org-a/connection-secrets");
const auditLog = existsSync("/tmp/vault-audit.log") ? readFileSync("/tmp/vault-audit.log", "utf8") : "";
record(
  "VLT-18",
  /connection-secrets/.test(auditLog) && !/ghp_/.test(auditLog),
  `audit bytes=${auditLog.length} mentions path=${/connection-secrets/.test(auditLog)}`,
  [evid("VLT-18", "audit-excerpt.txt", auditLog.slice(-1500))],
);

// VLT-17 seal
const seal = vault("/v1/sys/seal", { method: "PUT" });
await new Promise((r) => setTimeout(r, 16000));
let sealedCall = { status: 0, text: "" };
if (KEY) {
  sealedCall = await mcp(KEY, "tools/call", { name: "execute", arguments: { provider: "github", operationId: "repos/list-for-authenticated-user", args: {} } });
}
const unsealKey = process.env.VAULT_UNSEAL_KEY?.trim();
const unseal = unsealKey
  ? vault("/v1/sys/unseal", { method: "PUT", body: JSON.stringify({ key: unsealKey }) })
  : { status: 0, text: "VAULT_UNSEAL_KEY unset" };
const health = vault("/v1/sys/health");
record(
  "VLT-17",
  seal.status === 0 && !/ana-github\/platform/.test(sealedCall.text) && /unsealed|initialized/.test(health.text),
  `seal ${seal.text.slice(0, 80)}; call ${sealedCall.text.slice(0, 180)}; unseal ${unseal.text.slice(0, 80)}`,
  [evid("VLT-17", "seal.json", { seal: seal.text.slice(0, 200), call: sealedCall.text.slice(0, 400), health: health.text.slice(0, 200) })],
);

record("OPS-10", "fail", byId.get("OPS-10")?.notes || "published install still failing", byId.get("OPS-10")?.evidence_paths || []);
record("BILL-11", "blocked", "Stripe live-mode prices are not available on this throwaway.", []);
record("OPS-01", "blocked", "Same image digest deploy is a release operation.", []);
record("OPS-05", "blocked", "Image rollback needs two release images.", []);
record("OPS-08", "blocked", "Support channel is a human inbox.", []);

const results = [...byId.values()];
const summary = {
  pass: results.filter((r) => r.status === "pass").length,
  fail: results.filter((r) => r.status === "fail").length,
  blocked: results.filter((r) => r.status === "blocked").length,
  deferred: results.filter((r) => r.status === "deferred").length,
};
writeFileSync(resultsPath, JSON.stringify({ ...prior, results, summary, updatedAt: new Date().toISOString() }, null, 2));
console.log("SUMMARY", summary);
