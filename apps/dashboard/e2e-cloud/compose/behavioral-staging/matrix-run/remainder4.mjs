#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { createRequire } from "node:module";
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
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
  console.log(`${status.toUpperCase()} ${id} ${notes}`);
}
async function loginCookies(email, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ email, password, next: "/" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return { status: res.status, cookie: cookies.map((c) => c.split(";")[0]).join("; ") };
}
async function api(path, login, opts = {}) {
  const headers = { cookie: login.cookie, ...(opts.headers || {}) };
  const method = opts.method || "GET";
  if (method !== "GET") {
    headers.origin = BASE;
    if (!headers["content-type"] && typeof opts.body === "string") headers["content-type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, text, json };
}
async function mcp(key, method, params) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${key}`,
    "mcp-protocol-version": "2024-11-05",
  };
  const init = await fetch(`${GW}/mcp`, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "remainder4", version: "0" } } }),
  });
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch(`${GW}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const res = await fetch(`${GW}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }) });
  return { status: res.status, text: await res.text(), retryAfter: res.headers.get("retry-after") };
}

const ana = await loginCookies("ana@org-a.example", "throwaway-ana");
const del = await api("/account/delete", ana, { method: "POST", body: "{}" });
record("DEL-10", del.status === 409 && /transfer/i.test(del.text), `account delete ${del.status} ${del.text.slice(0, 200)}`, [evid("DEL-10", "delete.json", { status: del.status, body: del.json ?? del.text })]);

// INF-06: three new calls, usage delta equals price-list cost, Home uses the same usage numbers.
const beforeUsage = await api("/api/managed/usage", ana);
const beforeSpent = beforeUsage.json?.usage?.monthSpent ?? 0;
const callCosts = [];
for (const prompt of ["inf06-a", "inf06-b", "inf06-c"]) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }] }),
  });
  const body = await res.json();
  const input = body.usage?.prompt_tokens ?? 0;
  const output = body.usage?.completion_tokens ?? 0;
  callCosts.push({ status: res.status, input, output, cost: (input * 0.15 + output * 0.6) / 1_000_000 });
}
const expectedDelta = callCosts.reduce((n, c) => n + c.cost, 0);
const afterUsage = await api("/api/managed/usage", ana);
const afterSpent = afterUsage.json?.usage?.monthSpent ?? 0;
const delta = afterSpent - beforeSpent;
record(
  "INF-06",
  callCosts.every((c) => c.status === 200) && Math.abs(delta - expectedDelta) < 1e-12,
  `usage ${beforeSpent} -> ${afterSpent}; delta ${delta}; price-list ${expectedDelta}`,
  [evid("INF-06", "spend.json", { beforeSpent, afterSpent, delta, expectedDelta, callCosts })],
);

// AUTH-02
const owner = `signup4-${Date.now()}@neworg.example`;
await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: owner, password: "throwaway-signup", app_metadata: { role: "Org admin", org_name: "Signup Org" }, user_metadata: { full_name: "Signup Owner" } }),
});
const checkout = await fetch("http://127.0.0.1:18086/payments/checkout/session", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ plan: "pro", orgName: "Signup Org Four", ownerEmail: owner, successUrl: `${BASE}/`, cancelUrl: `${BASE}/login` }),
});
const checkoutJson = await checkout.json();
const event = {
  id: `evt_auth02_${Date.now()}`,
  object: "event",
  type: "checkout.session.completed",
  data: { object: { id: checkoutJson.id, object: "checkout.session", customer: "cus_signup4", customer_email: owner, metadata: { clawql_provision_org: "1", clawql_org_name: "Signup Org Four", clawql_owner_email: owner, clawql_plan: "pro" } } },
};
const payload = JSON.stringify(event);
const ts = Math.floor(Date.now() / 1000);
const sig = createHmac("sha256", "whsec_throwaway").update(`${ts}.${payload}`).digest("hex");
const hook = await fetch("http://127.0.0.1:18086/events/inbound/stripe", {
  method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${sig}` }, body: payload,
});
const hookJson = await hook.json();
const credits = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
const provisioned = Object.values(credits.orgs || {}).find((o) => (o.members || []).some((m) => m.email === owner));
// Bind the new IdP user to the provisioned org so sign-in lands in that org.
if (provisioned) {
  await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: owner, password: "throwaway-signup", app_metadata: { role: "Org admin", org_id: provisioned.orgId, org_name: provisioned.displayName || "Signup Org Four", plan_label: "Pro plan" } }),
  });
}
const signed = await loginCookies(owner, "throwaway-signup");
const home = signed.status === 200 ? await api("/", signed) : { status: 0, text: "" };
const auditPath = provisioned ? join(HOME, "orgs", provisioned.orgId, "Dashboard/audit-chain.jsonl") : "";
const audit = auditPath && existsSync(auditPath) ? readFileSync(auditPath, "utf8") : "";
const worm = spawnSync("bash", ["-lc", `rg -n "ORG_PROVISIONED" ${runtimeDir}/clawql-home -g '*.jsonl' | head`], { encoding: "utf8" });
record(
  "AUTH-02",
  hook.status === 200 && Boolean(provisioned) && signed.status === 200 && home.status === 200,
  `hook ${hook.status} org=${provisioned?.orgId} login ${signed.status} home ${home.status} provisionedOrgId=${hookJson.provisionedOrgId}`,
  [evid("AUTH-02", "provision.json", { checkout: checkoutJson, hook: hookJson, org: provisioned, home: home.status, worm: (worm.stdout || "").slice(0, 400), auditHas: /ORG_PROVISIONED|provision/i.test(audit) })],
);

// Events
const deliveries = [];
const receiver = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    deliveries.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((r) => receiver.listen(18087, "127.0.0.1", r));
const sub = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    name: "stream.changed",
    arguments: { source: "inbound:*" },
    delivery: { mode: "webhook", url: "http://127.0.0.1:18087/hook", secret: "whsec_events_throwaway_secret" },
  }),
});
const subText = await sub.text();
const inbound = await fetch("http://127.0.0.1:18085/events/inbound/github", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ action: "opened" }),
});
const inboundText = await inbound.text();
await new Promise((r) => setTimeout(r, 2000));
const signedDelivery = deliveries.find((d) => d.headers["webhook-signature"] && d.headers["webhook-id"]);
record("EVT-02", sub.status < 300 && Boolean(signedDelivery), `subscribe ${sub.status} ${subText.slice(0, 140)}; inbound ${inbound.status} ${inboundText.slice(0, 120)}; deliveries ${deliveries.length}`, [evid("EVT-02", "deliveries.json", { sub: subText, inbound: inboundText, deliveries })]);

receiver.close();
const beforeDown = deliveries.length;
await fetch("http://127.0.0.1:18085/events/inbound/github", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "opened", n: 2 }) });
await new Promise((r) => setTimeout(r, 500));
const during = deliveries.length;
const receiver2 = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    deliveries.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8"), recovered: true });
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((r) => receiver2.listen(18087, "127.0.0.1", r));
await new Promise((r) => setTimeout(r, 6000));
record("EVT-03", deliveries.some((d) => d.recovered), `before ${beforeDown} during ${during} after ${deliveries.length}`, [evid("EVT-03", "retry.json", { beforeDown, during, after: deliveries.length, recovered: deliveries.filter((d) => d.recovered).length })]);

const stream = await fetch("http://127.0.0.1:18085/events/stream");
const reader = stream.body.getReader();
await fetch("http://127.0.0.1:18085/events/inbound/github", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "opened", sse: 1 }) });
let sse = "";
const deadline = Date.now() + 4000;
while (Date.now() < deadline && !/data:/.test(sse)) {
  const chunk = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ value: null }), 500))]);
  if (chunk?.value) sse += Buffer.from(chunk.value).toString("utf8");
}
await reader.cancel().catch(() => {});
const lastId = /id:\s*(\d+)/.exec(sse)?.[1] || "1";
const resume = await fetch("http://127.0.0.1:18085/events/stream", { headers: { "last-event-id": lastId } });
const resumeReader = resume.body.getReader();
let resumed = "";
const resumeChunk = await Promise.race([resumeReader.read(), new Promise((r) => setTimeout(() => r({ value: null }), 1500))]);
if (resumeChunk?.value) resumed = Buffer.from(resumeChunk.value).toString("utf8");
await resumeReader.cancel().catch(() => {});
record("EVT-04", stream.status === 200 && /data:/.test(sse) && resume.status === 200, `sse ${sse.slice(0, 120)} resume ${resumed.slice(0, 80)}`, [evid("EVT-04", "sse.txt", `${sse}\n---resume---\n${resumed}`)]);

const bDeliveries = [];
const receiverB = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => { bDeliveries.push(Buffer.concat(chunks).toString("utf8")); res.writeHead(200); res.end("ok"); });
});
await new Promise((r) => receiverB.listen(18088, "127.0.0.1", r));
const subB = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json", "x-clawql-principal": "org-b-events" },
  body: JSON.stringify({ name: "stream.changed", arguments: { source: "inbound:slack" }, delivery: { mode: "webhook", url: "http://127.0.0.1:18088/hook", secret: "whsec_events_org_b_secretxx" } }),
});
await fetch("http://127.0.0.1:18085/events/inbound/github", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "opened", org: "org-a-only" }) });
await new Promise((r) => setTimeout(r, 1500));
record("EVT-05", subB.status < 300 && bDeliveries.length === 0, `org B subscribe ${subB.status}; org B deliveries ${bDeliveries.length}`, [evid("EVT-05", "isolation.json", { subB: subB.status, bDeliveries })]);
receiver2.close();
receiverB.close();

// rate limit recovery
const issued = await api("/api/managed/keys", ana, { method: "POST", body: JSON.stringify({ name: "rate4", scope: ["search"] }) });
const KEY = issued.json?.secret;
const hits = [];
if (KEY) {
  for (let i = 0; i < 45; i++) hits.push(await mcp(KEY, "tools/list", {}));
}
const limited = hits.filter((h) => h.status === 429);
const waitSec = Number(limited[0]?.retryAfter || 60);
await new Promise((r) => setTimeout(r, (waitSec + 1) * 1000));
const after = KEY ? await mcp(KEY, "tools/list", {}) : { status: 0 };
record("GW-11", limited.length > 0 && Boolean(limited[0]?.retryAfter) && after.status === 200, `429=${limited.length} retry=${limited[0]?.retryAfter} after wait ${after.status}`, [evid("GW-11", "rate.json", { limited: limited.length, retry: limited[0]?.retryAfter, after: after.status })]);

// passkeys and review
const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
await page.fill('[data-testid="login-email"]', "ana@org-a.example");
await page.fill('[data-testid="login-password"]', "throwaway-ana");
await page.click('[data-testid="login-submit"]');
await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
writeFileSync(join(HOME, "orgs/org-a/Dashboard/webauthn-credentials.json"), '{"version":1,"credentials":[]}\n');
const client = await context.newCDPSession(page);
await client.send("WebAuthn.enable");
let authenticatorId = null;
async function freshAuthenticator() {
  if (authenticatorId) await client.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
  const added = await client.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  authenticatorId = added.authenticatorId;
}
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-testid="profile-add-key"]');
const keyCount = async () => page.evaluate(async () => ((await (await fetch("/api/managed/security-keys")).json()).keys || []).length);
const enrollErrors = [];
for (let i = 0; i < 5 && (await keyCount()) < 3; i++) {
  await freshAuthenticator();
  await page.click('[data-testid="profile-add-key"]');
  await page.waitForTimeout(2200);
  enrollErrors.push(await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => ""));
}
const keys = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
evid("PK-04", "enroll.json", { keys, enrollErrors });
async function assertion(options) {
  return page.evaluate(async (opts) => {
    const b64 = (s) => { const pad = "=".repeat((4 - (s.length % 4)) % 4); const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
    const toB64 = (buf) => { const bytes = new Uint8Array(buf); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); };
    const cred = await navigator.credentials.get({ publicKey: { ...opts, challenge: b64(opts.challenge), allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
    return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response: { clientDataJSON: toB64(cred.response.clientDataJSON), authenticatorData: toB64(cred.response.authenticatorData), signature: toB64(cred.response.signature), userHandle: cred.response.userHandle ? toB64(cred.response.userHandle) : null }, clientExtensionResults: cred.getClientExtensionResults() };
  }, options);
}
const ids = (keys.keys || []).map((k) => k.id);
const target = ids[ids.length - 1];
const challenge = await page.evaluate(async (credentialId) => {
  const res = await fetch("/api/managed/security-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke_challenge", credentialId }) });
  return { status: res.status, body: await res.json() };
}, target);
let revoke = { status: 0, body: null };
let reuse = { status: 0, body: null };
if (challenge.status === 200 && challenge.body?.options) {
  try {
    const proof = await assertion(challenge.body.options);
    revoke = await page.evaluate(async ({ credentialId, proof }) => {
      const res = await fetch("/api/managed/security-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke_verify", credentialId, response: proof }) });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    }, { credentialId: target, proof });
    reuse = await page.evaluate(async ({ credentialId, proof }) => {
      const res = await fetch("/api/managed/security-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke_verify", credentialId, response: proof }) });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    }, { credentialId: target, proof });
  } catch (err) {
    revoke = { status: 0, body: { error: String(err?.message || err) } };
  }
}
const keysAfter = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
record("PK-04", ids.length >= 3 && revoke.status === 200 && !(keysAfter.keys || []).some((k) => k.id === target), `keys ${ids.length} challenge ${challenge.status} revoke ${revoke.status} ${JSON.stringify(revoke.body).slice(0, 120)} errors=${enrollErrors.filter(Boolean).join("|")}`, [evid("PK-04", "revoke.json", { challenge, revoke, keysAfter })]);
record("PK-08", reuse.status >= 400, `reuse ${reuse.status} ${JSON.stringify(reuse.body).slice(0, 140)}`, [evid("PK-08", "reuse.json", { revoke, reuse })]);

if (KEY) {
  await mcp(KEY, "tools/call", { name: "clawql_settings_update", arguments: { set: { evidenceDetail: "summary" } } });
}
const review = await page.evaluate(async () => (await fetch("/api/managed/review")).json());
const pending = (review.items || []).find((i) => i.kind === "change");
let approve = { status: 0, body: {} };
let again = { status: 0, body: {} };
if (pending) {
  const ch = await page.evaluate(async (id) => {
    const res = await fetch("/api/managed/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve_challenge", id, kind: "change", decision: "approve" }) });
    return { status: res.status, body: await res.json() };
  }, pending.id);
  if (ch.status === 200 && ch.body?.options) {
    try {
      const proof = await assertion(ch.body.options);
      approve = await page.evaluate(async ({ id, proof }) => {
        const res = await fetch("/api/managed/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind: "change", decision: "approve", approvalProof: { kind: "webauthn", response: proof } }) });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      }, { id: pending.id, proof });
      again = await page.evaluate(async ({ id, proof }) => {
        const res = await fetch("/api/managed/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind: "change", decision: "approve", approvalProof: { kind: "webauthn", response: proof } }) });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      }, { id: pending.id, proof });
    } catch (err) {
      approve = { status: 0, body: { error: String(err?.message || err) } };
    }
  } else approve = ch;
}
record("REV-02", approve.status === 200, `approve ${approve.status} ${JSON.stringify(approve.body).slice(0, 160)}`, [evid("REV-02", "approve.json", { pending, approve })]);
record("REV-07", approve.status === 200 && again.status >= 400, `first ${approve.status} second ${again.status}`, [evid("REV-07", "second.json", { approve, again })]);

const pages = ["/", "/profile", "/team", "/connections", "/memory", "/audit", "/review", "/usage", "/settings"];
const axeReport = [];
for (const path of pages) {
  await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
  await page.addScriptTag({ content: axeSource });
  const result = await page.evaluate(async () => {
    const out = await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] } });
    return out.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => ({
      id: v.id, impact: v.impact, nodes: v.nodes.map((n) => ({ html: n.html.slice(0, 180), failure: n.failureSummary })),
    }));
  });
  axeReport.push({ path, violations: result });
}
const serious = axeReport.flatMap((p) => p.violations.map((v) => `${p.path}:${v.id}:${v.nodes.length}`));
record("UX-05", serious.length === 0 ? "pass" : "fail", `serious/critical=${serious.length} ${serious.slice(0, 12).join(", ")}`, [evid("UX-05", "axe.json", axeReport)]);
await context.close();
await browser.close();

// Vault audit log lives inside the Vault container.
const auditCopy = spawnSync("docker", ["exec", "clawql-staging-vault", "sh", "-c", "wc -c /tmp/vault-audit.log; grep -c connection-secrets /tmp/vault-audit.log || true"], { encoding: "utf8" });
record("VLT-18", /connection-secrets|[1-9]/.test(auditCopy.stdout || "") && Number((auditCopy.stdout || "0").split("\n")[1] || 0) > 0, `audit ${(auditCopy.stdout || "").trim()}`, [evid("VLT-18", "audit.txt", auditCopy.stdout || auditCopy.stderr || "")]);

const results = [...byId.values()];
const summary = {
  pass: results.filter((r) => r.status === "pass").length,
  fail: results.filter((r) => r.status === "fail").length,
  blocked: results.filter((r) => r.status === "blocked").length,
  deferred: results.filter((r) => r.status === "deferred").length,
};
writeFileSync(resultsPath, JSON.stringify({ ...prior, results, summary, updatedAt: new Date().toISOString() }, null, 2));
console.log("SUMMARY", summary);
