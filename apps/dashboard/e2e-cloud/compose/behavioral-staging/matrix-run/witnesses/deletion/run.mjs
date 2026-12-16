#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
/**
 * Honest Launch-matrix deletion witness against throwaway staging.
 * Evidence only. Does not write run-results.json or the git repo.
 */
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
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");

const BASE = "http://localhost:13040";
const GW = "http://127.0.0.1:18080";
const CPC = "http://127.0.0.1:18086";
const IDP = "http://127.0.0.1:54321";
const VAULT = "http://127.0.0.1:18200";
const HOME = `${runtimeDir}/clawql-home`;
const ROOT = `${evidenceDir}`;
const REPORT_DIR = `${evidenceDir + '/witness-reports'}/deletion`;
const CHROME = chromeExecutable();
const PASSWORD = "throwaway-del-matrix";
const AUTH_OPTS = {
  protocol: "ctap2",
  transport: "usb",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
};

mkdirSync(REPORT_DIR, { recursive: true });

function vaultToken() {
  if (process.env.VAULT_TOKEN?.trim()) return process.env.VAULT_TOKEN.trim();
  const pid = spawnSync("bash", ["-lc", "ss -ltnp | awk '/13040/ {print}'"], { encoding: "utf8" }).stdout;
  const match = /pid=(\d+)/.exec(pid);
  if (!match) throw new Error("console pid missing");
  const env = readFileSync(`/proc/${match[1]}/environ`);
  for (const part of env.toString("utf8").split("\0")) {
    if (part.startsWith("VAULT_TOKEN=")) return part.slice("VAULT_TOKEN=".length);
  }
  throw new Error("VAULT_TOKEN missing from console process");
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
    .replace(/"inviteToken"\s*:\s*"[^"]+"/g, '"inviteToken":"[redacted]"')
    .replace(/token=[^&\s"]+/g, "token=[redacted]");
}

function credits() {
  return JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
}
function identities() {
  return JSON.parse(readFileSync(join(HOME, "Auth/identities.json"), "utf8"));
}
function jobs() {
  const p = join(HOME, "Auth/account-deletion-jobs.json");
  if (!existsSync(p)) return { jobs: [] };
  return JSON.parse(readFileSync(p, "utf8"));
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
  try {
    json = JSON.parse(text);
  } catch {
    /* */
  }
  return {
    status: res.status,
    cookie: cookies.map((c) => c.split(";")[0]).join("; "),
    json,
    text,
  };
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
  try {
    json = JSON.parse(text);
  } catch {
    /* */
  }
  return { status: res.status, text, json };
}

function vaultGet(orgId) {
  const res = spawnSync(
    "curl",
    [
      "-sS",
      "-o",
      `${evidenceDir + '/witness-reports'}/deletion/vault-last.json`,
      "-w",
      "%{http_code}",
      "-H",
      `X-Vault-Token: ${VAULT_TOKEN}`,
      `${VAULT}/v1/secret/data/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`,
    ],
    { encoding: "utf8" },
  );
  const body = existsSync(`${evidenceDir + '/witness-reports'}/deletion/vault-last.json`)
    ? readFileSync(`${evidenceDir + '/witness-reports'}/deletion/vault-last.json`, "utf8")
    : "";
  return { status: Number(res.stdout), body: redact(body).slice(0, 400) };
}

function walkFiles(root, acc = []) {
  if (!existsSync(root)) return acc;
  const st = statSync(root);
  if (st.isFile()) {
    acc.push(root);
    return acc;
  }
  if (!st.isDirectory()) return acc;
  for (const name of readdirSync(root)) {
    walkFiles(join(root, name), acc);
  }
  return acc;
}

function storeScan(orgId) {
  const hits = [];
  for (const file of walkFiles(HOME)) {
    if (file.includes(`/orgs/${orgId}`)) {
      hits.push({ path: file, kind: "org-home" });
      continue;
    }
    let text = "";
    try {
      if (statSync(file).size > 2_000_000) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (text.includes(orgId)) hits.push({ path: file, kind: "mentions-org-id" });
  }
  const keys = JSON.parse(readFileSync(join(HOME, "Auth/api-keys.json"), "utf8"));
  const leftoverKeys = (keys.keys || keys.records || keys.items || Object.values(keys).find(Array.isArray) || [])
    .filter((k) => k && (k.orgId === orgId || String(k.subjectId || "").startsWith(`${orgId}:`)));
  return {
    orgHomeExists: existsSync(join(HOME, "orgs", orgId)),
    creditsPresent: Boolean(credits().orgs?.[orgId]),
    leftoverKeys: leftoverKeys.map((k) => ({ id: k.id, orgId: k.orgId, label: k.label, revoked: k.revoked })),
    hits: hits.slice(0, 80),
    hitCount: hits.length,
  };
}

async function createUser(email, meta = {}) {
  const res = await fetch(`${IDP}/auth/v1/admin/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email,
      password: PASSWORD,
      app_metadata: { role: "Org admin", ...(meta.app || {}) },
      user_metadata: { full_name: meta.name || "Del Matrix User" },
    }),
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function bindUserOrg(email, orgId, orgName, role = "Org admin") {
  return createUser(email, {
    name: "Del Matrix User",
    app: { role, org_id: orgId, org_name: orgName, plan_label: "Pro plan" },
  });
}

async function provisionOrg({ email, orgName, customer }) {
  const checkout = await fetch(`${CPC}/payments/checkout/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      plan: "pro",
      orgName,
      ownerEmail: email,
      successUrl: `${BASE}/`,
      cancelUrl: `${BASE}/login`,
    }),
  });
  const checkoutJson = await checkout.json();
  const event = {
    id: `evt_del_${Date.now()}_${randomBytes(3).toString("hex")}`,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: checkoutJson.id,
        object: "checkout.session",
        customer,
        customer_email: email,
        metadata: {
          clawql_provision_org: "1",
          clawql_org_name: orgName,
          clawql_owner_email: email,
          clawql_plan: "pro",
        },
      },
    },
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
  const org = Object.values(credits().orgs || {}).find((o) =>
    (o.members || []).some((m) => String(m.email || "").toLowerCase() === email.toLowerCase()),
  );
  if (org) await bindUserOrg(email, org.orgId, org.displayName || orgName);
  return { checkoutStatus: checkout.status, checkout: checkoutJson, hookStatus: hook.status, hook: hookJson, org };
}

async function withBrowser(fn) {
  const browser = await chromium.launch({ headless: true, executablePath: CHROME });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    return await fn({ browser, context, page });
  } finally {
    await context.close();
    await browser.close();
  }
}

async function signInPage(page, email, password) {
  await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
  await page.fill('[data-testid="login-email"]', email);
  await page.fill('[data-testid="login-password"]', password);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
}

async function addAuthenticator(context, page) {
  const client = await context.newCDPSession(page);
  await client.send("WebAuthn.enable");
  const added = await client.send("WebAuthn.addVirtualAuthenticator", { options: AUTH_OPTS });
  return { client, added };
}

async function enrollTwoKeys(page, context) {
  await addAuthenticator(context, page);
  await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="profile-add-key"]', { timeout: 15000 });
  await page.click('[data-testid="profile-add-key"]');
  await page.waitForTimeout(2500);
  const after1 = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
  const err1 = await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "");
  await addAuthenticator(context, page);
  await page.click('[data-testid="profile-add-key"]');
  await page.waitForTimeout(3000);
  const after2 = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
  const err2 = await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "");
  return {
    keys1: after1?.keys?.length || 0,
    keys2: after2?.keys?.length || 0,
    err1,
    err2,
    keys: after2?.keys || [],
  };
}

async function deleteOrgViaUi(page) {
  await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="settings-delete-org"]', { timeout: 15000 });
  const [resp] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().includes("/org/delete") && r.request().method() === "POST" && !String(r.request().postData() || "").includes("delete_challenge"),
      { timeout: 25000 },
    ).catch(() => null),
    page.click('[data-testid="settings-delete-org"]'),
  ]);
  await page.waitForTimeout(1500);
  const message = await page.locator('[data-testid="settings-delete-org-message"]').textContent().catch(() => "");
  let body = null;
  let status = resp ? resp.status() : 0;
  if (resp) {
    try {
      body = await resp.json();
    } catch {
      body = await resp.text();
    }
  }
  return { status, body, message };
}

async function deleteOrgViaPageFetch(page) {
  return page.evaluate(async () => {
    const challengeRes = await fetch("/org/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete_challenge" }),
    });
    const challenged = await challengeRes.json().catch(() => ({}));
    if (!challengeRes.ok || !challenged.options) {
      return { challengeStatus: challengeRes.status, challenged, complete: null };
    }
    const { startAuthentication } = await import("/_next/static/chunks/not-used.js").catch(() => ({ startAuthentication: null }));
    void startAuthentication;
    // Use the same browser helper the Settings page uses.
    const mod = await import("https://invalid.local").catch(() => null);
    void mod;
    const webauthn = window.PublicKeyCredential;
    if (!webauthn) return { challengeStatus: challengeRes.status, challenged, complete: { error: "no webauthn" } };
    // Fall through: caller should use Settings UI. This helper only returns the challenge.
    return { challengeStatus: challengeRes.status, challenged, complete: null };
  });
}

const report = [];
function saveReport() {
  writeFileSync(join(REPORT_DIR, "report.json"), JSON.stringify(report, null, 2));
}

const log = [];
function note(msg) {
  log.push({ at: new Date().toISOString(), msg });
  console.log(msg);
}

const orgABBefore = {
  orgA: credits().orgs["org-a"] ? { members: credits().orgs["org-a"].members.length, name: credits().orgs["org-a"].displayName } : null,
  orgB: credits().orgs["org-b"] ? { members: credits().orgs["org-b"].members.length, name: credits().orgs["org-b"].displayName } : null,
};
evid("DEL-06", "org-ab-before.json", orgABBefore);

const signup = credits().orgs["signup-org-four"];
const signupOwner = signup?.members?.[0]?.email;
const signupLogin = signupOwner ? await loginCookies(signupOwner, "throwaway-signup") : { status: 0 };
note(`signup-org-four present=${Boolean(signup)} ownerLogin=${signupLogin.status}`);

const stamp = Date.now();
const users = {
  del07: `del07-${stamp}@neworg.example`,
  del06: signupLogin.status === 200 && signup ? signupOwner : `del06-${stamp}@neworg.example`,
  del06Password: signupLogin.status === 200 && signup ? "throwaway-signup" : PASSWORD,
  del09: `del09-${stamp}@neworg.example`,
  del11: `del11-${stamp}@neworg.example`,
  del08Member: `del08-member-${stamp}@neworg.example`,
};

const setup = { signupLogin: signupLogin.status, users: { ...users, del06Password: undefined } };

if (!(signupLogin.status === 200 && signup)) {
  await createUser(users.del06, { name: "Del Six Owner" });
  const made = await provisionOrg({ email: users.del06, orgName: "Del Six Cert", customer: `cus_del06_${stamp}` });
  setup.del06Provision = { hook: made.hookStatus, orgId: made.org?.orgId };
}

await createUser(users.del07, { name: "Del Seven Owner" });
const del07prov = await provisionOrg({ email: users.del07, orgName: "Del Seven Fold", customer: `cus_del07_${stamp}` });
setup.del07 = { hook: del07prov.hookStatus, orgId: del07prov.org?.orgId, org: del07prov.org };

await createUser(users.del09, { name: "Del Nine Owner" });
const del09keep = await provisionOrg({ email: users.del09, orgName: "Del Nine Keep", customer: `cus_del09k_${stamp}` });
// Second org for same owner: provision by orgName slug; then bind user back? session is single org_id.
const del09dropCheckout = await fetch(`${CPC}/payments/checkout/session`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    plan: "pro",
    orgName: "Del Nine Drop",
    ownerEmail: users.del09,
    successUrl: `${BASE}/`,
    cancelUrl: `${BASE}/login`,
  }),
});
const del09dropCheckoutJson = await del09dropCheckout.json();
const dropEvent = {
  id: `evt_del09_${stamp}`,
  object: "event",
  type: "checkout.session.completed",
  data: {
    object: {
      id: del09dropCheckoutJson.id,
      object: "checkout.session",
      customer: `cus_del09d_${stamp}`,
      customer_email: users.del09,
      metadata: {
        clawql_provision_org: "1",
        clawql_org_name: "Del Nine Drop",
        clawql_owner_email: users.del09,
        clawql_plan: "pro",
      },
    },
  },
};
const dropPayload = JSON.stringify(dropEvent);
const dropTs = Math.floor(Date.now() / 1000);
const dropSig = createHmac("sha256", "whsec_throwaway").update(`${dropTs}.${dropPayload}`).digest("hex");
const dropHook = await fetch(`${CPC}/events/inbound/stripe`, {
  method: "POST",
  headers: { "content-type": "application/json", "stripe-signature": `t=${dropTs},v1=${dropSig}` },
  body: dropPayload,
});
const dropHookJson = await dropHook.json();
setup.del09 = {
  keep: { hook: del09keep.hookStatus, orgId: del09keep.org?.orgId },
  dropHook: dropHook.status,
  dropHookJson,
  orgs: Object.values(credits().orgs)
    .filter((o) => (o.members || []).some((m) => m.email === users.del09))
    .map((o) => ({ orgId: o.orgId, name: o.displayName, members: o.members })),
};

await createUser(users.del11, { name: "Del Eleven Owner" });
const del11prov = await provisionOrg({ email: users.del11, orgName: "Del Eleven Sole", customer: `cus_del11_${stamp}` });
setup.del11 = { hook: del11prov.hookStatus, orgId: del11prov.org?.orgId };

writeFileSync(join(REPORT_DIR, "setup.json"), JSON.stringify(setup, null, 2));
note(`setup ${JSON.stringify({ del07: setup.del07?.orgId, del09: setup.del09, del11: setup.del11, del06User: users.del06 })}`);

async function seedConnection(login, handle) {
  return api("/api/managed/connections", login, {
    method: "POST",
    body: JSON.stringify({
      action: "add_account",
      providerId: "github",
      secret: "ghp_throwaway_del_matrix_1111",
      handle,
    }),
  });
}

async function prepareOwner(email, password, orgId, handle) {
  return withBrowser(async ({ context, page }) => {
    await signInPage(page, email, password);
    const enroll = await enrollTwoKeys(page, context);
    await page.screenshot({ path: join(evidDir("DEL-06"), `${orgId}-profile-keys.png`), fullPage: true });
    const login = await loginCookies(email, password);
    const seed = await seedConnection(login, handle);
    const vault = vaultGet(orgId);
    const home = await api("/", login);
    return {
      enroll,
      seed: { status: seed.status, body: seed.json ?? seed.text.slice(0, 300) },
      vault,
      homeStatus: home.status,
      loginStatus: login.status,
      pageUrl: page.url(),
    };
  });
}

const del06OrgId = credits().orgs["signup-org-four"] && users.del06 === signupOwner
  ? "signup-org-four"
  : Object.values(credits().orgs).find((o) => (o.members || []).some((m) => m.email === users.del06))?.orgId;

const prep = {};
prep.del07 = await prepareOwner(users.del07, PASSWORD, setup.del07.orgId, "del07-github");
prep.del06 = await prepareOwner(users.del06, users.del06Password, del06OrgId, "del06-github");
const keepId = setup.del09.keep.orgId;
const dropId = (setup.del09.orgs.find((o) => o.orgId !== keepId) || {}).orgId;
if (keepId) {
  await bindUserOrg(users.del09, keepId, "Del Nine Keep");
  prep.del09keep = await prepareOwner(users.del09, PASSWORD, keepId, "del09-keep-github");
}
if (dropId) {
  await bindUserOrg(users.del09, dropId, "Del Nine Drop");
  prep.del09drop = await prepareOwner(users.del09, PASSWORD, dropId, "del09-drop-github");
}
prep.del11 = await prepareOwner(users.del11, PASSWORD, setup.del11.orgId, "del11-github");
writeFileSync(join(REPORT_DIR, "prep.json"), JSON.stringify(prep, null, 2));
note(`prep keys del07=${prep.del07.enroll.keys2} del06=${prep.del06.enroll.keys2} vault07=${prep.del07.vault.status} vault06=${prep.del06.vault.status}`);

// Invite DEL-08 member onto the DEL-06 org before deletion.
await createUser(users.del08Member, { name: "Del Eight Member", app: { role: "Member" } });
await bindUserOrg(users.del06, del06OrgId, credits().orgs[del06OrgId]?.displayName || del06OrgId, "Org admin");
const ownerLoginForInvite = await loginCookies(users.del06, users.del06Password);
const invite = await api("/api/managed/team", ownerLoginForInvite, {
  method: "POST",
  body: JSON.stringify({ email: users.del08Member, name: "Del Eight Member", role: "member", sendEmail: false }),
});
let accept = { status: 0, json: null, text: "no token" };
const acceptUrl = invite.json?.acceptUrl || "";
const tokenMatch = /[?&]token=([^&]+)/.exec(acceptUrl);
if (tokenMatch) {
  const memberLogin = await loginCookies(users.del08Member, PASSWORD);
  accept = await api("/api/managed/team/accept", memberLogin, {
    method: "POST",
    body: JSON.stringify({ token: decodeURIComponent(tokenMatch[1]), inviteId: invite.json?.person?.inviteId }),
  });
}
evid("DEL-08", "invite.json", {
  inviteStatus: invite.status,
  invite: JSON.parse(redact(invite.json ?? invite.text)),
  acceptStatus: accept.status,
  accept: accept.json ?? accept.text,
  member: users.del08Member,
  orgId: del06OrgId,
});
note(`invite ${invite.status} accept ${accept.status}`);

writeFileSync(join(REPORT_DIR, "run-log.json"), JSON.stringify(log, null, 2));
note("setup complete");
