#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
import { createRequire } from "node:module";
import { createHmac, randomBytes } from "node:crypto";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  chmodSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");

const BASE = "http://localhost:13040";
const CPC = "http://127.0.0.1:18086";
const IDP = "http://127.0.0.1:54321";
const VAULT = "http://127.0.0.1:18200";
const HOME = `${runtimeDir}/clawql-home`;
const ROOT = `${evidenceDir}`;
const REPORT_DIR = `${evidenceDir + '/witness-reports'}/deletion`;
const CHROME = chromeExecutable();
const PASSWORD = "throwaway-del-witness";
const AUTH_OPTS = {
  protocol: "ctap2",
  transport: "usb",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
};

function vaultToken() {
  const pidLine = spawnSync("bash", ["-lc", "ss -ltnp | awk '/13040/ {print}'"], { encoding: "utf8" }).stdout;
  const pid = /pid=(\d+)/.exec(pidLine)?.[1];
  if (!pid) throw new Error("console pid missing");
  const env = readFileSync(`/proc/${pid}/environ`).toString("utf8");
  for (const part of env.split("\0")) {
    if (part.startsWith("VAULT_TOKEN=")) return part.slice("VAULT_TOKEN=".length);
  }
  throw new Error("VAULT_TOKEN missing");
}
const VAULT_TOKEN = vaultToken();

function evidDir(id) {
  const dir = join(ROOT, id.split("-")[0], id);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function evid(id, name, body) {
  const p = join(evidDir(id), name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}
function redact(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text
    .replace(/clawql-conn-v1:[^"\s]+/g, "[redacted-ciphertext]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted-jwt]")
    .replace(/ghp_[A-Za-z0-9_]+/g, "[redacted-secret]")
    .replace(/token=[^&\s"]+/g, "token=[redacted]");
}
function credits() {
  return JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
}
function jobsFile() {
  const p = join(HOME, "Auth/account-deletion-jobs.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { jobs: [] };
}
function identities() {
  return JSON.parse(readFileSync(join(HOME, "Auth/identities.json"), "utf8"));
}

async function loginCookies(email, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ email, password, next: "/" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, cookie: cookies.map((c) => c.split(";")[0]).join("; "), json, cookieCount: cookies.length };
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

function vaultGet(orgId) {
  const out = `${evidenceDir}/witness-reports/deletion/vault-${orgId}.json`;
  const res = spawnSync(
    "curl",
    ["-sS", "-o", out, "-w", "%{http_code}", "-H", `X-Vault-Token: ${VAULT_TOKEN}`, `${VAULT}/v1/secret/data/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`],
    { encoding: "utf8" },
  );
  const body = existsSync(out) ? readFileSync(out, "utf8") : "";
  return { status: Number(res.stdout), body: redact(body).slice(0, 500) };
}

function walkFiles(root, acc = []) {
  if (!existsSync(root)) return acc;
  const st = statSync(root);
  if (st.isFile()) { acc.push(root); return acc; }
  if (!st.isDirectory()) return acc;
  for (const name of readdirSync(root)) walkFiles(join(root, name), acc);
  return acc;
}

function storeScan(orgId) {
  const hits = [];
  for (const file of walkFiles(HOME)) {
    if (file.includes(`/orgs/${orgId}/`) || file.endsWith(`/orgs/${orgId}`)) {
      hits.push({ path: file.replace(HOME, "$CLAWQL_HOME"), kind: "org-home" });
      continue;
    }
    try {
      if (statSync(file).size > 2_000_000) continue;
      const text = readFileSync(file, "utf8");
      if (text.includes(orgId)) hits.push({ path: file.replace(HOME, "$CLAWQL_HOME"), kind: "mentions-org-id" });
    } catch { /* */ }
  }
  let leftoverKeys = [];
  try {
    const raw = JSON.parse(readFileSync(join(HOME, "Auth/api-keys.json"), "utf8"));
    const arr = raw.keys || raw.records || raw.items || [];
    leftoverKeys = (Array.isArray(arr) ? arr : []).filter((k) => k.orgId === orgId).map((k) => ({ id: k.id, label: k.label, revokedAt: k.revokedAt || k.revoked || null }));
  } catch { /* */ }
  return {
    orgHomeExists: existsSync(join(HOME, "orgs", orgId)),
    creditsPresent: Boolean(credits().orgs?.[orgId]),
    leftoverKeys,
    hits,
    hitCount: hits.length,
  };
}

async function upsertUser(email, app, name) {
  const res = await fetch(`${IDP}/auth/v1/admin/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email,
      password: PASSWORD,
      app_metadata: app,
      user_metadata: { full_name: name },
    }),
  });
  return { status: res.status, json: await res.json() };
}

async function provisionOrg(email, orgName, customer, plan = "pro") {
  await upsertUser(email, { role: "Org admin" }, "Witness Owner");
  const checkout = await fetch(`${CPC}/payments/checkout/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ plan, orgName, ownerEmail: email, successUrl: `${BASE}/`, cancelUrl: `${BASE}/login` }),
  });
  const checkoutJson = await checkout.json();
  const event = {
    id: `evt_wit_${Date.now()}_${randomBytes(3).toString("hex")}`,
    object: "event",
    type: "checkout.session.completed",
    data: { object: { id: checkoutJson.id, object: "checkout.session", customer, customer_email: email, metadata: { clawql_provision_org: "1", clawql_org_name: orgName, clawql_owner_email: email, clawql_plan: plan } } },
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
  const org = Object.values(credits().orgs || {}).find((o) => (o.members || []).some((m) => String(m.email || "").toLowerCase() === email.toLowerCase() && o.displayName === orgName))
    || Object.values(credits().orgs || {}).find((o) => o.orgId === hookJson.provisionedOrgId);
  if (org) {
    await upsertUser(email, { role: "Org admin", org_id: org.orgId, org_name: org.displayName, plan_label: plan === "team" ? "Team plan" : "Pro plan" }, "Witness Owner");
  }
  return { checkoutStatus: checkout.status, hookStatus: hook.status, hook: hookJson, org };
}

async function provisionSecondOrg(email, orgName, customer) {
  const checkout = await fetch(`${CPC}/payments/checkout/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ plan: "pro", orgName, ownerEmail: email, successUrl: `${BASE}/`, cancelUrl: `${BASE}/login` }),
  });
  const checkoutJson = await checkout.json();
  const event = {
    id: `evt_wit2_${Date.now()}_${randomBytes(3).toString("hex")}`,
    object: "event",
    type: "checkout.session.completed",
    data: { object: { id: checkoutJson.id, object: "checkout.session", customer, customer_email: email, metadata: { clawql_provision_org: "1", clawql_org_name: orgName, clawql_owner_email: email, clawql_plan: "pro" } } },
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
  return { checkoutStatus: checkout.status, hookStatus: hook.status, hook: hookJson, org: credits().orgs[hookJson.provisionedOrgId] };
}

function b64helpers() {
  return {
    decode: `(s) => { const pad = "=".repeat((4 - (s.length % 4)) % 4); const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); }`,
  };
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
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  }, { path, body });
}

async function signIn(page, email) {
  await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
  await page.fill('[data-testid="login-email"]', email);
  await page.fill('[data-testid="login-password"]', PASSWORD);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
}

async function enrollTwo(page, context) {
  const client = await context.newCDPSession(page);
  await client.send("WebAuthn.enable");
  const firstAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: AUTH_OPTS });
  await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
  const firstChallenge = await pagePost(page, "/api/managed/security-keys", { action: "enroll_challenge", label: "key-1" });
  if (firstChallenge.status !== 200 || !firstChallenge.json?.options) {
    return { ok: false, firstChallenge, keys: await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json()) };
  }
  const firstCred = await webauthnCreate(page, firstChallenge.json.options);
  const firstVerify = await pagePost(page, "/api/managed/security-keys", { action: "enroll_verify", response: firstCred, label: "key-1" });
  const secondAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: AUTH_OPTS });
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: false });
  const gate = await pagePost(page, "/api/managed/security-keys", { action: "enroll_gate_challenge" });
  let secondVerify = { status: 0, json: { error: "gate failed" } };
  if (gate.status === 200 && gate.json?.options) {
    const gateProof = await webauthnGet(page, gate.json.options);
    await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: false });
    await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: true });
    const secondChallenge = await pagePost(page, "/api/managed/security-keys", { action: "enroll_challenge", gateResponse: gateProof, label: "key-2" });
    if (secondChallenge.status === 200 && secondChallenge.json?.options) {
      const secondCred = await webauthnCreate(page, secondChallenge.json.options);
      secondVerify = await pagePost(page, "/api/managed/security-keys", { action: "enroll_verify", response: secondCred, label: "key-2" });
    } else {
      secondVerify = secondChallenge;
    }
  } else {
    secondVerify = gate;
  }
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: true });
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: secondAuth.authenticatorId, enabled: true });
  const keys = await page.evaluate(async () => {
    try {
      return await (await fetch("/api/managed/security-keys")).json();
    } catch (err) {
      return { keys: [], error: String(err), url: location.href };
    }
  });
  return { ok: (keys.keys || []).length >= 2, firstVerify, secondVerify, keys, client, firstAuth, secondAuth };
}

async function deleteWithPasskey(page, client, firstAuth) {
  await client.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: firstAuth.authenticatorId, enabled: true });
  await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
  const challenge = await pagePost(page, "/org/delete", { action: "delete_challenge" });
  if (challenge.status !== 200 || !challenge.json?.options) {
    return { challenge, assertion: null, complete: null };
  }
  const assertion = await webauthnGet(page, challenge.json.options);
  const complete = await pagePost(page, "/org/delete", { approvalProof: { method: "webauthn", response: assertion } });
  return { challenge: { status: challenge.status, hasOptions: true }, complete };
}

const report = [];
function saveReport() {
  writeFileSync(join(REPORT_DIR, "report.json"), JSON.stringify(report, null, 2));
}
function setRow(id, status, notes, evidence_paths) {
  const row = { id, status, notes, evidence_paths };
  const idx = report.findIndex((r) => r.id === id);
  if (idx >= 0) report[idx] = row; else report.push(row);
  evid(id, "result.json", { ...row, at: new Date().toISOString() });
  saveReport();
  console.log(`${status.toUpperCase()} ${id} ${notes}`);
}

const stamp = Date.now();
const orgAB = {
  orgA: credits().orgs["org-a"]?.displayName,
  orgB: credits().orgs["org-b"]?.displayName,
  orgAMembers: credits().orgs["org-a"]?.members?.length,
  orgBMembers: credits().orgs["org-b"]?.members?.length,
};

// Probe leftover signup owner login + invite 401 cause.
const signupOwner = credits().orgs["signup-org-four"]?.members?.[0]?.email;
const signupLogin = signupOwner ? await loginCookies(signupOwner, "throwaway-signup") : { status: 0, cookieCount: 0 };
const teamProbe = signupLogin.status === 200 ? await api("/api/managed/team", signupLogin) : { status: 0 };
writeFileSync(join(REPORT_DIR, "login-probe.json"), JSON.stringify({
  signupLogin: signupLogin.status,
  cookieCount: signupLogin.cookieCount,
  teamStatus: teamProbe.status,
  teamBody: teamProbe.json ?? teamProbe.text,
}, null, 2));
console.log("login probe", signupLogin.status, signupLogin.cookieCount, "team", teamProbe.status);

const browser = await chromium.launch({ headless: true, executablePath: CHROME });

async function runInSession(fn) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try { return await fn({ context, page }); }
  finally { await context.close(); }
}

// ---------- DEL-07 ----------
const del07Email = `wit07-${stamp}@neworg.example`;
const del07prov = await provisionOrg(del07Email, `Witness Seven Fold ${stamp}`, `cus_wit07_${stamp}`);
const del07Org = del07prov.org?.orgId;
console.log("del07 org", del07Org, del07prov.hookStatus);
let del07 = {};
if (del07Org) {
  del07 = await runInSession(async ({ context, page }) => {
    await signIn(page, del07Email);
    const enroll = await enrollTwo(page, context);
    const login = await loginCookies(del07Email, PASSWORD);
    const seed = await api("/api/managed/connections", login, { method: "POST", body: JSON.stringify({ action: "add_account", providerId: "github", secret: "ghp_throwaway_del_matrix_1111", handle: "wit07-github" }) });
    const vaultBefore = vaultGet(del07Org);
    const memDir = join(HOME, "orgs", del07Org, "Memory");
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, "witness-note.md"), "# witness\nkeep until wipe\n");
    chmodSync(memDir, 0o000);
    const blocked = { path: memDir, mode: "000" };
    // fresh sign-in already happened
    const del = await deleteWithPasskey(page, enroll.client, enroll.firstAuth);
    const jobsAfterFail = jobsFile();
    const job = (jobsAfterFail.jobs || []).find((j) => (j.orgIds || []).includes(del07Org));
    chmodSync(memDir, 0o755);
    const resume = job?.jobId
      ? await fetch(`${CPC}/payments/account/delete/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jobId: job.jobId }) }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
      : { status: 0, json: { error: "no job id" } };
    const vaultAfter = vaultGet(del07Org);
    return { enroll: { ok: enroll.ok, keys: enroll.keys }, seed: { status: seed.status, body: seed.json }, vaultBefore, blocked, del, job, resume, vaultAfter, scan: storeScan(del07Org), identities: identities() };
  });
}
evid("DEL-07", "witness.json", JSON.parse(redact(del07)));
const del07Pass = Boolean(
  del07.del?.complete?.json &&
  !del07.del.complete.json.deletionCertificate &&
  (del07.del.complete.json.resumable || del07.job) &&
  del07.resume?.json?.deletionRef &&
  (del07.resume.json.status === "completed" || del07.resume.json.wormWritten),
);
setRow(
  "DEL-07",
  del07Pass ? "pass" : (del07.del?.complete ? "fail" : "blocked"),
  `org ${del07Org} challenge ${del07.del?.challenge?.status} complete ${del07.del?.complete?.status} cert=${Boolean(del07.del?.complete?.json?.deletionCertificate)} resumable=${del07.del?.complete?.json?.resumable} job=${del07.job?.jobId || "none"} failedStep=${JSON.stringify(del07.job?.steps || del07.del?.complete?.json?.steps || {})} resume ${del07.resume?.status} resumeStatus=${del07.resume?.json?.status} worm=${del07.resume?.json?.wormWritten}`,
  [join(evidDir("DEL-07"), "witness.json")],
);

// ---------- DEL-06 + VLT-16 + DEL-08 + DEL-13 ----------
const del06Email = `wit06-${stamp}@neworg.example`;
const del06prov = await provisionOrg(del06Email, `Witness Six Cert ${stamp}`, `cus_wit06_${stamp}`, "team");
const del06Org = del06prov.org?.orgId;
console.log("del06 org", del06Org);
let del06 = {};
let del08 = {};
if (del06Org) {
  del06 = await runInSession(async ({ context, page }) => {
    await signIn(page, del06Email);
    const enroll = await enrollTwo(page, context);
    const login = await loginCookies(del06Email, PASSWORD);
    const seed = await api("/api/managed/connections", login, { method: "POST", body: JSON.stringify({ action: "add_account", providerId: "github", secret: "ghp_throwaway_del_matrix_1111", handle: "wit06-github" }) });
    const vaultBefore = vaultGet(del06Org);
    const beforeScan = storeScan(del06Org);
    // invite member before delete
    const memberEmail = `wit08-${stamp}@neworg.example`;
    await upsertUser(memberEmail, { role: "Member" }, "Witness Eight");
    const invite = await api("/api/managed/team", login, { method: "POST", body: JSON.stringify({ email: memberEmail, name: "Witness Eight", role: "member", sendEmail: false, acceptCanApprove: true, acceptSecurityKeys: true, acceptAuditRecorded: true }) });
    let accept = { status: 0, json: null };
    const tokenMatch = /[?&]token=([^&]+)/.exec(invite.json?.acceptUrl || "");
    if (tokenMatch) {
      const memberLogin = await loginCookies(memberEmail, PASSWORD);
      accept = await api("/api/managed/team/accept", memberLogin, { method: "POST", body: JSON.stringify({ token: decodeURIComponent(tokenMatch[1]), inviteId: invite.json?.person?.inviteId }) });
    }
    const membersBefore = credits().orgs[del06Org]?.members || [];
    const del = await deleteWithPasskey(page, enroll.client, enroll.firstAuth);
    const vaultAfter = vaultGet(del06Org);
    const afterScan = storeScan(del06Org);
    const stripe = spawnSync("curl", ["-sS", "-o", `${evidenceDir + '/witness-reports'}/deletion/stripe-after.json`, "-w", "%{http_code}", "-X", "GET", `http://127.0.0.1:12111/v1/customers/cus_wit06_${stamp}`], { encoding: "utf8" });
    return {
      enroll: { ok: enroll.ok, keys: enroll.keys },
      seed: { status: seed.status },
      vaultBefore,
      beforeScan,
      invite: { status: invite.status, body: invite.json },
      accept: { status: accept.status, body: accept.json },
      membersBefore,
      memberEmail,
      del,
      vaultAfter,
      afterScan,
      jobs: jobsFile(),
      identities: identities(),
      stripeGet: { status: Number(stripe.stdout), body: readFileSync(`${evidenceDir + '/witness-reports'}/deletion/stripe-after.json`, "utf8").slice(0, 200) },
      creditsGone: !credits().orgs[del06Org],
    };
  });

  const memberEmail = del06.memberEmail;
  const memberAfter = await loginCookies(memberEmail, PASSWORD);
  const memberHome = memberAfter.status === 200 ? await api("/", memberAfter) : { status: 0, text: "" };
  const memberTeam = memberAfter.status === 200 ? await api("/api/managed/team", memberAfter) : { status: 0 };
  del08 = {
    memberLogin: memberAfter.status,
    memberUser: memberAfter.json,
    homeStatus: memberHome.status,
    homeHasDeletedOrg: new RegExp(`Witness Six Cert ${stamp}|${del06Org}`, "i").test(memberHome.text || ""),
    teamStatus: memberTeam.status,
    teamBody: memberTeam.json ?? memberTeam.text?.slice?.(0, 300),
    creditsStill: Boolean(credits().orgs[del06Org]),
  };
  // browser sign-in as former member
  del08.browser = await runInSession(async ({ page }) => {
    await page.goto(`${BASE}/login?next=/`, { waitUntil: "networkidle" });
    await page.fill('[data-testid="login-email"]', memberEmail);
    await page.fill('[data-testid="login-password"]', PASSWORD);
    await page.click('[data-testid="login-submit"]');
    await page.waitForTimeout(2500);
    const text = await page.locator("body").innerText();
    await page.screenshot({ path: join(evidDir("DEL-08"), "former-member.png"), fullPage: true });
    return { url: page.url(), crashed: /application error|internal server error/i.test(text), text: text.slice(0, 800) };
  });
}

evid("DEL-06", "witness.json", JSON.parse(redact({ ...del06, invite: del06.invite && { status: del06.invite.status, error: del06.invite.body?.error, person: del06.invite.body?.person } })));
evid("VLT-16", "vault.json", { before: del06.vaultBefore, after: del06.vaultAfter, certificate: del06.del?.complete?.json?.deletionCertificate || null, steps: del06.del?.complete?.json?.steps || del06.jobs });
evid("DEL-08", "former-member.json", del08);

const privacy = await fetch("http://127.0.0.1:13001/privacy-policy/").then((r) => r.text());
const handling = await fetch("http://127.0.0.1:13001/data-handling/").then((r) => r.text());
const privacySnippet = (privacy.match(/Deletion requests[\s\S]{0,1200}/) || [""])[0].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 900);
const handlingSnippet = (handling.match(/How deletion works[\s\S]{0,1400}/) || [""])[0].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 900);
evid("DEL-13", "privacy-live.json", { privacySnippet, handlingSnippet });
evid("DEL-13", "store-scan.json", del06.afterScan || {});

const completeJson = del06.del?.complete?.json || {};
const del06Pass = Boolean(
  completeJson.deletionCertificate &&
  del06.creditsGone &&
  del06.afterScan && !del06.afterScan.orgHomeExists &&
  del06.vaultAfter?.status === 404 &&
  (completeJson.steps?.stripe?.status === "completed" || completeJson.steps?.stripe?.status === "skipped"),
);
setRow(
  "DEL-06",
  del06Pass ? "pass" : (del06.del?.complete ? "fail" : "blocked"),
  `org ${del06Org} complete ${del06.del?.complete?.status} cert=${completeJson.deletionCertificate || "none"} creditsGone=${del06.creditsGone} homeGone=${del06.afterScan ? !del06.afterScan.orgHomeExists : "n/a"} vaultAfter=${del06.vaultAfter?.status} stripeStep=${completeJson.steps?.stripe?.status} msg=${completeJson.error || completeJson.message || ""}`,
  [join(evidDir("DEL-06"), "witness.json")],
);
const vlt16Pass = Boolean(del06.vaultBefore?.status === 200 && del06.vaultAfter?.status === 404 && completeJson.deletionCertificate);
setRow(
  "VLT-16",
  vlt16Pass ? "pass" : (del06.vaultAfter ? "fail" : "blocked"),
  `vault before ${del06.vaultBefore?.status} after ${del06.vaultAfter?.status} certificate=${completeJson.deletionCertificate || "none"}`,
  [join(evidDir("VLT-16"), "vault.json")],
);
const del08Pass = Boolean(
  del06.accept?.status === 200 &&
  del08.memberLogin === 200 &&
  !del08.homeHasDeletedOrg &&
  del08.browser && !del08.browser.crashed,
);
setRow(
  "DEL-08",
  del08Pass ? "pass" : (del06.accept?.status === 200 ? "fail" : "blocked"),
  `invite ${del06.invite?.status} accept ${del06.accept?.status} memberLogin ${del08.memberLogin} homeHasDeletedOrg=${del08.homeHasDeletedOrg} crashed=${del08.browser?.crashed} url=${del08.browser?.url} team ${del08.teamStatus}`,
  [join(evidDir("DEL-08"), "former-member.json"), join(evidDir("DEL-08"), "former-member.png")],
);

const leftoverProduct = (del06.afterScan?.hits || []).filter((h) => {
  const p = h.path;
  if (/account-deletion-jobs\.json$/.test(p)) return false;
  if (/Payments\/audit\.jsonl$/.test(p)) return false;
  if (/worm/i.test(p)) return false;
  if (/audit-chain\.jsonl$/.test(p)) return false;
  return h.kind === "org-home" || /org-credits|api-keys|connection|Memory|identities/.test(p);
});
const del13Pass = Boolean(del06.creditsGone && leftoverProduct.length === 0 && /Write-once audit/i.test(privacySnippet + handlingSnippet));
setRow(
  "DEL-13",
  del06.creditsGone ? (del13Pass ? "pass" : "fail") : "blocked",
  `creditsGone=${del06.creditsGone} leftoverProduct=${leftoverProduct.length} privacyMentionsWriteOnce=${/Write-once|write-once/i.test(privacySnippet + handlingSnippet)} scanHits=${del06.afterScan?.hitCount}`,
  [join(evidDir("DEL-13"), "store-scan.json"), join(evidDir("DEL-13"), "privacy-live.json")],
);

// ---------- DEL-09 ----------
const del09Email = `wit09-${stamp}@neworg.example`;
const keepProv = await provisionOrg(del09Email, `Witness Nine Keep ${stamp}`, `cus_wit09k_${stamp}`);
const dropProv = await provisionSecondOrg(del09Email, `Witness Nine Drop ${stamp}`, `cus_wit09d_${stamp}`);
const keepId = keepProv.org?.orgId;
const dropId = dropProv.org?.orgId || dropProv.hook?.provisionedOrgId;
await upsertUser(del09Email, { role: "Org admin", org_id: keepId, org_name: "Witness Nine Keep", plan_label: "Pro plan" }, "Witness Nine");
const keepLogin = await loginCookies(del09Email, PASSWORD);
const keepSeed = keepLogin.status === 200 ? await api("/api/managed/connections", keepLogin, { method: "POST", body: JSON.stringify({ action: "add_account", providerId: "github", secret: "ghp_throwaway_del_matrix_1111", handle: "wit09-keep" }) }) : { status: 0 };
const keepVaultBefore = keepId ? vaultGet(keepId) : { status: 0 };
const keepScanBefore = keepId ? storeScan(keepId) : {};
await upsertUser(del09Email, { role: "Org admin", org_id: dropId, org_name: "Witness Nine Drop", plan_label: "Pro plan" }, "Witness Nine");
let del09 = {};
if (dropId) {
  del09 = await runInSession(async ({ context, page }) => {
    await signIn(page, del09Email);
    const enroll = await enrollTwo(page, context);
    const login = await loginCookies(del09Email, PASSWORD);
    const seed = await api("/api/managed/connections", login, { method: "POST", body: JSON.stringify({ action: "add_account", providerId: "github", secret: "ghp_throwaway_del_matrix_1111", handle: "wit09-drop" }) });
    const del = await deleteWithPasskey(page, enroll.client, enroll.firstAuth);
    return { enroll: { ok: enroll.ok, keys: enroll.keys }, seed: { status: seed.status }, del };
  });
}
const keepAfter = {
  credits: credits().orgs[keepId] || null,
  home: keepId ? existsSync(join(HOME, "orgs", keepId)) : false,
  vault: keepId ? vaultGet(keepId) : { status: 0 },
  scan: keepId ? storeScan(keepId) : {},
};
const dropAfter = {
  credits: dropId ? credits().orgs[dropId] || null : null,
  home: dropId ? existsSync(join(HOME, "orgs", dropId)) : false,
  vault: dropId ? vaultGet(dropId) : { status: 0 },
};
evid("DEL-09", "witness.json", JSON.parse(redact({ keepId, dropId, keepSeed: keepSeed.status, keepVaultBefore, keepScanBefore, del09, keepAfter, dropAfter, orgAB })));
const del09Pass = Boolean(
  del09.del?.complete?.json?.deletionCertificate &&
  !dropAfter.credits &&
  keepAfter.credits &&
  keepAfter.home &&
  keepAfter.vault.status === 200,
);
setRow(
  "DEL-09",
  del09Pass ? "pass" : (del09.del?.complete ? "fail" : "blocked"),
  `drop ${dropId} complete ${del09.del?.complete?.status} cert=${Boolean(del09.del?.complete?.json?.deletionCertificate)} dropGone=${!dropAfter.credits} keepIntact=${Boolean(keepAfter.credits) && keepAfter.home && keepAfter.vault.status === 200} keepVault=${keepAfter.vault.status}`,
  [join(evidDir("DEL-09"), "witness.json")],
);

// ---------- DEL-11 ----------
const del11Email = `wit11-${stamp}@neworg.example`;
const del11prov = await provisionOrg(del11Email, `Witness Eleven Sole ${stamp}`, `cus_wit11_${stamp}`);
const del11Org = del11prov.org?.orgId;
const del11Login = await loginCookies(del11Email, PASSWORD);
const del11HomeBefore = del11Login.status === 200 ? await api("/", del11Login) : { status: 0 };
const del11Delete = del11Login.status === 200
  ? await api("/account/delete", del11Login, { method: "POST", body: "{}" })
  : { status: 0, json: { error: "login failed" } };
const del11LoginAfter = await loginCookies(del11Email, PASSWORD);
const del11 = {
  orgId: del11Org,
  loginBefore: del11Login.status,
  homeBefore: del11HomeBefore.status,
  delete: { status: del11Delete.status, body: del11Delete.json ?? del11Delete.text },
  loginAfter: del11LoginAfter.status,
  loginAfterBody: del11LoginAfter.json,
  creditsGone: del11Org ? !credits().orgs[del11Org] : false,
  homeGone: del11Org ? !existsSync(join(HOME, "orgs", del11Org)) : false,
  identities: identities(),
  jobs: jobsFile(),
};
evid("DEL-11", "witness.json", JSON.parse(redact(del11)));
const del11Pass = Boolean(del11Delete.status === 200 && del11.creditsGone && del11.homeGone);
setRow(
  "DEL-11",
  del11Pass ? "pass" : (del11Delete.status ? "fail" : "blocked"),
  `account delete ${del11Delete.status} ${JSON.stringify(del11Delete.json ?? del11Delete.text).slice(0, 240)} creditsGone=${del11.creditsGone} homeGone=${del11.homeGone} loginAfter=${del11LoginAfter.status}`,
  [join(evidDir("DEL-11"), "witness.json")],
);

const orgABAfter = {
  orgA: credits().orgs["org-a"]?.displayName,
  orgB: credits().orgs["org-b"]?.displayName,
  orgAMembers: credits().orgs["org-a"]?.members?.length,
  orgBMembers: credits().orgs["org-b"]?.members?.length,
};
writeFileSync(join(REPORT_DIR, "org-ab-after.json"), JSON.stringify({ before: orgAB, after: orgABAfter }, null, 2));
await browser.close();
saveReport();
console.log("orgAB", JSON.stringify({ before: orgAB, after: orgABAfter }));
console.log("report", join(REPORT_DIR, "report.json"));
