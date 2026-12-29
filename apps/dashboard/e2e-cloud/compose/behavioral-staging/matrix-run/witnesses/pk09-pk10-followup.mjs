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
const setup = JSON.parse(readFileSync(join(PK09, "setup.json"), "utf8"));
const ownerEmail = setup.ownerEmail;
const password = "throwaway-pk09";
const orgId = setup.orgId;

function save(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}

async function loginCookies(email, pwd) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ email, password: pwd, next: "/" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const json = await res.json().catch(() => ({}));
  return { status: res.status, cookie: cookies.map((c) => c.split(";")[0]).join("; "), json };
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
    /* */
  }
  return { status: res.status, json, text: text.slice(0, 800) };
}

function creds(id) {
  const p = join(HOME, "orgs", id, "Dashboard", "webauthn-credentials.json");
  if (!existsSync(p)) return { exists: false, path: p, ids: [] };
  const raw = JSON.parse(readFileSync(p, "utf8"));
  return {
    exists: true,
    path: p,
    ids: (raw.credentials || []).map((c) => ({
      subjectId: c.subjectId,
      credentialId: c.credentialId,
      label: c.label,
      canApprove: c.canApprove,
    })),
  };
}

const owner = await loginCookies(ownerEmail, password);
await api("/api/managed/support/impersonation", owner, {
  method: "POST",
  body: JSON.stringify({ action: "stop" }),
});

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
// The probe before this one enrolled keys for the same owner. Start from none.
writeFileSync(join(HOME, "orgs", orgId, "Dashboard/webauthn-credentials.json"), '{"version":1,"credentials":[]}\n');
const firstAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-testid="profile-add-key"]');

async function b64opts(options, kind) {
  return page.evaluate(
    async ({ options, kind }) => {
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
      if (kind === "get") {
        const cred = await navigator.credentials.get({
          publicKey: {
            ...options,
            challenge: b64(options.challenge),
            allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })),
          },
        });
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
      }
      const cred = await navigator.credentials.create({
        publicKey: {
          ...options,
          challenge: b64(options.challenge),
          user: { ...options.user, id: b64(options.user.id) },
          excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64(c.id) })),
        },
      });
      return {
        id: cred.id,
        rawId: toB64(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: toB64(cred.response.clientDataJSON),
          attestationObject: toB64(cred.response.attestationObject),
        },
        clientExtensionResults: cred.getClientExtensionResults(),
      };
    },
    { options, kind },
  );
}
async function post(body) {
  return page.evaluate(async (body) => {
    const res = await fetch("/api/managed/security-keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }, body);
}

const firstChallenge = await post({ action: "enroll_challenge", label: "recovery-key-1" });
const firstCred = await b64opts(firstChallenge.body.options, "create");
const firstVerify = await post({ action: "enroll_verify", response: firstCred, label: "recovery-key-1" });
const secondAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
await client.send("WebAuthn.setAutomaticPresenceSimulation", {
  authenticatorId: secondAuth.authenticatorId,
  enabled: false,
});
const gate = await post({ action: "enroll_gate_challenge" });
const gateProof = await b64opts(gate.body.options, "get");
await client.send("WebAuthn.setAutomaticPresenceSimulation", {
  authenticatorId: firstAuth.authenticatorId,
  enabled: false,
});
await client.send("WebAuthn.setAutomaticPresenceSimulation", {
  authenticatorId: secondAuth.authenticatorId,
  enabled: true,
});
const secondChallenge = await post({
  action: "enroll_challenge",
  gateResponse: gateProof,
  label: "recovery-key-2",
});
const secondCred = await b64opts(secondChallenge.body.options, "create");
const secondVerify = await post({
  action: "enroll_verify",
  response: secondCred,
  label: "recovery-key-2",
});
const keysBeforeLoss = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
const credsBeforeLoss = creds(orgId);
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-testid="profile-security-keys"]');
await page.screenshot({ path: join(PK09, "profile-enrolled-two-keys.png"), fullPage: true });

// Lost every authenticator: remove CDP keys, keep leftover credential rows.
await client.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: firstAuth.authenticatorId });
await client.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: secondAuth.authenticatorId });
const lostAuth = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
const enrollChallengeWhileRowsRemain = await post({ action: "enroll_challenge", label: "after-loss" });
const enrollGateAfterLoss = await post({ action: "enroll_gate_challenge" });
let lostGateError = null;
try {
  await b64opts(enrollGateAfterLoss.body.options, "get");
} catch (err) {
  lostGateError = String(err.message || err);
}
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
await page.click('[data-testid="profile-add-key"]');
await page.waitForTimeout(2500);
const uiAddAfterLoss = await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "");
await page.screenshot({ path: join(PK09, "profile-lost-all-self-serve-blocked.png"), fullPage: true });
const profileAfterLoss = await page.locator("body").innerText();

const recoveryRequest = await api("/api/managed/passkey-recovery", owner, {
  method: "POST",
  body: JSON.stringify({ action: "request", reason: "lost_all_passkeys", orgId }),
});
const auditAfterRequest = await api("/api/managed/audit?limit=50", owner);
const credsAfterRequest = creds(orgId);

// Team-plan disposable org so a second admin can exist (Pro seat limit was 1).
const stamp = Date.now();
const teamOwner = `pk09-team-owner-${stamp}@neworg.example`;
const teamAdmin = `pk09-team-admin-${stamp}@neworg.example`;
await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: teamOwner,
    password,
    app_metadata: { role: "Org admin" },
    user_metadata: { full_name: "PK Team Owner" },
  }),
});
await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: teamAdmin,
    password,
    app_metadata: { role: "Org admin" },
    user_metadata: { full_name: "PK Team Admin" },
  }),
});
const checkout = await fetch("http://127.0.0.1:18086/payments/checkout/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    plan: "team",
    orgName: "PK Recovery Team Org",
    ownerEmail: teamOwner,
    successUrl: `${BASE}/`,
    cancelUrl: `${BASE}/login`,
  }),
});
const checkoutJson = await checkout.json();
const event = {
  id: `evt_pk09_team_${stamp}`,
  object: "event",
  type: "checkout.session.completed",
  data: {
    object: {
      id: checkoutJson.id,
      object: "checkout.session",
      customer: `cus_pk09_team_${stamp}`,
      customer_email: teamOwner,
      metadata: {
        clawql_provision_org: "1",
        clawql_org_name: "PK Recovery Team Org",
        clawql_owner_email: teamOwner,
        clawql_plan: "team",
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
const hookJson = await hook.json();
await activateSubscription(`cus_pk09_team_${stamp}`, "team");
const credits = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
const teamOrg = Object.values(credits.orgs || {}).find((o) => (o.members || []).some((m) => m.email === teamOwner));
const teamOrgId = teamOrg?.orgId || hookJson.provisionedOrgId;
if (teamOrgId) {
  await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: teamOwner,
      password,
      app_metadata: {
        role: "Org admin",
        org_id: teamOrgId,
        org_name: teamOrg?.displayName || "PK Recovery Team Org",
        plan_label: "Team plan",
      },
    }),
  });
}
const teamOwnerLogin = await loginCookies(teamOwner, password);
const invite = await api("/api/managed/team", teamOwnerLogin, {
  method: "POST",
  body: JSON.stringify({
    action: "invite",
    email: teamAdmin,
    name: "PK Team Admin",
    role: "Org admin",
    acceptCanApprove: true,
    acceptSecurityKeys: true,
    acceptAuditRecorded: true,
    sendEmail: true,
  }),
});
const token = invite.json?.inviteToken || invite.json?.token || invite.json?.person?.inviteToken;
const teamAdminLogin0 = await loginCookies(teamAdmin, password);
let accept = null;
if (token) {
  accept = await api("/api/managed/team/accept", teamAdminLogin0, {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}
if (teamOrgId) {
  await fetch("http://127.0.0.1:54321/auth/v1/admin/users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: teamAdmin,
      password,
      app_metadata: {
        role: "Org admin",
        org_id: teamOrgId,
        org_name: teamOrg?.displayName || "PK Recovery Team Org",
        plan_label: "Team plan",
      },
    }),
  });
}
const teamAdminLogin = await loginCookies(teamAdmin, password);
const teamList = await api("/api/managed/team", teamOwnerLogin);
const teamRecovery = await api("/api/managed/passkey-recovery", teamOwnerLogin, {
  method: "POST",
  body: JSON.stringify({ action: "request", reason: "lost_all_passkeys" }),
});
const teamAudit = await api("/api/managed/audit?limit=50", teamOwnerLogin);
const adminAudit = await api("/api/managed/audit?limit=50", teamAdminLogin);

// PK-10: cancel while no recovery exists; keys on the enrolled org stay put.
const cancelOwner = await api("/api/managed/passkey-recovery", owner, {
  method: "POST",
  body: JSON.stringify({ action: "cancel" }),
});
const cancelAdmin = await api("/api/managed/passkey-recovery", teamAdminLogin, {
  method: "POST",
  body: JSON.stringify({ action: "cancel" }),
});
const credsAfterCancel = creds(orgId);
const keysAfterCancel = await api("/api/managed/security-keys", owner);
const auditAfterCancel = await api("/api/managed/audit?limit=50", owner);
await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
await page.screenshot({ path: join(PK10, "profile-keys-still-present.png"), fullPage: true });
const enrollmentsPath = join(HOME, "orgs", orgId, "Dashboard", "passkey-enrollments.jsonl");
const enrollments = existsSync(enrollmentsPath)
  ? readFileSync(enrollmentsPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];

await browser.close();

save(PK09, "enroll-localhost.json", {
  origin: BASE,
  firstChallenge: { status: firstChallenge.status, firstKey: firstChallenge.body?.firstKey },
  firstVerify,
  gate: { status: gate.status },
  secondChallenge: { status: secondChallenge.status, firstKey: secondChallenge.body?.firstKey },
  secondVerify,
  keysBeforeLoss,
});
save(PK09, "lost-all-self-serve.json", {
  enrollChallengeWhileRowsRemain,
  enrollGateAfterLoss: { status: enrollGateAfterLoss.status, hasOptions: Boolean(enrollGateAfterLoss.body?.options) },
  lostGateError,
  uiAddAfterLoss,
  lostAuthenticatorId: lostAuth?.authenticatorId || null,
});
save(PK09, "profile-after-loss.txt", profileAfterLoss);
save(PK09, "recovery-request.json", {
  recoveryRequest,
  auditAfterRequest: { status: auditAfterRequest.status, entries: auditAfterRequest.json?.entries || [] },
  credsBeforeLoss,
  credsAfterRequest,
  keysUnchanged:
    JSON.stringify((credsBeforeLoss.ids || []).map((c) => c.credentialId).sort()) ===
    JSON.stringify((credsAfterRequest.ids || []).map((c) => c.credentialId).sort()),
});
save(PK09, "second-admin.json", {
  teamOwner,
  teamAdmin,
  teamOrgId,
  checkout: { status: checkout.status, id: checkoutJson.id },
  hook: hookJson,
  invite: { status: invite.status, keys: Object.keys(invite.json || {}), error: invite.json?.error, email: invite.json?.email || invite.json?.delivery },
  accept: accept && { status: accept.status, json: accept.json },
  teamList: { status: teamList.status, people: teamList.json?.people, seats: teamList.json?.seats },
  teamRecovery,
  teamAudit: { status: teamAudit.status, entries: teamAudit.json?.entries || [] },
  adminAudit: { status: adminAudit.status, entries: adminAudit.json?.entries || [] },
});
save(PK09, "enrollments.jsonl.txt", enrollments.map((e) => JSON.stringify({ type: e.type || e.event || e.action, at: e.at || e.ts, firstKey: e.firstKey, label: e.label })));
save(PK10, "cancel-followup.json", {
  cancelOwner,
  cancelAdmin,
  keysAfterCancel: keysAfterCancel.json,
  credsAfterCancel,
  keysMatchBeforeLoss:
    JSON.stringify((credsBeforeLoss.ids || []).map((c) => c.credentialId).sort()) ===
    JSON.stringify((credsAfterCancel.ids || []).map((c) => c.credentialId).sort()),
  auditAfterCancel: { status: auditAfterCancel.status, entries: auditAfterCancel.json?.entries || [] },
});

console.log(
  JSON.stringify(
    {
      firstVerify: firstVerify.status,
      secondVerify: secondVerify.status,
      keys: keysBeforeLoss.keys?.length,
      enrollWhileRowsRemain: enrollChallengeWhileRowsRemain,
      uiAddAfterLoss,
      recoveryRequest: { status: recoveryRequest.status },
      teamOrgId,
      invite: invite.status,
      accept: accept?.status,
      people: (teamList.json?.people || []).map((p) => p.email),
      teamRecovery: teamRecovery.status,
      cancelOwner: cancelOwner.status,
      keysUnchangedAfterCancel:
        JSON.stringify((credsBeforeLoss.ids || []).map((c) => c.credentialId).sort()) ===
        JSON.stringify((credsAfterCancel.ids || []).map((c) => c.credentialId).sort()),
    },
    null,
    2,
  ),
);
