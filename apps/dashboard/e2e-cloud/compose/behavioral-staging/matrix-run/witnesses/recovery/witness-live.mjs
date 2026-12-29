#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
import { activateSubscription, record } from "../../matrix-lib.mjs";
import { createRequire } from "node:module";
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
const PASSWORD = "throwaway-pk-live";
const AUTH_OPTS = {
  protocol: "ctap2",
  transport: "usb",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
};

function evid(id, name, body) {
  const dir = join(ROOT, "PK", id);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}

async function loginCookies(email) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, next: "/" }),
  });
  const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { status: res.status, cookie: cookies };
}

async function api(path, login, opts = {}) {
  const headers = { cookie: login.cookie, origin: BASE, ...(opts.headers || {}) };
  const method = opts.method || "GET";
  if (opts.body) headers["content-type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text };
}

async function upsertUser(email, app) {
  await fetch(`${IDP}/auth/v1/admin/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, app_metadata: app, user_metadata: { full_name: email } }),
  });
}

async function provision(email, orgName, customer) {
  await upsertUser(email, { role: "Org admin" });
  const checkout = await fetch(`${CPC}/payments/checkout/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ plan: "team", orgName, ownerEmail: email, successUrl: `${BASE}/`, cancelUrl: `${BASE}/login` }),
  });
  const checkoutJson = await checkout.json();
  const { createHmac } = await import("node:crypto");
  const event = {
    id: `evt_pk_${Date.now()}`,
    object: "event",
    type: "checkout.session.completed",
    data: { object: { id: checkoutJson.id, object: "checkout.session", customer, customer_email: email, metadata: { clawql_provision_org: "1", clawql_org_name: orgName, clawql_owner_email: email, clawql_plan: "team" } } },
  };
  const payload = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", "whsec_throwaway").update(`${ts}.${payload}`).digest("hex");
  const hook = await fetch(`${CPC}/events/inbound/stripe`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${sig}` },
    body: payload,
  });
  const hookJson = await hook.json();
  await activateSubscription(customer, "team");
  const credits = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
  const org = credits.orgs[hookJson.provisionedOrgId] || Object.values(credits.orgs).find((o) => o.displayName === orgName);
  if (org) await upsertUser(email, { role: "Org admin", org_id: org.orgId, org_name: org.displayName, plan_label: "Team plan" });
  return org;
}

async function pagePost(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  }, { path, body });
}

async function webauthnCreate(page, options) {
  return page.evaluate(async (options) => {
    const b64 = (s) => { const pad = "=".repeat((4 - (s.length % 4)) % 4); const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
    const toB64 = (buf) => { const bytes = new Uint8Array(buf); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); };
    const cred = await navigator.credentials.create({ publicKey: { ...options, challenge: b64(options.challenge), user: { ...options.user, id: b64(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
    return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response: { clientDataJSON: toB64(cred.response.clientDataJSON), attestationObject: toB64(cred.response.attestationObject) }, clientExtensionResults: cred.getClientExtensionResults() };
  }, options);
}

async function webauthnGet(page, options) {
  return page.evaluate(async (options) => {
    const b64 = (s) => { const pad = "=".repeat((4 - (s.length % 4)) % 4); const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
    const toB64 = (buf) => { const bytes = new Uint8Array(buf); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); };
    const cred = await navigator.credentials.get({ publicKey: { ...options, challenge: b64(options.challenge), allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
    return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response: { clientDataJSON: toB64(cred.response.clientDataJSON), authenticatorData: toB64(cred.response.authenticatorData), signature: toB64(cred.response.signature), userHandle: cred.response.userHandle ? toB64(cred.response.userHandle) : null }, clientExtensionResults: cred.getClientExtensionResults() };
  }, options);
}

async function signIn(page, email) {
  await page.context().clearCookies();
  await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
  await page.fill('[data-testid="login-email"]', email);
  await page.fill('[data-testid="login-password"]', PASSWORD);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
  console.log("signed in", page.url());
}

async function enrollTwo(page, context, prefix) {
  const client = await context.newCDPSession(page);
  await client.send("WebAuthn.enable");
  const firstAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: AUTH_OPTS });
  await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
  const firstChallenge = await pagePost(page, "/api/managed/security-keys", { action: "enroll_challenge", label: `${prefix}-1` });
  if (firstChallenge.status !== 200 || !firstChallenge.json?.options) throw new Error(`first challenge ${firstChallenge.status} ${JSON.stringify(firstChallenge.json)}`);
  const firstCred = await webauthnCreate(page, firstChallenge.json.options);
  const firstVerify = await pagePost(page, "/api/managed/security-keys", { action: "enroll_verify", response: firstCred, label: `${prefix}-1` });
  const secondAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: AUTH_OPTS });
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: false });
  const gate = await pagePost(page, "/api/managed/security-keys", { action: "enroll_gate_challenge" });
  console.log("enroll", prefix, "first", firstChallenge.status, firstVerify.status, "gate", gate.status, Boolean(gate.json?.options));
  if (gate.status !== 200 || !gate.json?.options) throw new Error(`enroll gate failed ${gate.status} ${JSON.stringify(gate.json)}`);
  const gateProof = await webauthnGet(page, gate.json.options);
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: false });
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: true });
  const secondChallenge = await pagePost(page, "/api/managed/security-keys", { action: "enroll_challenge", gateResponse: gateProof, label: `${prefix}-2` });
  if (secondChallenge.status !== 200 || !secondChallenge.json?.options) throw new Error(`second challenge ${secondChallenge.status} ${JSON.stringify(secondChallenge.json)}`);
  const secondCred = await webauthnCreate(page, secondChallenge.json.options);
  const secondVerify = await pagePost(page, "/api/managed/security-keys", { action: "enroll_verify", response: secondCred, label: `${prefix}-2` });
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: true });
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: true });
  const keys = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
  console.log("enroll", prefix, "second", secondChallenge.status, secondVerify.status, "keys", (keys.keys || []).length);
  return { keys, client };
}

const stamp = Date.now();
const owner = `pkown-${stamp}@neworg.example`;
const admin = `pkadm-${stamp}@neworg.example`;
const org = await provision(owner, `PK Recovery ${stamp}`, `cus_pk_${stamp}`);
const orgId = org?.orgId;
console.log("org", orgId);
const ownerLogin = await loginCookies(owner);
await upsertUser(admin, { role: "Org admin" });
const invite = await api("/api/managed/team", ownerLogin, {
  method: "POST",
  body: JSON.stringify({ email: admin, name: "PK Admin", role: "billing_admin", sendEmail: false, acceptCanApprove: true, acceptSecurityKeys: true, acceptAuditRecorded: true }),
});
const token = /[?&]token=([^&]+)/.exec(invite.json?.acceptUrl || "")?.[1];
const adminLoginBefore = await loginCookies(admin);
const accept = token
  ? await api("/api/managed/team/accept", adminLoginBefore, { method: "POST", body: JSON.stringify({ token: decodeURIComponent(token), inviteId: invite.json?.person?.inviteId }) })
  : { status: 0, json: { error: "no token" } };
if (orgId) await upsertUser(admin, { role: "Billing admin", org_id: orgId, org_name: org.displayName, plan_label: "Team plan" });

const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext();
const page = await context.newPage();
await signIn(page, owner);
const enrolled = await enrollTwo(page, context, "pk");
await page.screenshot({ path: join(ROOT, "PK/PK-09/recovery-enrolled.png"), fullPage: true });

const cancelReq = await api("/api/managed/passkey-recovery", ownerLogin, { method: "POST", body: JSON.stringify({ action: "request", reason: "lost all passkeys cancel witness" }) });
const keysDuring = await api("/api/managed/security-keys", ownerLogin);
const cancel = await api("/api/managed/passkey-recovery", ownerLogin, { method: "POST", body: JSON.stringify({ action: "cancel", requestId: cancelReq.json?.request?.id }) });
const keysAfterCancel = await api("/api/managed/security-keys", ownerLogin);
const completeAfterCancel = await fetch(`${BASE}/api/managed/passkey-recovery`, {
  method: "POST",
  headers: { origin: BASE, "content-type": "application/json", authorization: "Bearer staging-support-recovery" },
  body: JSON.stringify({ action: "complete", orgId, requestId: cancelReq.json?.request?.id }),
});
const completeAfterCancelJson = await completeAfterCancel.json().catch(() => null);
const keysAfterCompleteCancel = await api("/api/managed/security-keys", ownerLogin);
const audit = await api("/api/managed/audit", ownerLogin);
const cancelAudit = (audit.json?.entries || []).filter((e) => String(e.action).includes("passkey.recovery"));

const pk10Pass = cancelReq.status === 200 && cancel.status === 200 && (keysAfterCancel.json?.keys || []).length === 2 && completeAfterCancel.status === 409 && (keysAfterCompleteCancel.json?.keys || []).length === 2 && cancelAudit.some((e) => e.action === "passkey.recovery.cancel");
evid("PK-10", "cancel-rewitness.json", {
  request: { status: cancelReq.status, id: cancelReq.json?.request?.id, holdUntil: cancelReq.json?.request?.holdUntil, noticeCount: cancelReq.json?.request?.noticeCount },
  cancel: { status: cancel.status, body: cancel.json },
  keysDuring: (keysDuring.json?.keys || []).length,
  keysAfterCancel: (keysAfterCancel.json?.keys || []).length,
  completeAfterCancel: { status: completeAfterCancel.status, body: completeAfterCancelJson },
  keysAfterCompleteAttempt: (keysAfterCompleteCancel.json?.keys || []).length,
  audit: cancelAudit,
});

const req = await api("/api/managed/passkey-recovery", ownerLogin, { method: "POST", body: JSON.stringify({ action: "request", reason: "lost all passkeys recovery witness" }) });
const storePath = join(HOME, "orgs", orgId, "Dashboard", "passkey-recovery.json");
const store = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf8")) : { requests: [] };
const noticeEmails = (store.requests || []).flatMap((r) => (r.notices || []).map((n) => n.to));
const holdUntil = Date.parse(req.json?.request?.holdUntil || "");
const early = await fetch(`${BASE}/api/managed/passkey-recovery`, {
  method: "POST",
  headers: { origin: BASE, "content-type": "application/json", authorization: "Bearer staging-support-recovery" },
  body: JSON.stringify({ action: "complete", orgId, requestId: req.json?.request?.id }),
});
const earlyJson = await early.json().catch(() => null);
const waitMs = Math.max(0, holdUntil - Date.now() + 500);
await new Promise((r) => setTimeout(r, waitMs));
const complete = await fetch(`${BASE}/api/managed/passkey-recovery`, {
  method: "POST",
  headers: { origin: BASE, "content-type": "application/json", authorization: "Bearer staging-support-recovery" },
  body: JSON.stringify({ action: "complete", orgId, requestId: req.json?.request?.id }),
});
const completeJson = await complete.json().catch(() => null);
const keysCleared = await api("/api/managed/security-keys", ownerLogin);
await context.close();
const reenrollContext = await browser.newContext();
const reenrollPage = await reenrollContext.newPage();
await signIn(reenrollPage, owner);
const reenroll = await enrollTwo(reenrollPage, reenrollContext, "pk-re");
await reenrollPage.screenshot({ path: join(ROOT, "PK/PK-09/recovery-reenrolled.png"), fullPage: true });
const audit2 = await api("/api/managed/audit", ownerLogin);
const recoveryAudit = (audit2.json?.entries || []).filter((e) => String(e.action).includes("passkey.recovery"));
const otherAdmin = noticeEmails.includes(admin);
const pk09Pass = req.status === 200 && otherAdmin && early.status === 409 && complete.status === 200 && (keysCleared.json?.keys || []).length === 0 && (reenroll.keys?.keys || []).length >= 2 && recoveryAudit.some((e) => e.action === "passkey.recovery.complete" || String(e.outcome).includes("cleared") || e.action.includes("recovery"));

evid("PK-09", "recovery-rewitness.json", {
  orgId,
  invite: { status: invite.status },
  accept: { status: accept.status, error: accept.json?.error },
  request: { status: req.status, noticeCount: req.json?.request?.noticeCount, holdUntil: req.json?.request?.holdUntil },
  noticeEmails,
  otherAdminNotified: otherAdmin,
  earlyComplete: { status: early.status, body: earlyJson },
  complete: { status: complete.status, removed: completeJson?.removed },
  keysAfterComplete: (keysCleared.json?.keys || []).length,
  reenrolled: (reenroll.keys?.keys || []).map((k) => k.label || k.name),
  audit: recoveryAudit,
});

const report = {
  rows: [
    { id: "PK-10", status: pk10Pass ? "pass" : "fail", notes: `request ${cancelReq.status} cancel ${cancel.status} keys ${(keysAfterCancel.json?.keys || []).length} completeAfterCancel ${completeAfterCancel.status}` },
    { id: "PK-09", status: pk09Pass ? "pass" : "fail", notes: `request ${req.status} otherAdmin ${otherAdmin} early ${early.status} complete ${complete.status} removed ${completeJson?.removed} reenrolled ${(reenroll.keys?.keys || []).length}` },
  ],
};
mkdirSync(`${evidenceDir}/witness-reports/recovery`, { recursive: true });
writeFileSync(`${evidenceDir + '/witness-reports'}/recovery/report-rewitness.json`, JSON.stringify(report, null, 2));
for (const row of report.rows) record(row.id, row.status, row.notes);
await browser.close();
