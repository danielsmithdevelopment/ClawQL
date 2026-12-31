#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
import { activateSubscription } from "../../matrix-lib.mjs";
import { createRequire } from "node:module";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");
const BASE = "http://localhost:13040";
const CPC = "http://127.0.0.1:18086";
const IDP = "http://127.0.0.1:54321";
const HOME = `${runtimeDir}/clawql-home`;
const ROOT = `${evidenceDir}`;
const CHROME = chromeExecutable();
const PASSWORD = "throwaway-del-follow";
const AUTH_OPTS = { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };

function credits() { return JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8")); }
function identities() { return JSON.parse(readFileSync(join(HOME, "Auth/identities.json"), "utf8")); }
function jobs() { const p = join(HOME, "Auth/account-deletion-jobs.json"); return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { jobs: [] }; }
function evid(id, name, body) {
  const dir = join(ROOT, id.split("-")[0], id);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}
function redact(v) {
  return JSON.stringify(v)
    .replace(/clawql-conn-v1:[^"\\]+/g, "[redacted-ciphertext]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted-jwt]")
    .replace(/token=[^&"]+/g, "token=[redacted]");
}

async function upsertUser(email, app) {
  const res = await fetch(`${IDP}/auth/v1/admin/users`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, app_metadata: app, user_metadata: { full_name: "Follow Owner" } }),
  });
  return res.json();
}
async function loginCookies(email) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST", headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, next: "/" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return { status: res.status, cookie: cookies.map((c) => c.split(";")[0]).join("; "), json: await res.json() };
}
async function api(path, login, opts = {}) {
  const headers = { cookie: login.cookie, ...(opts.headers || {}) };
  const method = opts.method || "GET";
  if (method !== "GET") { headers.origin = BASE; headers["content-type"] = "application/json"; }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, text };
}

async function provision(email, orgName, customer) {
  await upsertUser(email, { role: "Org admin" });
  const checkout = await fetch(`${CPC}/payments/checkout/session`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ plan: "pro", orgName, ownerEmail: email, successUrl: `${BASE}/`, cancelUrl: `${BASE}/login` }),
  });
  const checkoutJson = await checkout.json();
  const event = { id: `evt_fu_${Date.now()}`, object: "event", type: "checkout.session.completed", data: { object: { id: checkoutJson.id, object: "checkout.session", customer, customer_email: email, metadata: { clawql_provision_org: "1", clawql_org_name: orgName, clawql_owner_email: email, clawql_plan: "pro" } } } };
  const payload = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", "whsec_throwaway").update(`${ts}.${payload}`).digest("hex");
  const hook = await fetch(`${CPC}/events/inbound/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${sig}` }, body: payload });
  const hookJson = await hook.json();
  await activateSubscription(customer, "pro");
  const org = credits().orgs[hookJson.provisionedOrgId];
  await upsertUser(email, { role: "Org admin", org_id: org.orgId, org_name: org.displayName, plan_label: "Pro plan" });
  return org;
}

async function webauthnGet(page, options) {
  return page.evaluate(async (options) => {
    const b64 = (s) => { const pad = "=".repeat((4 - (s.length % 4)) % 4); const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
    const toB64 = (buf) => { const bytes = new Uint8Array(buf); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); };
    const cred = await navigator.credentials.get({ publicKey: { ...options, challenge: b64(options.challenge), allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
    return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response: { clientDataJSON: toB64(cred.response.clientDataJSON), authenticatorData: toB64(cred.response.authenticatorData), signature: toB64(cred.response.signature), userHandle: cred.response.userHandle ? toB64(cred.response.userHandle) : null }, clientExtensionResults: cred.getClientExtensionResults() };
  }, options);
}
async function webauthnCreate(page, options) {
  return page.evaluate(async (options) => {
    const b64 = (s) => { const pad = "=".repeat((4 - (s.length % 4)) % 4); const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
    const toB64 = (buf) => { const bytes = new Uint8Array(buf); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); };
    const cred = await navigator.credentials.create({ publicKey: { ...options, challenge: b64(options.challenge), user: { ...options.user, id: b64(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
    return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response: { clientDataJSON: toB64(cred.response.clientDataJSON), attestationObject: toB64(cred.response.attestationObject) }, clientExtensionResults: cred.getClientExtensionResults() };
  }, options);
}
async function pagePost(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  }, { path, body });
}

const stamp = Date.now();
const email = `fu06-${stamp}@neworg.example`;
const org = await provision(email, "Follow Six Cert", `cus_fu06_${stamp}`);
console.log("org", org.orgId);

const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext();
const page = await context.newPage();
await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
await page.fill('[data-testid="login-email"]', email);
await page.fill('[data-testid="login-password"]', PASSWORD);
await page.click('[data-testid="login-submit"]');
await page.waitForURL((url) => !url.pathname.startsWith("/login"));
const client = await context.newCDPSession(page);
await client.send("WebAuthn.enable");
const firstAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: AUTH_OPTS });
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
const firstChallenge = await pagePost(page, "/api/managed/security-keys", { action: "enroll_challenge", label: "key-1" });
const firstCred = await webauthnCreate(page, firstChallenge.json.options);
await pagePost(page, "/api/managed/security-keys", { action: "enroll_verify", response: firstCred, label: "key-1" });
const secondAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: AUTH_OPTS });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: false });
const gate = await pagePost(page, "/api/managed/security-keys", { action: "enroll_gate_challenge" });
const gateProof = await webauthnGet(page, gate.json.options);
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: false });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: true });
const secondChallenge = await pagePost(page, "/api/managed/security-keys", { action: "enroll_challenge", gateResponse: gateProof, label: "key-2" });
const secondCred = await webauthnCreate(page, secondChallenge.json.options);
await pagePost(page, "/api/managed/security-keys", { action: "enroll_verify", response: secondCred, label: "key-2" });
await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: true });

const login = await loginCookies(email);
const seed = await api("/api/managed/connections", login, { method: "POST", body: JSON.stringify({ action: "add_account", providerId: "github", secret: "throwaway-github-del-1111", handle: "fu06" }) });

// First org delete before identity exists.
const challenge1 = await pagePost(page, "/org/delete", { action: "delete_challenge" });
let complete1 = null;
if (challenge1.status === 200 && challenge1.json?.options) {
  const assertion = await webauthnGet(page, challenge1.json.options);
  complete1 = await pagePost(page, "/org/delete", { approvalProof: { method: "webauthn", response: assertion } });
}

// Product identity bootstrap: POST /account/delete getOrCreateFromLinkedIdentity.
const accountDelete = await api("/account/delete", login, { method: "POST", body: "{}" });
const identitiesAfterAccount = identities();
const jobsAfterAccount = jobs();

// Fresh sign-in, then retry org delete now that identity exists.
await page.goto(`${BASE}/login?next=/settings`, { waitUntil: "networkidle" });
await page.fill('[data-testid="login-email"]', email);
await page.fill('[data-testid="login-password"]', PASSWORD);
await page.click('[data-testid="login-submit"]');
await page.waitForURL((url) => !url.pathname.startsWith("/login"));
const challenge2 = await pagePost(page, "/org/delete", { action: "delete_challenge" });
let complete2 = null;
if (challenge2.status === 200 && challenge2.json?.options) {
  const assertion = await webauthnGet(page, challenge2.json.options);
  complete2 = await pagePost(page, "/org/delete", { approvalProof: { method: "webauthn", response: assertion } });
}

const login2 = await loginCookies(email);
const memberEmail = `fu08-${stamp}@neworg.example`;
await upsertUser(memberEmail, { role: "Member" });
const invite = await api("/api/managed/team", login2, {
  method: "POST",
  body: JSON.stringify({
    email: memberEmail,
    name: "Follow Eight",
    role: "member",
    sendEmail: false,
    acceptCanApprove: true,
    acceptSecurityKeys: true,
    acceptAuditRecorded: true,
  }),
});
let accept = { status: 0, json: null };
const tokenMatch = /[?&]token=([^&]+)/.exec(invite.json?.acceptUrl || "");
if (tokenMatch) {
  const memberLogin = await loginCookies(memberEmail);
  accept = await api("/api/managed/team/accept", memberLogin, {
    method: "POST",
    body: JSON.stringify({ token: decodeURIComponent(tokenMatch[1]), inviteId: invite.json?.person?.inviteId }),
  });
}

const out = {
  orgId: org.orgId,
  seed: seed.status,
  firstDelete: { challenge: challenge1.status, complete: complete1 },
  accountDelete,
  identitiesAfterAccount,
  jobsAfterAccount,
  secondDelete: { challenge: challenge2, complete: complete2 },
  invite: { status: invite.status, json: invite.json },
  accept,
  credits: credits().orgs[org.orgId],
  jobs: jobs(),
  orgAB: { a: Boolean(credits().orgs["org-a"]), b: Boolean(credits().orgs["org-b"]) },
};
writeFileSync(`${evidenceDir + '/witness-reports'}/deletion/followup.json`, redact(out));
evid("DEL-06", "followup.json", JSON.parse(redact(out)));
console.log(JSON.stringify({
  first: complete1,
  account: { status: accountDelete.status, json: accountDelete.json },
  secondChallenge: challenge2.status,
  secondComplete: complete2,
  invite: invite.status,
  accept: accept.status,
  orgStill: Boolean(credits().orgs[org.orgId]),
}, null, 2));
await browser.close();
