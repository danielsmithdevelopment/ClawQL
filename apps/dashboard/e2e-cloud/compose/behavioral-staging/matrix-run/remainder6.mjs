#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, chromeExecutable } from "./paths.mjs";
import { evid, issuedKeySecret, notChecked, passIf, passIfTools, record, section, staleToken } from "./matrix-lib.mjs";
import { agentSession, holdOutsideWrite, outsideWritesAfter } from "./outside-write.mjs";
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
const CHROME = chromeExecutable();


const browser = await chromium.launch({ headless: true, executablePath: CHROME });
await section(async () => {
const credits = JSON.parse(readFileSync(join(HOME, "Payments/org-credits.json"), "utf8"));
const org = Object.values(credits.orgs || {}).find((o) => o.displayName === "Signup Org Four");
const owner = org.members[0].email;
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
});

await section(async () => {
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
await new Promise((r) => receiver.listen(18187, "127.0.0.1", r));
const secret = `whsec_${randomBytes(32).toString("base64")}`;
const sub = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    name: "stream.changed",
    arguments: { topic: "inbound:github", source: "inbound:github" },
    delivery: { mode: "webhook", url: "http://127.0.0.1:18187/hook", secret },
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

// The inbound call returns only after its deliveries finish retrying, so bring
// the receiver back while the call is still open.
receiver.close();
const whileDown = inboundGithub({ action: "synchronize" });
await new Promise((r) => setTimeout(r, 700));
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
await new Promise((r) => receiver2.listen(18187, "127.0.0.1", r));
const downInbound = await whileDown;
await new Promise((r) => setTimeout(r, 2000));
record("EVT-03", downInbound.status === 202 && deliveries.filter((d) => d.recovered).length === 1, `inbound ${downInbound.status}; deliveries after recovery ${deliveries.filter((d) => d.recovered).length} (exactly one expected). The receiver was down for under a second, not the 5 minutes in the plan.`, [evid("EVT-03", "retry.json", deliveries.filter((d) => d.recovered))]);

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
await new Promise((r) => receiverB.listen(18188, "127.0.0.1", r));
const secretB = `whsec_${randomBytes(32).toString("base64")}`;
const subB = await fetch("http://127.0.0.1:18085/events/subscriptions", {
  method: "POST",
  headers: { "content-type": "application/json", "x-clawql-principal": "org-b-events" },
  body: JSON.stringify({
    name: "stream.changed",
    arguments: { topic: "inbound:slack", source: "inbound:slack" },
    delivery: { mode: "webhook", url: "http://127.0.0.1:18188/hook", secret: secretB },
  }),
});
await inboundGithub({ action: "opened", only: "a" });
await new Promise((r) => setTimeout(r, 1500));
record("EVT-05", subB.status < 300 && bHits.length === 0, `org B subscribe ${subB.status} ${(await subB.text()).slice(0, 80)}; hits ${bHits.length}`, [evid("EVT-05", "isolation.json", { status: subB.status, bHits })]);
receiver2.close();
receiverB.close();
});

await section(async () => {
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
const { authenticatorId } = await client.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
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
// The authenticator holds one key at a time, so another key can never answer a
// ceremony. With several authenticators, one without a match could end it early.
const heldKeys = new Map();
async function hold(name) {
  await client.send("WebAuthn.clearCredentials", { authenticatorId });
  if (name) await client.send("WebAuthn.addCredential", { authenticatorId, credential: heldKeys.get(name) });
}
async function stash(name) {
  const { credentials } = await client.send("WebAuthn.getCredentials", { authenticatorId });
  heldKeys.set(name, credentials[0]);
}
async function createKey(name, options) {
  await hold(null);
  const created = await b64opts(options, "create");
  await stash(name);
  return created;
}
async function proveKey(name, options) {
  await hold(name);
  const proof = await b64opts(options, "get");
  await stash(name);
  return proof;
}
async function post(body) {
  return profile.evaluate(async (body) => {
    const res = await fetch("/api/managed/security-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }, body);
}
const firstChallenge = await post({ action: "enroll_challenge", label: "key-1" });
const firstCred = await createKey("key-1", firstChallenge.body.options);
const listKeys = async () => (await profile.evaluate(async () => (await fetch("/api/managed/security-keys")).json())).keys || [];
const auditEntries = async () => (await profile.evaluate(async () => (await fetch("/api/managed/audit")).json())).entries || [];
const enrollIds = async () => (await auditEntries()).filter((e) => e.action === "passkey.enroll").map((e) => e.id);
const enrollsBefore = await enrollIds();
const firstVerify = await post({ action: "enroll_verify", response: firstCred, label: "key-1" });
const afterFirst = await listKeys();
const enrollAudit = (await enrollIds()).filter((id) => !enrollsBefore.includes(id));
record("PK-01", firstVerify.status === 200 && afterFirst.length === 1 && afterFirst[0].label === "key-1" && enrollAudit.length === 1, `verify ${firstVerify.status}; listed ${JSON.stringify(afterFirst.map((k) => k.label))}; new enroll audit entries ${enrollAudit.length}`, [evid("PK-01", "enroll.json", { firstVerify, afterFirst, enrollAudit })]);
const replayed = await post({ action: "enroll_verify", response: firstCred, label: "replayed" });
const invalid = await post({ action: "enroll_verify", response: { ...firstCred, id: "AAAA", rawId: "AAAA", response: { ...firstCred.response, attestationObject: "AAAA" } }, label: "invalid" });
const afterReplay = await listKeys();
record("PK-03", replayed.status >= 400 && replayed.status < 500 && invalid.status >= 400 && invalid.status < 500 && afterReplay.length === 1, `replayed ${replayed.status}; invalid ${invalid.status}; keys stored ${afterReplay.length}`, [evid("PK-03", "refused.json", { replayed, invalid, afterReplay })]);
const ungated = await post({ action: "enroll_challenge", label: "key-2" });
const gate = await post({ action: "enroll_gate_challenge" });
const gateProof = await proveKey("key-1", gate.body.options);
const secondChallenge = await post({ action: "enroll_challenge", gateResponse: gateProof, label: "key-2" });
const secondCred = await createKey("key-2", secondChallenge.body.options);
const secondVerify = await post({ action: "enroll_verify", response: secondCred, label: "key-2" });
const afterSecond = await listKeys();
record("PK-02", ungated.status === 403 && secondVerify.status === 200 && afterSecond.length === 2, `without the first key ${ungated.status}; with it ${secondVerify.status}; listed ${afterSecond.length}`, [evid("PK-02", "second.json", { ungated, secondVerify, afterSecond })]);
const gate3 = await post({ action: "enroll_gate_challenge" });
const gateProof3 = await proveKey("key-1", gate3.body.options);
const thirdChallenge = await post({ action: "enroll_challenge", gateResponse: gateProof3, label: "key-3" });
const thirdCred = await createKey("key-3", thirdChallenge.body.options);
const thirdVerify = await post({ action: "enroll_verify", response: thirdCred, label: "key-3" });
const keys = await profile.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
evid("PK-04", "enroll.json", { firstVerify, secondVerify, thirdVerify, keys });

const ids = (keys.keys || []).map((k) => k.id);
const target = ids.at(-1);
const revokeChallenge = await post({ action: "revoke_challenge", credentialId: target });
let revoke = { status: 0, body: null };
let reuse = { status: 0, body: null };
if (revokeChallenge.status === 200) {
  const proof = await proveKey("key-2", revokeChallenge.body.options);
  revoke = await post({ action: "revoke_verify", credentialId: target, response: proof });
  reuse = await post({ action: "revoke_verify", credentialId: target, response: proof });
}
const after = await profile.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
record("PK-04", ids.length >= 3 && revoke.status === 200 && !(after.keys || []).some((k) => k.id === target), `keys ${ids.length} revoke ${revoke.status} ${JSON.stringify(revoke.body).slice(0, 120)}`, [evid("PK-04", "revoke.json", { revokeChallenge, revoke, after })]);
const downToOne = await post({ action: "revoke_challenge", credentialId: (after.keys || [])[0]?.id });
record("PK-07", (after.keys || []).length === 2 && downToOne.status === 403 && /add a replacement key first/i.test(JSON.stringify(downToOne.body)) && (await listKeys()).length === 2, `with 2 keys ${downToOne.status} ${JSON.stringify(downToOne.body).slice(0, 160)}`, [evid("PK-07", "two-key-rule.json", downToOne)]);
record("PK-08", reuse.status >= 400, `reuse ${reuse.status} ${JSON.stringify(reuse.body).slice(0, 140)}`, [evid("PK-08", "reuse.json", reuse)]);

const login = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { origin: BASE, "content-type": "application/json" }, body: JSON.stringify({ email: "ana@org-a.example", password: "throwaway-ana" }) });
const cookies = typeof login.headers.getSetCookie === "function" ? login.headers.getSetCookie() : [];
const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
const issued = await fetch(`${BASE}/api/managed/keys`, { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/json" }, body: JSON.stringify({ name: "review6", scope: ["execute", "search"] }) });
const issuedJson = await issued.json();
const KEY = issuedKeySecret("review6", issued.status, issuedJson);
const review = async () => (await profile.evaluate(async () => (await fetch("/api/managed/review")).json())).items || [];
const decide = (body) => profile.evaluate(async (body) => {
  const res = await fetch("/api/managed/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}, body);
const connected = await profile.evaluate(async () => {
  const res = await fetch("/api/managed/connections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "add_account", providerId: "github", secret: "ghp_throwaway_review", handle: "review6" }) });
  return res.status;
});
const callAgent = await agentSession(KEY);

// REV-02 and REV-07: two tabs approve the same outside write at the same time.
const approved = await holdOutsideWrite(callAgent, "approved");
const listedBefore = (await review()).some((item) => item.id === approved.executionId);
const tabs = [];
if (approved.executionId) {
  for (const tab of ["first", "second"]) {
    const challenge = await decide({ action: "approve_challenge", id: approved.executionId, kind: "change", decision: "approve" });
    tabs.push({ tab, challenge: challenge.status, proof: challenge.status === 200 ? await proveKey("key-2", challenge.body.options) : null });
  }
}
const answers = await Promise.all(tabs.map(({ proof }) => decide({ id: approved.executionId, kind: "change", decision: "approve", approvalProof: { method: "webauthn", response: proof } })));
const approvals = answers.filter((a) => a.status === 200).length;
const approvedWrites = await outsideWritesAfter(approved.title, approvals > 0 ? 90_000 : 0);
const listedAfter = (await review()).some((item) => item.id === approved.executionId);
const linked = approved.executionId ? (await auditEntries()).filter((e) => JSON.stringify(e).includes(approved.executionId)) : [];
const approvalLogged = linked.some((e) => e.action.startsWith("review."));
const actionLogged = linked.some((e) => !e.action.startsWith("review.") && JSON.stringify(e).includes("done"));
const approvedEvidence = { connected, approved, tabs: tabs.map(({ tab, challenge }) => ({ tab, challenge })), answers, approvedWrites, linked };
record("REV-02", listedBefore && approvals === 1 && approvedWrites.length === 1 && !listedAfter && approvalLogged && actionLogged, `held: ${approved.status}; in Review ${listedBefore}; approvals ${approvals}; outside calls ${approvedWrites.length} (one expected); still in Review ${listedAfter}; audit has the approval ${approvalLogged}, the action ${actionLogged}`, [evid("REV-02", "approve.json", approvedEvidence)]);
record("REV-07", tabs.length === 2 && approvals === 1 && approvedWrites.length === 1, `held: ${approved.status}; two approvals answered ${answers.map((a) => a.status).join(", ") || "nothing"}; outside calls ${approvedWrites.length} (one expected)`, [evid("REV-07", "two-tabs.json", approvedEvidence)]);

// REV-03: the action never runs, and the agent is told that it was declined.
const refused = await holdOutsideWrite(callAgent, "declined");
const declined = refused.executionId ? await decide({ id: refused.executionId, kind: "change", decision: "decline" }) : { status: 0, body: null };
const repeated = await holdOutsideWrite(callAgent, "declined", refused.title);
const refusedWrites = await outsideWritesAfter(refused.title, 0, 30_000);
const heldAgain = repeated.executionId !== null && repeated.executionId !== refused.executionId;
record("REV-03", refused.executionId !== null && declined.status === 200 && refusedWrites.length === 0 && repeated.status === "declined" && !heldAgain, `held: ${refused.status}; decline ${declined.status}; outside calls ${refusedWrites.length} (none expected); the same call again: ${repeated.status}, new hold ${heldAgain}`, [evid("REV-03", "decline.json", { refused, declined, repeated, refusedWrites })]);

// PK-05: with a third key in place, a fresh sign-in alone may revoke it and a
// sign-in older than five minutes may not.
const gate4 = await post({ action: "enroll_gate_challenge" });
const gateProof4 = await proveKey("key-2", gate4.body.options);
const fourthChallenge = await post({ action: "enroll_challenge", gateResponse: gateProof4, label: "key-4" });
const fourthVerify = await post({ action: "enroll_verify", response: await createKey("key-4", fourthChallenge.body.options), label: "key-4" });
const extra = (await listKeys()).find((k) => k.label === "key-4")?.id;
const revokeAs = async (token) => {
  const res = await fetch(`${BASE}/api/managed/security-keys`, { method: "POST", headers: { origin: BASE, "content-type": "application/json", cookie: cookie.replace(/(clawql-supabase-access-token=)[^;]+/, `$1${token}`) }, body: JSON.stringify({ action: "revoke_verify", credentialId: extra }) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const freshToken = /clawql-supabase-access-token=([^;]+)/.exec(cookie)?.[1] || "";
const staleRevoke = await revokeAs(staleToken(decodeURIComponent(freshToken)));
const keptAfterStale = (await listKeys()).some((k) => k.id === extra);
const freshRevoke = await revokeAs(freshToken);
const goneAfterFresh = !(await listKeys()).some((k) => k.id === extra);
record("PK-05", fourthVerify.status === 200 && staleRevoke.status === 403 && keptAfterStale && freshRevoke.status === 200 && freshRevoke.body.gate === "fresh_sign_in" && goneAfterFresh, `old sign-in ${staleRevoke.status} ${JSON.stringify(staleRevoke.body).slice(0, 140)} kept=${keptAfterStale}; fresh ${freshRevoke.status} gate=${freshRevoke.body.gate} gone=${goneAfterFresh}`, [evid("PK-05", "fresh-sign-in.json", { staleRevoke, freshRevoke })]);

await ctx.close();
});
await browser.close();
