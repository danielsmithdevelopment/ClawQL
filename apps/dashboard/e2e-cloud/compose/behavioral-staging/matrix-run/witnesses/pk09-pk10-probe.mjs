import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../paths.mjs";
import { activateSubscription } from "../matrix-lib.mjs";
import { createRequire } from "node:module";
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");

const BASE = "http://localhost:13040";
const HOME = `${runtimeDir}/clawql-home`;
const PK09 = `${evidenceDir}/PK/PK-09`;
const PK10 = `${evidenceDir}/PK/PK-10`;
const CHROME = chromeExecutable();
const stamp = Date.now();

mkdirSync(PK09, { recursive: true });
mkdirSync(PK10, { recursive: true });
mkdirSync(`${evidenceDir + '/witness-reports'}/recovery`, { recursive: true });

function save(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}

async function loginCookies(email, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ email, password, next: "/" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const json = await res.json().catch(() => ({}));
  return {
    status: res.status,
    cookie: cookies.map((c) => c.split(";")[0]).join("; "),
    json: { ok: json.ok, userId: json.userId, email: json.email, error: json.error },
  };
}

async function api(path, login, opts = {}) {
  const headers = { cookie: login?.cookie || "", ...(opts.headers || {}) };
  const method = opts.method || "GET";
  if (method !== "GET") {
    headers.origin = BASE;
    if (!headers["content-type"] && typeof opts.body === "string") headers["content-type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* html */
  }
  return { status: res.status, location: res.headers.get("location"), json, text: text.slice(0, 1500) };
}

function credIds(orgId) {
  const p = join(HOME, "orgs", orgId, "Dashboard", "webauthn-credentials.json");
  if (!existsSync(p)) return { path: p, exists: false, ids: [], count: 0 };
  const raw = JSON.parse(readFileSync(p, "utf8"));
  const creds = raw.credentials || [];
  return {
    path: p,
    exists: true,
    count: creds.length,
    ids: creds.map((c) => ({
      subjectId: c.subjectId,
      credentialId: c.credentialId,
      label: c.label,
      canApprove: c.canApprove,
    })),
  };
}

function auditTail(orgId, n = 40) {
  const p = join(HOME, "orgs", orgId, "Dashboard", "audit-chain.jsonl");
  if (!existsSync(p)) return { path: p, exists: false, lines: [] };
  const lines = readFileSync(p, "utf8").trim().split("\n").filter(Boolean);
  return {
    path: p,
    exists: true,
    total: lines.length,
    lines: lines.slice(-n).map((l) => {
      try {
        const j = JSON.parse(l);
        return { action: j.action, summary: j.summary, category: j.category, at: j.ts || j.at };
      } catch {
        return { raw: l.slice(0, 200) };
      }
    }),
  };
}

function recoveryMentions(lines) {
  const blob = JSON.stringify(lines).toLowerCase();
  return {
    lost_all_passkeys: blob.includes("lost_all_passkeys"),
    recovery: blob.includes("recover"),
    cancel: blob.includes("cancel"),
    passkey_recovery: blob.includes("passkey recovery") || blob.includes("passkey-recovery"),
  };
}

const ownerEmail = `pk09-owner-${stamp}@neworg.example`;
const adminEmail = `pk09-admin-${stamp}@neworg.example`;
const password = "throwaway-pk09";

const createdOwner = await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: ownerEmail,
    password,
    app_metadata: { role: "Org admin", org_name: "PK Recovery Org" },
    user_metadata: { full_name: "PK Recovery Owner" },
  }),
});
const createdAdmin = await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: adminEmail,
    password,
    app_metadata: { role: "Org admin" },
    user_metadata: { full_name: "PK Recovery Admin" },
  }),
});
const createdOwnerJson = await createdOwner.json().catch(() => ({}));
const createdAdminJson = await createdAdmin.json().catch(() => ({}));

const checkout = await fetch("http://127.0.0.1:18086/payments/checkout/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    plan: "pro",
    orgName: "PK Recovery Org",
    ownerEmail,
    successUrl: `${BASE}/`,
    cancelUrl: `${BASE}/login`,
  }),
});
const checkoutJson = await checkout.json();
const event = {
  id: `evt_pk09_${stamp}`,
  object: "event",
  type: "checkout.session.completed",
  data: {
    object: {
      id: checkoutJson.id,
      object: "checkout.session",
      customer: `cus_pk09_${stamp}`,
      customer_email: ownerEmail,
      metadata: {
        clawql_provision_org: "1",
        clawql_org_name: "PK Recovery Org",
        clawql_owner_email: ownerEmail,
        clawql_plan: "pro",
      },
    },
  },
};
const payload = JSON.stringify(event);
const ts = Math.floor(Date.now() / 1000);
const sig = createHmac("sha256", "whsec_throwaway").update(`${ts}.${payload}`).digest("hex");
const hook = await fetch("http://127.0.0.1:18086/events/inbound/stripe", {
  method: "POST",
  headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${sig}` },
  body: payload,
});
const hookJson = await hook.json().catch(() => ({}));
await activateSubscription(`cus_pk09_${stamp}`, "pro");
const credits = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
const provisioned = Object.values(credits.orgs || {}).find((o) =>
  (o.members || []).some((m) => m.email === ownerEmail),
);
const orgId = provisioned?.orgId || hookJson.provisionedOrgId || null;

if (orgId) {
  await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: ownerEmail,
      password,
      app_metadata: {
        role: "Org admin",
        org_id: orgId,
        org_name: provisioned?.displayName || "PK Recovery Org",
        plan_label: "Pro plan",
      },
      user_metadata: { full_name: "PK Recovery Owner" },
    }),
  });
}

const ownerLogin = await loginCookies(ownerEmail, password);
let invite = null;
let accept = null;
let adminLogin = null;
if (ownerLogin.status === 200 && orgId) {
  invite = await api("/api/managed/team", ownerLogin, {
    method: "POST",
    body: JSON.stringify({
      action: "invite",
      email: adminEmail,
      name: "PK Recovery Admin",
      role: "Org admin",
      sendEmail: false,
    }),
  });
  adminLogin = await loginCookies(adminEmail, password);
  const token = invite.json?.token || invite.json?.invite?.token || invite.json?.acceptToken;
  if (token && adminLogin.status === 200) {
    accept = await api("/api/managed/team/accept", adminLogin, {
      method: "POST",
      body: JSON.stringify({ token }),
    });
    if (orgId) {
      await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: adminEmail,
          password,
          app_metadata: {
            role: "Org admin",
            org_id: orgId,
            org_name: provisioned?.displayName || "PK Recovery Org",
            plan_label: "Pro plan",
          },
          user_metadata: { full_name: "PK Recovery Admin" },
        }),
      });
      adminLogin = await loginCookies(adminEmail, password);
    }
  }
}

const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
await page.fill('[data-testid="login-email"]', ownerEmail);
await page.fill('[data-testid="login-password"]', password);
await page.click('[data-testid="login-submit"]');
await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
const client = await context.newCDPSession(page);
await client.send("WebAuthn.enable");
const authOpts = {
  protocol: "ctap2",
  transport: "usb",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
};
const auth1 = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-testid="profile-add-key"]', { timeout: 15000 });
const beforeEnrollText = await page.locator("body").innerText();
await page.screenshot({ path: join(PK09, "profile-before-enroll.png"), fullPage: true });
await page.click('[data-testid="profile-add-key"]');
await page.waitForTimeout(3000);
const err1 = await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "");
const auth2 = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
await page.click('[data-testid="profile-add-key"]');
await page.waitForTimeout(3500);
const err2 = await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "");
const keysAfterEnroll = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
await page.screenshot({ path: join(PK09, "profile-two-keys.png"), fullPage: true });
const profileText = await page.locator("body").innerText();

// Lost-all: drop authenticators; self-serve add-another should require proving an existing key.
await client.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: auth1.authenticatorId });
await client.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: auth2.authenticatorId });
await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
await page.click('[data-testid="profile-add-key"]');
await page.waitForTimeout(3000);
const lostAddError = await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "");
await page.screenshot({ path: join(PK09, "profile-lost-keys-blocked.png"), fullPage: true });

const recoveryPaths = [
  ["GET", "/api/managed/passkey-recovery"],
  ["POST", "/api/managed/passkey-recovery", { action: "request", reason: "lost_all_passkeys" }],
  ["GET", "/api/managed/security-keys/recovery"],
  ["POST", "/api/managed/security-keys", { action: "recovery_request", reason: "lost_all_passkeys" }],
  ["POST", "/api/managed/security-keys", { action: "lost_all_passkeys" }],
  ["POST", "/api/managed/security-keys", { action: "reset" }],
  ["GET", "/api/managed/support/passkey-recovery"],
  ["POST", "/api/managed/support/passkey-recovery", { action: "request" }],
  ["POST", "/api/managed/support/passkey-recovery", { action: "cancel" }],
  ["GET", "/support/passkey-recovery"],
  ["GET", "/api/managed/support/impersonation"],
  ["POST", "/api/managed/support/impersonation", { action: "start", targetEmail: ownerEmail, reason: "lost_all_passkeys" }],
];

const probes = [];
for (const [method, path, body] of recoveryPaths) {
  const unauth = await api(path, null, {
    method,
    body: body ? JSON.stringify(body) : undefined,
  });
  const auth = await api(path, ownerLogin, {
    method,
    body: body ? JSON.stringify(body) : undefined,
  });
  probes.push({
    method,
    path,
    body: body || null,
    unauth: { status: unauth.status, location: unauth.location, json: unauth.json, text: unauth.json ? undefined : unauth.text.slice(0, 240) },
    owner: { status: auth.status, location: auth.location, json: auth.json, text: auth.json ? undefined : auth.text.slice(0, 240) },
  });
}

const enrollGate = await api("/api/managed/security-keys", ownerLogin, {
  method: "POST",
  body: JSON.stringify({ action: "enroll_gate_challenge" }),
});
const enrollWithoutGate = await api("/api/managed/security-keys", ownerLogin, {
  method: "POST",
  body: JSON.stringify({ action: "enroll_challenge", label: "recovery-without-gate" }),
});

const auditApi = await api("/api/managed/audit?limit=50", ownerLogin);
const team = await api("/api/managed/team", ownerLogin);
const keysNow = await api("/api/managed/security-keys", ownerLogin);
const creds = credIds(orgId);
const audit = auditTail(orgId);

const mailboxPorts = [1025, 1080, 8025, 54324, 54325];
const mailbox = [];
for (const port of mailboxPorts) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" });
    mailbox.push({ port, status: res.status });
  } catch (err) {
    mailbox.push({ port, error: String(err.cause?.code || err.message) });
  }
}
const supabaseMail = await fetch("http://127.0.0.1:54321/mail").then(async (r) => ({
  status: r.status,
  text: (await r.text()).slice(0, 200),
})).catch((e) => ({ error: String(e) }));

const e2e = await api("/api/e2e/keys", ownerLogin);
const profileRecoveryCopy = {
  hasLostAllRecoveryCta: /lost all|recover passkey|passkey recovery|request reset/i.test(profileText),
  recoveryCodesDisabled: /Recovery codes/i.test(profileText),
  addKeyPresent: /Add a key/i.test(profileText),
};

// PK-10: after failed request, cancel probes and confirm keys unchanged.
const credsBeforeCancel = credIds(orgId);
const cancelProbes = [];
for (const [method, path, body] of [
  ["POST", "/api/managed/passkey-recovery", { action: "cancel" }],
  ["POST", "/api/managed/support/passkey-recovery", { action: "cancel" }],
  ["POST", "/api/managed/security-keys", { action: "recovery_cancel" }],
]) {
  cancelProbes.push({
    method,
    path,
    owner: await api(path, ownerLogin, { method, body: JSON.stringify(body) }).then((r) => ({
      status: r.status,
      json: r.json,
      text: r.json ? undefined : r.text.slice(0, 240),
    })),
    admin: adminLogin
      ? await api(path, adminLogin, { method, body: JSON.stringify(body) }).then((r) => ({
          status: r.status,
          json: r.json,
          text: r.json ? undefined : r.text.slice(0, 240),
        }))
      : null,
  });
}
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
await page.screenshot({ path: join(PK10, "profile-after-cancel-probes.png"), fullPage: true });
const credsAfterCancel = credIds(orgId);
const keysAfterCancel = await api("/api/managed/security-keys", ownerLogin);
const auditAfter = auditTail(orgId);
const auditCancelApi = await api("/api/managed/audit?limit=50", ownerLogin);

await browser.close();

const setup = {
  at: new Date().toISOString(),
  ownerEmail,
  adminEmail,
  createdOwner: { status: createdOwner.status, id: createdOwnerJson.id || createdOwnerJson.user?.id || null },
  createdAdmin: { status: createdAdmin.status, id: createdAdminJson.id || createdAdminJson.user?.id || null },
  checkout: { status: checkout.status, id: checkoutJson.id || null },
  hook: { status: hook.status, body: hookJson },
  orgId,
  ownerLogin: ownerLogin.json,
  ownerLoginStatus: ownerLogin.status,
  invite: invite && { status: invite.status, jsonKeys: invite.json ? Object.keys(invite.json) : [], json: invite.json },
  accept: accept && { status: accept.status, json: accept.json },
  adminLogin: adminLogin?.json || null,
  team: { status: team.status, json: team.json },
};

save(PK09, "setup.json", setup);
save(PK09, "enroll.json", {
  err1,
  err2,
  keysAfterEnroll,
  lostAddError,
  enrollGate: { status: enrollGate.status, json: enrollGate.json },
  enrollWithoutGate: { status: enrollWithoutGate.status, json: enrollWithoutGate.json },
});
save(PK09, "probes.json", probes);
save(PK09, "profile-text.txt", profileText);
save(PK09, "audit.json", { auditApi: { status: auditApi.status, json: auditApi.json }, chain: audit, mentions: recoveryMentions(audit.lines) });
save(PK09, "mailbox.json", { mailbox, supabaseMail, note: "No local SMTP/inbucket/mailpit listener; emails were not invented." });
save(PK09, "credentials.json", creds);
save(PK09, "e2e-harness.json", { status: e2e.status, json: e2e.json, text: e2e.json ? undefined : e2e.text.slice(0, 200) });
save(PK09, "profile-recovery-copy.json", profileRecoveryCopy);

save(PK10, "cancel-probes.json", cancelProbes);
save(PK10, "credentials-before.json", credsBeforeCancel);
save(PK10, "credentials-after.json", credsAfterCancel);
save(PK10, "keys-after.json", { status: keysAfterCancel.status, json: keysAfterCancel.json });
save(PK10, "audit.json", {
  auditApi: { status: auditCancelApi.status, json: auditCancelApi.json },
  chain: auditAfter,
  mentions: recoveryMentions(auditAfter.lines),
});

const idsBefore = (credsBeforeCancel.ids || []).map((c) => c.credentialId).sort();
const idsAfter = (credsAfterCancel.ids || []).map((c) => c.credentialId).sort();
console.log(
  JSON.stringify(
    {
      orgId,
      ownerLoginStatus: ownerLogin.status,
      keys: keysNow.json?.keys?.length,
      lostAddError,
      enrollWithoutGate: enrollWithoutGate.json,
      probeStatuses: probes.map((p) => `${p.method} ${p.path} unauth=${p.unauth.status} owner=${p.owner.status}`),
      keysUnchanged: JSON.stringify(idsBefore) === JSON.stringify(idsAfter),
      mailbox,
      inviteStatus: invite?.status,
      acceptStatus: accept?.status,
      teamMembers: (team.json?.people || team.json?.members || []).length,
    },
    null,
    2,
  ),
);
