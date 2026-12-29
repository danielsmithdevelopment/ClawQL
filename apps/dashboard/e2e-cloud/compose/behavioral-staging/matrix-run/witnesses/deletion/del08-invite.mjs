#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
import { activateSubscription } from "../../matrix-lib.mjs";
import { createHmac } from "node:crypto";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = "http://localhost:13040";
const CPC = "http://127.0.0.1:18086";
const IDP = "http://127.0.0.1:54321";
const HOME = `${runtimeDir}/clawql-home`;
const PASSWORD = "throwaway-del-invite";
const stamp = Date.now();
const owner = `team08-${stamp}@neworg.example`;
const member = `team08m-${stamp}@neworg.example`;

async function upsert(email, app) {
  const res = await fetch(`${IDP}/auth/v1/admin/users`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, app_metadata: app, user_metadata: { full_name: email.split("@")[0] } }),
  });
  return res.json();
}
async function login(email) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST", headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, next: "/" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return { status: res.status, cookie: cookies.map((c) => c.split(";")[0]).join("; "), json: await res.json() };
}
async function api(path, sess, opts = {}) {
  const headers = { cookie: sess.cookie };
  const method = opts.method || "GET";
  if (method !== "GET") { headers.origin = BASE; headers["content-type"] = "application/json"; }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body });
  return { status: res.status, json: await res.json().catch(() => null) };
}

await upsert(owner, { role: "Org admin" });
const checkout = await fetch(`${CPC}/payments/checkout/session`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ plan: "team", orgName: "Witness Eight Team", ownerEmail: owner, successUrl: `${BASE}/`, cancelUrl: `${BASE}/login` }),
});
const checkoutJson = await checkout.json();
const event = { id: `evt_t08_${stamp}`, object: "event", type: "checkout.session.completed", data: { object: { id: checkoutJson.id, object: "checkout.session", customer: `cus_t08_${stamp}`, customer_email: owner, metadata: { clawql_provision_org: "1", clawql_org_name: "Witness Eight Team", clawql_owner_email: owner, clawql_plan: "team" } } } };
const payload = JSON.stringify(event);
const ts = Math.floor(Date.now() / 1000);
const sig = createHmac("sha256", "whsec_throwaway").update(`${ts}.${payload}`).digest("hex");
const hook = await fetch(`${CPC}/events/inbound/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${sig}` }, body: payload });
const hookJson = await hook.json();
await activateSubscription(`cus_t08_${stamp}`, "team");
const credits = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
const org = credits.orgs[hookJson.provisionedOrgId];
await upsert(owner, { role: "Org admin", org_id: org.orgId, org_name: org.displayName, plan_label: "Team plan" });
await upsert(member, { role: "Member" });
const ownerSess = await login(owner);
const invite = await api("/api/managed/team", ownerSess, {
  method: "POST",
  body: JSON.stringify({ email: member, name: "Team Eight", role: "member", sendEmail: false, acceptCanApprove: true, acceptSecurityKeys: true, acceptAuditRecorded: true }),
});
let accept = { status: 0, json: null };
const token = /[?&]token=([^&]+)/.exec(invite.json?.acceptUrl || "")?.[1];
if (token) {
  const memberSess = await login(member);
  accept = await api("/api/managed/team/accept", memberSess, { method: "POST", body: JSON.stringify({ token: decodeURIComponent(token), inviteId: invite.json?.person?.inviteId }) });
}
const after = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8")).orgs[org.orgId];
const out = {
  checkout: checkout.status,
  hook: hook.status,
  orgId: org.orgId,
  planId: org.planId,
  invite: { status: invite.status, error: invite.json?.error, detail: invite.json?.detail, hasAcceptUrl: Boolean(invite.json?.acceptUrl) },
  accept: { status: accept.status, json: accept.json },
  members: after.members,
  orgAB: { a: Boolean(credits.orgs["org-a"]), b: Boolean(JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8")).orgs["org-b"]) },
};
writeFileSync(`${evidenceDir}/DEL/DEL-08/team-invite.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
