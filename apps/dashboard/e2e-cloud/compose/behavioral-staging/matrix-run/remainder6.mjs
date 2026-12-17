#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { createRequire } from "node:module";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");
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
const owner = org.members[0].email;
const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
await page.goto(`${BASE}/login?next=/`, { waitUntil: "networkidle" });
await page.fill('[data-testid="login-email"]', owner);
await page.fill('[data-testid="login-password"]', "throwaway-signup");
await page.click('[data-testid="login-submit"]');
await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
await page.waitForTimeout(1500);
const homeText = await page.locator("body").innerText();
await page.screenshot({ path: join(ROOT, "AUTH/AUTH-02/home.png"), fullPage: true });
record(
  "AUTH-02",
  /Signup Org Four/.test(homeText) && /Signup Owner|signup4/.test(homeText),
  `landed ${page.url()} orgVisible=${/Signup Org Four/.test(homeText)}`,
  [evid("AUTH-02", "home.txt", homeText.slice(0, 1500)), join(ROOT, "AUTH/AUTH-02/home.png")],
);
await context.close();

const deliveries = [];
const receiver = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed = {};
    try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
    if (parsed.type === "verification" && parsed.challenge) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ challenge: parsed.challenge }));
      return;
    }
    deliveries.push({ headers: req.headers, body: raw });
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((r) => receiver.listen(18087, "127.0.0.1", r));
const secret = `whsec_${randomBytes(32).toString("base64")}`;
const sub = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    name: "stream.changed",
    arguments: { topic: "inbound:github", source: "inbound:github" },
    delivery: { mode: "webhook", url: "http://127.0.0.1:18087/hook", secret },
  }),
});
const subText = await sub.text();
async function inboundGithub(body) {
  const raw = JSON.stringify(body);
  const sig = `sha256=${createHmac("sha256", "github-throwaway-secret").update(raw).digest("hex")}`;
  const res = await fetch("http://127.0.0.1:18085/events/inbound/github", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": sig, "x-github-delivery": `deliv_${Date.now()}_${Math.random()}` },
    body: raw,
  });
  return { status: res.status, text: await res.text() };
}
const inbound = await inboundGithub({ action: "opened" });
await new Promise((r) => setTimeout(r, 2000));
record("EVT-02", sub.status < 300 && deliveries.some((d) => d.headers["webhook-signature"]), `subscribe ${sub.status} ${subText.slice(0, 140)}; inbound ${inbound.status}; deliveries ${deliveries.length}`, [evid("EVT-02", "deliveries.json", { sub: subText, inbound, deliveries })]);

receiver.close();
await inboundGithub({ action: "synchronize" });
const receiver2 = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed = {};
    try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
    if (parsed.type === "verification" && parsed.challenge) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ challenge: parsed.challenge }));
      return;
    }
    deliveries.push({ headers: req.headers, body: raw, recovered: true });
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((r) => receiver2.listen(18087, "127.0.0.1", r));
await new Promise((r) => setTimeout(r, 8000));
record("EVT-03", deliveries.some((d) => d.recovered), `recovered deliveries ${deliveries.filter((d) => d.recovered).length}`, [evid("EVT-03", "retry.json", deliveries.filter((d) => d.recovered))]);

const bHits = [];
const receiverB = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed = {};
    try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
    if (parsed.type === "verification" && parsed.challenge) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ challenge: parsed.challenge }));
      return;
    }
    bHits.push(raw);
    res.writeHead(200); res.end("ok");
  });
});
await new Promise((r) => receiverB.listen(18088, "127.0.0.1", r));
const secretB = `whsec_${randomBytes(32).toString("base64")}`;
const subB = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json", "x-clawql-principal": "org-b-events" },
  body: JSON.stringify({
    name: "stream.changed",
    arguments: { topic: "inbound:slack", source: "inbound:slack" },
    delivery: { mode: "webhook", url: "http://127.0.0.1:18088/hook", secret: secretB },
  }),
});
await inboundGithub({ action: "opened", only: "a" });
await new Promise((r) => setTimeout(r, 1500));
record("EVT-05", subB.status < 300 && bHits.length === 0, `org B subscribe ${subB.status} ${(await subB.text()).slice(0, 80)}; hits ${bHits.length}`, [evid("EVT-05", "isolation.json", { status: subB.status, bHits })]);
receiver2.close();
receiverB.close();

const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const profile = await ctx.newPage();
await profile.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
await profile.fill('[data-testid="login-email"]', "ana@org-a.example");
await profile.fill('[data-testid="login-password"]', "throwaway-ana");
await profile.click('[data-testid="login-submit"]');
await profile.waitForURL((url) => !url.pathname.startsWith("/login"));
writeFileSync(join(HOME, "orgs/org-a/Dashboard/webauthn-credentials.json"), '{"version":1,"credentials":[]}\n');
const client = await ctx.newCDPSession(profile);
await client.send("WebAuthn.enable");
const authOpts = { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };
const firstAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
await profile.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });

async function b64opts(options, kind) {
  return profile.evaluate(async ({ options, kind }) => {
    const b64 = (s) => { const pad = "=".repeat((4 - (s.length % 4)) % 4); const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
    const toB64 = (buf) => { const bytes = new Uint8Array(buf); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); };
    if (kind === "get") {
      const cred = await navigator.credentials.get({ publicKey: { ...options, challenge: b64(options.challenge), allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
      return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response: { clientDataJSON: toB64(cred.response.clientDataJSON), authenticatorData: toB64(cred.response.authenticatorData), signature: toB64(cred.response.signature), userHandle: cred.response.userHandle ? toB64(cred.response.userHandle) : null }, clientExtensionResults: cred.getClientExtensionResults() };
    }
    const cred = await navigator.credentials.create({ publicKey: { ...options, challenge: b64(options.challenge), user: { ...options.user, id: b64(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
    return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response: { clientDataJSON: toB64(cred.response.clientDataJSON), attestationObject: toB64(cred.response.attestationObject) }, clientExtensionResults: cred.getClientExtensionResults() };
  }, { options, kind });
}
async function post(body) {
  return profile.evaluate(async (body) => {
    const res = await fetch("/api/managed/security-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }, body);
}
const firstChallenge = await post({ action: "enroll_challenge", label: "key-1" });
const firstCred = await b64opts(firstChallenge.body.options, "create");
const firstVerify = await post({ action: "enroll_verify", response: firstCred, label: "key-1" });
const secondAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: false });
const gate = await post({ action: "enroll_gate_challenge" });
const gateProof = await b64opts(gate.body.options, "get");
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: false });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: true });
const secondChallenge = await post({ action: "enroll_challenge", gateResponse: gateProof, label: "key-2" });
const secondCred = await b64opts(secondChallenge.body.options, "create");
const secondVerify = await post({ action: "enroll_verify", response: secondCred, label: "key-2" });
const thirdAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: false });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: true });
const gate3 = await post({ action: "enroll_gate_challenge" });
const gateProof3 = await b64opts(gate3.body.options, "get");
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: false });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: thirdAuth.authenticatorId, enabled: true });
const thirdChallenge = await post({ action: "enroll_challenge", gateResponse: gateProof3, label: "key-3" });
const thirdCred = await b64opts(thirdChallenge.body.options, "create");
const thirdVerify = await post({ action: "enroll_verify", response: thirdCred, label: "key-3" });
const keys = await profile.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
evid("PK-04", "enroll.json", { firstVerify, secondVerify, thirdVerify, keys });

const ids = (keys.keys || []).map((k) => k.id);
const target = ids.at(-1);
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: thirdAuth.authenticatorId, enabled: false });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: true });
const revokeChallenge = await post({ action: "revoke_challenge", credentialId: target });
let revoke = { status: 0, body: null };
let reuse = { status: 0, body: null };
if (revokeChallenge.status === 200) {
  const proof = await b64opts(revokeChallenge.body.options, "get");
  revoke = await post({ action: "revoke_verify", credentialId: target, response: proof });
  reuse = await post({ action: "revoke_verify", credentialId: target, response: proof });
}
const after = await profile.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
record("PK-04", ids.length >= 3 && revoke.status === 200 && !(after.keys || []).some((k) => k.id === target), `keys ${ids.length} revoke ${revoke.status} ${JSON.stringify(revoke.body).slice(0, 120)}`, [evid("PK-04", "revoke.json", { revokeChallenge, revoke, after })]);
record("PK-08", reuse.status >= 400, `reuse ${reuse.status} ${JSON.stringify(reuse.body).slice(0, 140)}`, [evid("PK-08", "reuse.json", reuse)]);

const login = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { origin: BASE, "content-type": "application/json" }, body: JSON.stringify({ email: "ana@org-a.example", password: "throwaway-ana" }) });
const cookies = typeof login.headers.getSetCookie === "function" ? login.headers.getSetCookie() : [];
const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
const issued = await fetch(`${BASE}/api/managed/keys`, { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/json" }, body: JSON.stringify({ name: "review6", scope: ["clawql_settings_update", "search"] }) });
const issuedJson = await issued.json();
const KEY = issuedJson.secret;
if (KEY) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${KEY}`, "mcp-protocol-version": "2024-11-05" };
  const init = await fetch("http://127.0.0.1:18080/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "chatgpt-sim", version: "0" } } }) });
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch("http://127.0.0.1:18080/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  await fetch("http://127.0.0.1:18080/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "clawql_settings_update", arguments: { set: { approvalTimeoutMinutes: 25 } } } }) });
}
const review = await profile.evaluate(async () => (await fetch("/api/managed/review")).json());
const pending = (review.items || []).find((i) => i.kind === "change");
let approve = { status: 0, body: {} };
let again = { status: 0, body: {} };
if (pending) {
  const ch = await profile.evaluate(async (id) => {
    const res = await fetch("/api/managed/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve_challenge", id, kind: "change", decision: "approve" }) });
    return { status: res.status, body: await res.json() };
  }, pending.id);
  if (ch.status === 200) {
    const proof = await b64opts(ch.body.options, "get");
    approve = await profile.evaluate(async ({ id, proof }) => {
      const res = await fetch("/api/managed/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind: "change", decision: "approve", approvalProof: { kind: "webauthn", response: proof } }) });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    }, { id: pending.id, proof });
    again = await profile.evaluate(async ({ id, proof }) => {
      const res = await fetch("/api/managed/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind: "change", decision: "approve", approvalProof: { kind: "webauthn", response: proof } }) });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    }, { id: pending.id, proof });
  } else approve = ch;
}
record("REV-02", approve.status === 200, `approve ${approve.status} ${JSON.stringify(approve.body).slice(0, 160)}`, [evid("REV-02", "approve.json", { pending, approve })]);
record("REV-07", approve.status === 200 && again.status >= 400, `first ${approve.status} second ${again.status} ${JSON.stringify(again.body).slice(0, 120)}`, [evid("REV-07", "second.json", { approve, again })]);

await ctx.close();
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
