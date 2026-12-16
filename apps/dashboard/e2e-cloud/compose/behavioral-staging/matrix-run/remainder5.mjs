#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { createRequire } from "node:module";
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");
const axeSource = readFileSync(`${repoRoot}/apps/dashboard/node_modules/axe-core/axe.min.js`, "utf8");
const BASE = "http://localhost:13040";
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

const credits = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
const org = credits.orgs["signup-org-four"];
const owner = org?.members?.[0]?.email;
const login = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { origin: BASE, "content-type": "application/json" },
  body: JSON.stringify({ email: owner, password: "throwaway-signup", next: "/" }),
});
const cookies = typeof login.headers.getSetCookie === "function" ? login.headers.getSetCookie() : [];
const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
const home = await fetch(`${BASE}/`, { headers: { cookie } });
const homeHtml = await home.text();
record(
  "AUTH-02",
  Boolean(org) && login.status === 200 && home.status === 200 && /Signup Org Four|signup-org-four/.test(homeHtml),
  `org ${org?.orgId} owner ${owner} login ${login.status} home ${home.status} named=${/Signup Org Four/.test(homeHtml)}`,
  [evid("AUTH-02", "home.json", { org, login: login.status, home: home.status, named: /Signup Org Four/.test(homeHtml) })],
);

const deliveries = [];
const receiver = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    deliveries.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((r) => receiver.listen(18087, "127.0.0.1", r));
const sub = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    name: "stream.changed",
    arguments: { topic: "inbound:github", source: "inbound:github" },
    delivery: { mode: "webhook", url: "http://127.0.0.1:18087/hook", secret: "whsec_events_throwaway_secret" },
  }),
});
const subText = await sub.text();
async function inboundGithub(body) {
  const raw = JSON.stringify(body);
  const sig = `sha256=${createHmac("sha256", "github-throwaway-secret").update(raw).digest("hex")}`;
  const res = await fetch("http://127.0.0.1:18085/events/inbound/github", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": sig, "x-github-delivery": `deliv_${Date.now()}` },
    body: raw,
  });
  return { status: res.status, text: await res.text() };
}
const inbound = await inboundGithub({ action: "opened", repository: { full_name: "ana/platform" } });
await new Promise((r) => setTimeout(r, 2000));
record("EVT-02", sub.status < 300 && deliveries.some((d) => d.headers["webhook-signature"]), `subscribe ${sub.status} ${subText.slice(0, 120)}; inbound ${inbound.status} ${inbound.text.slice(0, 120)}; deliveries ${deliveries.length}`, [evid("EVT-02", "deliveries.json", { sub: subText, inbound, deliveries })]);

receiver.close();
const down = await inboundGithub({ action: "opened", n: 2 });
await new Promise((r) => setTimeout(r, 400));
const receiver2 = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    deliveries.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8"), recovered: true });
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((r) => receiver2.listen(18087, "127.0.0.1", r));
await new Promise((r) => setTimeout(r, 8000));
record("EVT-03", deliveries.some((d) => d.recovered), `down inbound ${down.status}; recovered ${deliveries.filter((d) => d.recovered).length}`, [evid("EVT-03", "retry.json", { down, recovered: deliveries.filter((d) => d.recovered) })]);

const stream = await fetch("http://127.0.0.1:18085/events/stream");
const reader = stream.body.getReader();
await inboundGithub({ action: "opened", sse: true });
let sse = "";
const until = Date.now() + 5000;
while (Date.now() < until && !/data:/.test(sse)) {
  const chunk = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ value: null }), 400))]);
  if (chunk?.value) sse += Buffer.from(chunk.value).toString("utf8");
}
await reader.cancel().catch(() => {});
const last = /id:\s*(\S+)/.exec(sse)?.[1] || "1";
const resume = await fetch("http://127.0.0.1:18085/events/stream", { headers: { "last-event-id": last } });
record("EVT-04", /data:/.test(sse) && resume.status === 200, `sse ${sse.slice(0, 160)} resume ${resume.status} last=${last}`, [evid("EVT-04", "sse.txt", sse)]);

const bHits = [];
const receiverB = createServer((req, res) => { bHits.push(req.url); res.writeHead(200); res.end("ok"); });
await new Promise((r) => receiverB.listen(18088, "127.0.0.1", r));
const subB = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json", "x-clawql-principal": "org-b-events" },
  body: JSON.stringify({
    name: "stream.changed",
    arguments: { topic: "inbound:slack", source: "inbound:slack" },
    delivery: { mode: "webhook", url: "http://127.0.0.1:18088/hook", secret: "whsec_events_org_b_secretxx" },
  }),
});
await inboundGithub({ action: "opened", org: "a-only" });
await new Promise((r) => setTimeout(r, 1500));
record("EVT-05", subB.status < 300 && bHits.length === 0, `org B subscribe ${subB.status}; hits ${bHits.length}`, [evid("EVT-05", "isolation.json", { subB: subB.status, bHits })]);
receiver2.close();
receiverB.close();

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
async function addAuth() {
  return client.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}
await addAuth();
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-testid="profile-add-key"]');
const keyCount = async () => page.evaluate(async () => ((await (await fetch("/api/managed/security-keys")).json()).keys || []).length);
const errors = [];
for (let i = 0; i < 6 && (await keyCount()) < 3; i++) {
  if (i > 0) await addAuth();
  await page.click('[data-testid="profile-add-key"]');
  await page.waitForTimeout(2500);
  errors.push(await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => ""));
}
const keys = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
evid("PK-04", "enroll.json", { keys, errors });
async function assertion(options) {
  return page.evaluate(async (opts) => {
    const b64 = (s) => { const pad = "=".repeat((4 - (s.length % 4)) % 4); const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
    const toB64 = (buf) => { const bytes = new Uint8Array(buf); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); };
    const cred = await navigator.credentials.get({ publicKey: { ...opts, challenge: b64(opts.challenge), allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
    return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response: { clientDataJSON: toB64(cred.response.clientDataJSON), authenticatorData: toB64(cred.response.authenticatorData), signature: toB64(cred.response.signature), userHandle: cred.response.userHandle ? toB64(cred.response.userHandle) : null }, clientExtensionResults: cred.getClientExtensionResults() };
  }, options);
}
const ids = (keys.keys || []).map((k) => k.id);
const target = ids.at(-1);
const challenge = target ? await page.evaluate(async (credentialId) => {
  const res = await fetch("/api/managed/security-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke_challenge", credentialId }) });
  return { status: res.status, body: await res.json() };
}, target) : { status: 0, body: {} };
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
const after = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
record("PK-04", ids.length >= 3 && revoke.status === 200 && !(after.keys || []).some((k) => k.id === target), `keys ${ids.length} challenge ${challenge.status} revoke ${revoke.status} errors=${errors.filter(Boolean).join(" | ")}`, [evid("PK-04", "revoke.json", { challenge, revoke, after })]);
record("PK-08", reuse.status >= 400, `reuse ${reuse.status} ${JSON.stringify(reuse.body).slice(0, 140)}`, [evid("PK-08", "reuse.json", reuse)]);

const pages = ["/", "/profile", "/team", "/connections", "/memory", "/audit", "/review", "/usage", "/settings"];
const axeReport = [];
for (const path of pages) {
  await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
  await page.addScriptTag({ content: axeSource });
  const result = await page.evaluate(async () => {
    const out = await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] } });
    return out.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => ({ id: v.id, nodes: v.nodes.map((n) => ({ html: n.html.slice(0, 160), failure: n.failureSummary })) }));
  });
  axeReport.push({ path, violations: result });
}
const serious = axeReport.flatMap((p) => p.violations.map((v) => `${p.path}:${v.id}:${v.nodes.length}`));
record("UX-05", serious.length === 0, `serious/critical=${serious.length} ${serious.join(", ")}`, [evid("UX-05", "axe.json", axeReport)]);
await context.close();
await browser.close();

const results = [...byId.values()];
const summary = {
  pass: results.filter((r) => r.status === "pass").length,
  fail: results.filter((r) => r.status === "fail").length,
  blocked: results.filter((r) => r.status === "blocked").length,
  deferred: results.filter((r) => r.status === "deferred").length,
};
writeFileSync(resultsPath, JSON.stringify({ ...prior, results, summary, updatedAt: new Date().toISOString() }, null, 2));
console.log("SUMMARY", summary);
