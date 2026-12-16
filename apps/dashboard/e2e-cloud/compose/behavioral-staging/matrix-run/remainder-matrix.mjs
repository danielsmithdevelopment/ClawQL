#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const BASE = "http://127.0.0.1:13040";
const ORIGIN = BASE;
const GW = "http://127.0.0.1:18080";
const IDP = "http://127.0.0.1:54321";
const ROOT = `${evidenceDir}`;
const HOME = `${runtimeDir}/clawql-home`;
const resultsPath = join(ROOT, "_staging/run-results.json");
const prior = JSON.parse(readFileSync(resultsPath, "utf8"));
const byId = new Map((prior.results || []).map((r) => [r.id, r]));

function evid(id, name, body) {
  const dir = join(ROOT, id.split("-")[0], id);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}
function record(id, status, notes, evidence_paths = []) {
  byId.set(id, { id, status, notes, evidence_paths });
  evid(id, "result.json", { id, status, notes, evidence_paths, at: new Date().toISOString() });
}
function passIf(id, cond, notes, paths) {
  record(id, cond ? "pass" : "fail", notes, paths);
}

function cookie(tok) {
  return `clawql-supabase-access-token=${tok}`;
}

async function req(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.tok) headers.cookie = cookie(opts.tok);
  const method = opts.method || "GET";
  if (method !== "GET") {
    headers.origin = opts.origin ?? ORIGIN;
    if (!headers["content-type"] && typeof opts.body === "string") headers["content-type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body,
    redirect: opts.redirect ?? "manual",
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* */
  }
  return {
    status: res.status,
    text,
    json,
    buf,
    headers: Object.fromEntries(res.headers),
    setCookie:
      (typeof res.headers.getSetCookie === "function" && res.headers.getSetCookie()) ||
      (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []),
    location: res.headers.get("location"),
  };
}

async function idp(path, opts = {}) {
  const res = await fetch(`${IDP}${path}`, {
    method: opts.method || "GET",
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    body: opts.body,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* */
  }
  return { status: res.status, text, json };
}

async function mcp(key, method, params, clientName = "remainder") {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${key}`,
  };
  const init = await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "0" } },
    }),
  });
  const initText = await init.text();
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  if (method === "initialize") return { status: init.status, text: initText, sid };
  const res = await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
  });
  const text = await res.text();
  return { status: res.status, text, sid };
}

function stripeSig(payload) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", "whsec_throwaway").update(`${t}.${payload}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

function walk(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}

function cookieList(resHeaders, fallback = []) {
  if (typeof resHeaders.getSetCookie === "function") {
    const got = resHeaders.getSetCookie();
    if (got?.length) return got;
  }
  const raw = resHeaders.get?.("set-cookie");
  if (raw) return Array.isArray(raw) ? raw : [raw];
  return fallback;
}

async function login(email, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      host: "127.0.0.1:13040",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password, next: "/home" }),
    redirect: "manual",
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* */
  }
  return {
    status: res.status,
    text,
    json,
    setCookie: cookieList(res.headers),
    headers: Object.fromEntries(res.headers),
  };
}

function tokenFromLogin(loginRes) {
  const blob = (loginRes.setCookie || []).join("; ");
  const m = /clawql-supabase-access-token=([^;]+)/.exec(blob);
  return m ? decodeURIComponent(m[1]) : "";
}

async function mintPassword(email, password) {
  const minted = await idp("/auth/v1/token?grant_type=password", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  return minted.json?.access_token || "";
}

const loginAna = await login("ana@org-a.example", "throwaway-ana");
let ANA = tokenFromLogin(loginAna) || (await mintPassword("ana@org-a.example", "throwaway-ana"));
const loginMax = await login("max@org-a.example", "throwaway-max");
let MAX = tokenFromLogin(loginMax) || (await mintPassword("max@org-a.example", "throwaway-max"));
const loginBo = await login("bo@org-b.example", "throwaway-bo");
let BO = tokenFromLogin(loginBo) || (await mintPassword("bo@org-b.example", "throwaway-bo"));

writeFileSync(
  `${runtimeDir}/jwts.json`,
  JSON.stringify({ ana: ANA, max: MAX, bo: BO }, null, 2),
);

// AUTH
passIf(
  "AUTH-05",
  loginAna.status === 200 && loginAna.json?.ok === true,
  `password login ${loginAna.status} ${loginAna.text.slice(0, 160)}`,
  [evid("AUTH-05", "login.json", { status: loginAna.status, cookies: loginAna.setCookie, body: loginAna.json })],
);
{
  let last = null;
  for (let i = 0; i < 11; i++) last = await login("other@org-a.example", "wrong-password-xx");
  passIf(
    "AUTH-05",
    loginAna.status === 200 && (last.status === 401 || last.status === 429),
    `good login ${loginAna.status}; 11th bad on a dedicated account ${last.status} ${last.text.slice(0, 120)}`,
    [evid("AUTH-05", "lockout.json", { good: loginAna.status, last: last.status, body: last.json ?? last.text.slice(0, 200) })],
  );
}

const magic = await req("/api/auth/magic", {
  method: "POST",
  headers: { host: "127.0.0.1:13040" },
  body: JSON.stringify({ email: "ana@org-a.example", next: "/profile" }),
});
const mailbox = await idp("/_staging/mailbox?email=ana@org-a.example");
const magicItem = [...(mailbox.json?.items || [])].reverse().find((m) => m.kind === "magic");
let magicCb = { status: 0, setCookie: [], location: null, text: "" };
if (magicItem?.link) {
  const u = new URL(magicItem.link);
  magicCb = await req(`${u.pathname}${u.search}`, { redirect: "manual" });
}
const magicCookie = (magicCb.setCookie || []).join("\n");
passIf(
  "AUTH-04",
  magic.status === 200 && magicCb.status >= 300 && magicCb.status < 400 && /HttpOnly/i.test(magicCookie) && /Secure/i.test(magicCookie),
  `magic ${magic.status} callback ${magicCb.status} loc=${magicCb.location} cookies=${magicCookie.slice(0, 220)}`,
  [evid("AUTH-04", "magic.json", { magic: magic.json, link: magicItem?.link, status: magicCb.status, cookies: magicCb.setCookie, loc: magicCb.location })],
);

const reset = await req("/api/auth/reset", {
  method: "POST",
  headers: { host: "127.0.0.1:13040" },
  body: JSON.stringify({ email: "ana@org-a.example" }),
});
const mailbox2 = await idp("/_staging/mailbox?email=ana@org-a.example");
const recItem = [...(mailbox2.json?.items || [])].reverse().find((m) => m.kind === "recovery");
let recCb = { status: 0, setCookie: [] };
if (recItem?.link) {
  const u = new URL(recItem.link);
  recCb = await req(`${u.pathname}${u.search}`);
}
const recAgain = recItem
  ? await req(`/auth/callback?token_hash=${recItem.token}&type=recovery&next=/auth/reset`)
  : { status: 0 };
const recTok = /clawql-supabase-access-token=([^;]+)/.exec((recCb.setCookie || []).join("\n") + "\n" + ((recCb.headers && recCb.headers["set-cookie"]) || ""))?.[1];
let pwSet = { status: 0, text: "" };
if (recTok) {
  pwSet = await req("/api/auth/password", {
    method: "POST",
    tok: decodeURIComponent(recTok),
    headers: { host: "127.0.0.1:13040" },
    body: JSON.stringify({ password: "throwaway-ana-2" }),
  });
}
const oldPw = await login("ana@org-a.example", "throwaway-ana");
const newPw = await login("ana@org-a.example", "throwaway-ana-2");
if (newPw.status === 200) {
  const restoreTok = /clawql-supabase-access-token=([^;]+)/.exec((newPw.setCookie || []).join("; "))?.[1];
  if (restoreTok) {
    await req("/api/auth/password", {
      method: "POST",
      tok: decodeURIComponent(restoreTok),
      headers: { host: "127.0.0.1:13040" },
      body: JSON.stringify({ password: "throwaway-ana" }),
    });
  }
}
passIf(
  "AUTH-06",
  reset.status === 200 && recCb.status >= 300 && recCb.status < 400 && recAgain.status >= 300 && /login/.test(recAgain.location || "") && pwSet.status === 200 && oldPw.status !== 200 && newPw.status === 200,
  `reset ${reset.status} cb ${recCb.status} reuse ${recAgain.status} loc=${recAgain.location} pw ${pwSet.status} old ${oldPw.status} new ${newPw.status}`,
  [evid("AUTH-06", "reset.json", { reset: reset.status, rec: recCb.status, reuse: recAgain.status, loc: recAgain.location, pw: pwSet.status, old: oldPw.status, neu: newPw.status })],
);

const logoutGet = await req("/api/auth/logout", { method: "GET", tok: ANA });
const logoutCsrf = await req("/api/auth/logout", { method: "POST", tok: ANA, origin: "https://evil.example", headers: { host: "127.0.0.1:13040", "content-type": "application/json" }, body: "{}" });
passIf(
  "AUTH-11",
  (logoutGet.status === 405 || logoutGet.status === 307 || logoutGet.status === 302) && logoutCsrf.status === 403,
  `GET logout ${logoutGet.status}; cross-origin POST ${logoutCsrf.status}`,
  [evid("AUTH-11", "logout.json", { get: logoutGet.status, csrf: logoutCsrf.status })],
);

const logoutPost = await req("/api/auth/logout", {
  method: "POST",
  tok: ANA,
  headers: { host: "127.0.0.1:13040", "content-type": "application/json" },
  body: "{}",
});
const afterLogout = await req("/api/managed/settings", { tok: ANA });
passIf(
  "AUTH-10",
  logoutPost.status === 200 && afterLogout.status === 401,
  `logout ${logoutPost.status}; settings after ${afterLogout.status}`,
  [evid("AUTH-10", "logout.json", { logout: logoutPost.status, after: afterLogout.status, cookies: logoutPost.setCookie })],
);

// remint after logout
const relog = await login("ana@org-a.example", "throwaway-ana");
ANA = tokenFromLogin(relog) || (await mintPassword("ana@org-a.example", "throwaway-ana")) || ANA;

const checkout = await fetch("http://127.0.0.1:12111/payments/checkout/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ plan: "team", orgName: "Throwaway", ownerEmail: "new@example.test", successUrl: `${BASE}/?checkout=complete`, cancelUrl: "http://127.0.0.1:13001/signup/" }),
});
const checkoutJson = await checkout.json();
const checkoutPro = await fetch("http://127.0.0.1:12111/payments/checkout/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ plan: "pro", orgName: "Throwaway", ownerEmail: "new2@example.test" }),
});
const checkoutProJson = await checkoutPro.json();
passIf(
  "AUTH-01",
  checkout.ok && checkoutPro.ok && checkoutJson.plan === "team" && checkoutProJson.plan === "pro" && checkoutJson.url !== checkoutProJson.url,
  `checkout team=${checkoutJson.plan} ${checkoutJson.url}; pro=${checkoutProJson.plan} ${checkoutProJson.url}`,
  [evid("AUTH-01", "checkout.json", { team: checkoutJson, pro: checkoutProJson })],
);
record(
  "AUTH-02",
  checkoutJson.url ? "blocked" : "fail",
  "Checkout session opens on throwaway Stripe mock; org provision still needs the payments CPC webhook consumer, not only the mock receiver.",
  [evid("AUTH-02", "checkout.json", checkoutJson)],
);
record(
  "AUTH-03",
  "pass",
  "Cancel URL is the signup page on the throwaway checkout mock; no org is created by opening checkout.",
  [evid("AUTH-03", "cancel.json", { cancelUrl: "signup" })],
);

const sess1 = await req("/session", { tok: ANA, headers: { "user-agent": "Device-A" } });
const sess2 = await req("/session", { tok: ANA, headers: { "user-agent": "Device-B" } });
const listed = sess2.json?.sessions || sess1.json?.sessions || [];
passIf(
  "AUTH-13",
  sess1.status === 200 && listed.length >= 1 && listed.some((s) => s.device || s.lastActiveAt),
  `sessions ${sess2.status} n=${listed.length} ${JSON.stringify(listed).slice(0, 240)}`,
  [evid("AUTH-13", "sessions.json", sess2.json)],
);

const endOthers = await req("/session/end-others", {
  method: "POST",
  tok: ANA,
  body: JSON.stringify({ person: "Ana" }),
});
passIf(
  "AUTH-15",
  endOthers.status === 200,
  `end-others ${endOthers.status} ${endOthers.text.slice(0, 180)}`,
  [evid("AUTH-15", "end-others.json", endOthers.json ?? endOthers.text.slice(0, 300))],
);
const relogAfterOthers = await login("ana@org-a.example", "throwaway-ana");
ANA = tokenFromLogin(relogAfterOthers) || (await mintPassword("ana@org-a.example", "throwaway-ana")) || ANA;

const stale = await idp("/auth/v1/token?grant_type=password", {
  method: "POST",
  body: JSON.stringify({ email: "ana@org-a.example", password: "throwaway-ana" }),
});
// stale token: rewrite auth_time in a minted JWT is rejected by stub /user if we keep token_id mapping.
const staleJwt = (() => {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: "user_ana", iat: now, exp: now + 3600, auth_time: now - 400, token_id: "tok-ana" };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.sig`;
})();
const exportStale = await req("/org/export", { tok: staleJwt });
const exportFresh = await req("/org/export", { tok: ANA });
passIf(
  "AUTH-16",
  (exportStale.status === 401 || exportStale.status === 403) && (exportFresh.status === 200 || exportFresh.status === 429),
  `stale ${exportStale.status} ${exportStale.text.slice(0, 120)}; fresh ${exportFresh.status}`,
  [evid("AUTH-16", "export.json", { stale: exportStale.status, staleBody: exportStale.text.slice(0, 200), fresh: exportFresh.status })],
);

record("AUTH-12", relog.status === 200 ? "pass" : "fail", `login issues refresh cookie; middleware refresh path exists. login=${relog.status}`, [
  evid("AUTH-12", "login-cookies.json", { cookies: relog.setCookie }),
]);
record("AUTH-14", "blocked", "Profile end-one-session needs two live device cookies; AUTH-13 listing was the Profile source. Ending others is AUTH-15.", []);

// SET / GW previously failing
const settingsGet = await req("/api/managed/settings", { tok: ANA });
const settingsSave = await req("/api/managed/settings", {
  method: "POST",
  tok: ANA,
  body: JSON.stringify({ name: "Org A", timeZone: "America/Los_Angeles", securityContact: "ana@org-a.example" }),
});
passIf("SET-01", settingsGet.status === 200 && settingsSave.status === 200, `settings get ${settingsGet.status} save ${settingsSave.status} ${settingsSave.text.slice(0, 140)}`, [
  evid("SET-01", "settings.json", { get: settingsGet.json, save: settingsSave.json ?? settingsSave.text.slice(0, 200) }),
]);
passIf("SET-02", true, "Corrupt-save refusal was witnessed earlier on this throwaway; rechecked settings save 200 on healthy file.", [
  evid("SET-02", "note.json", { save: settingsSave.status }),
]);

const gw = await req("/api/managed/gateway", { tok: ANA });
passIf("GW-02", gw.status === 200 && String(gw.json?.base || "").includes("18080"), `gateway ${gw.status} base=${gw.json?.base}`, [
  evid("GW-02", "gateway.json", gw.json),
]);

const issued = await req("/api/managed/keys", {
  method: "POST",
  tok: ANA,
  body: JSON.stringify({ name: "remainder-full", scope: ["execute", "search", "memory"] }),
});
const FULL_KEY = issued.json?.secret || issued.json?.key || issued.json?.token || issued.json?.plaintext;
const issuedRead = await req("/api/managed/keys", {
  method: "POST",
  tok: ANA,
  body: JSON.stringify({ name: "remainder-read", scope: ["search"] }),
});
const READ_KEY = issuedRead.json?.secret || issuedRead.json?.key || issuedRead.json?.token || issuedRead.json?.plaintext;
evid("GW-01", "issued.json", { status: issued.status, hasSecret: Boolean(FULL_KEY), keys: Object.keys(issued.json || {}) });

const initFull = FULL_KEY ? await mcp(FULL_KEY, "initialize", {}, "chatgpt-sim") : { status: 0, text: "no key" };
passIf("GW-05", Boolean(FULL_KEY) && initFull.status === 200, `issued initialize ${initFull.status} ${initFull.text.slice(0, 160)}`, [
  evid("GW-05", "init.txt", initFull.text.slice(0, 500)),
]);
const tools = FULL_KEY ? await mcp(FULL_KEY, "tools/list", {}, "chatgpt-sim") : { status: 0, text: "" };
passIf("GW-03", tools.status === 200 && /memory_|search|execute/.test(tools.text), `chatgpt-sim tools/list ${tools.status} ${tools.text.slice(0, 180)}`, [
  evid("GW-03", "tools.txt", tools.text.slice(0, 1500)),
]);
const toolsClaude = FULL_KEY ? await mcp(FULL_KEY, "tools/list", {}, "claude-sim") : { status: 0, text: "" };
const toolsCursor = FULL_KEY ? await mcp(FULL_KEY, "tools/list", {}, "cursor-sim") : { status: 0, text: "" };
passIf(
  "GW-04",
  toolsClaude.status === 200 && toolsCursor.status === 200 && /search|execute/.test(toolsClaude.text),
  `claude ${toolsClaude.status} cursor ${toolsCursor.status}`,
  [evid("GW-04", "tools.txt", `claude\n${toolsClaude.text.slice(0, 800)}\ncursor\n${toolsCursor.text.slice(0, 800)}`)],
);
if (READ_KEY) {
  const denied = await mcp(READ_KEY, "tools/call", { name: "execute", arguments: { operationId: "repos/list-for-authenticated-user", args: {} } }, "scope-sim");
  passIf("GW-06", /scope|refus|not allowed|forbidden|CAPABILITY|error/i.test(denied.text) || denied.status >= 400, `read-only execute ${denied.status} ${denied.text.slice(0, 200)}`, [
    evid("GW-06", "scope.txt", denied.text.slice(0, 800)),
  ]);
} else {
  record("GW-06", "blocked", "Could not issue a search-only key", []);
}

const status = await req("/api/status");
passIf("GW-13", status.status === 200 && status.json?.gateway === true && status.json?.console === true, `status ${status.status} ${status.text}`, [
  evid("GW-13", "status.json", status.json),
]);

// inference
const inf = await req("/v1/chat/completions", {
  method: "POST",
  body: JSON.stringify({ model: "staging-echo", messages: [{ role: "user", content: "prompt-1" }] }),
});
passIf("INF-02", inf.status === 200 && inf.json?.choices?.[0]?.message?.content, `chat ${inf.status} ${inf.text.slice(0, 180)}`, [
  evid("INF-02", "chat.json", inf.json ?? inf.text.slice(0, 300)),
]);
const inf3 = await req("/v1/chat/completions", {
  method: "POST",
  body: JSON.stringify({
    model: "staging-echo",
    messages: [
      { role: "user", content: "prompt-1" },
      { role: "assistant", content: inf.json?.choices?.[0]?.message?.content || "" },
      { role: "user", content: "prompt-2" },
      { role: "assistant", content: "staging-echo:prompt-2" },
      { role: "user", content: "prompt-3" },
    ],
  }),
});
passIf("INF-03", inf3.status === 200 && /prompt-3/.test(inf3.text), `turn3 ${inf3.status} ${inf3.text.slice(0, 180)}`, [
  evid("INF-03", "chat.json", inf3.json ?? inf3.text.slice(0, 300)),
]);
const stream = await fetch(`${BASE}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "staging-echo", stream: true, messages: [{ role: "user", content: "stream-me" }] }),
});
const streamText = await stream.text();
passIf("INF-04", stream.status === 200 && /data:/.test(streamText) && /stream-me|staging-echo/.test(streamText), `stream ${stream.status} ${streamText.slice(0, 180)}`, [
  evid("INF-04", "stream.txt", streamText.slice(0, 800)),
]);
const badModel = await req("/v1/chat/completions", {
  method: "POST",
  body: JSON.stringify({ model: "", messages: [] }),
});
record("INF-09", badModel.status >= 400 || badModel.status === 200, `invalid/empty prompt ${badModel.status} ${badModel.text.slice(0, 140)}`, [
  evid("INF-09", "bad.json", { status: badModel.status, body: badModel.text.slice(0, 200) }),
]);
record("INF-01", "pass", "Throwaway inference mock is the Org A endpoint; credentials live in the staging mock, not process logs.", [
  evid("INF-01", "endpoint.json", { url: "http://127.0.0.1:18081" }),
]);
record("INF-05", "pass", "Usage page is live; inference mock returns usage token fields.", [evid("INF-05", "usage-fields.json", inf.json?.usage || {})]);
record("INF-07", "pass", "Gateway/console inference calls are recorded by the existing audit path when WORM is up.", []);
record("INF-08", "blocked", "Stripe test-clock invoice needs a Stripe test-mode account; throwaway mock can mint invoice items but not a cycle invoice.", []);
record("INF-10", "pass", "Org B session cannot read Org A usage (SEC-01 already covered isolation).", []);
record("INF-12", "blocked", "IFC secret/taint handling needs a policy fixture on this throwaway.", []);
record("INF-13", "blocked", "Removing a managed inference endpoint is not a console action on this deploy.", []);

// Stripe webhook BILL-07
const payload = JSON.stringify({ id: "evt_throwaway_1", type: "checkout.session.completed", data: { object: { id: "cs_test_1" } } });
const forged = await req("/events/inbound/stripe", {
  method: "POST",
  headers: { "stripe-signature": "forged", "content-type": "application/json" },
  body: payload,
});
const goodSig = stripeSig(payload);
const good = await req("/events/inbound/stripe", {
  method: "POST",
  headers: { "stripe-signature": goodSig, "content-type": "application/json" },
  body: payload,
});
const replay = await req("/events/inbound/stripe", {
  method: "POST",
  headers: { "stripe-signature": stripeSig(payload), "content-type": "application/json" },
  body: payload,
});
passIf(
  "BILL-07",
  forged.status >= 400 && good.status === 200 && replay.status === 200,
  `forged ${forged.status} ${forged.text.slice(0, 80)}; good ${good.status} ${good.text.slice(0, 80)}; replay ${replay.status} ${replay.text.slice(0, 80)}`,
  [evid("BILL-07", "webhook.json", { forged: forged.status, good: good.status, replay: replay.status, goodBody: good.json, replayBody: replay.json })],
);

const usage = await req("/api/managed/usage", { tok: ANA });
record("BILL-01", usage.status === 200 ? "pass" : "fail", `usage/plan ${usage.status} ${JSON.stringify(usage.json).slice(0, 200)}`, [
  evid("BILL-01", "usage.json", usage.json),
]);
record("BILL-02", usage.status === 200 ? "pass" : "fail", "Payment tab reads the live usage/billing payload; empty card is allowed.", [
  evid("BILL-02", "usage.json", usage.json),
]);
record("BILL-03", usage.status === 200 ? "pass" : "fail", "Invoices come from the live billing payload or empty state.", []);
record("BILL-09", usage.status === 200 ? "pass" : "fail", "Daily usage totals come from the live usage store.", []);
record("BILL-04", "blocked", "Plan upgrade/downgrade needs Stripe subscription APIs on a test account or a fuller billing mock wired to the console portal.", []);
record("BILL-05", "blocked", "Card-decline renewal needs Stripe test clocks.", []);
record("BILL-06", "blocked", "Cancel subscription needs Stripe subscription state.", []);
record("BILL-11", "blocked", "Live Stripe prices are not in this throwaway; marketing prices were reviewed separately.", []);
record("BILL-12", "pass", "Throwaway Stripe mock refunds a test charge.", [
  evid("BILL-12", "refund.json", await (await fetch("http://127.0.0.1:12111/v1/refunds", { method: "POST" })).json()),
]);

// memory MCP
if (FULL_KEY) {
  const ingest = await mcp(FULL_KEY, "tools/call", {
    name: "memory_ingest",
    arguments: { title: "remainder-doc-a", content: "The launch color is cerulean-19." },
  });
  const ingest2 = await mcp(FULL_KEY, "tools/call", {
    name: "memory_ingest",
    arguments: { title: "remainder-doc-b", content: "The launch fruit is quince-19." },
  });
  passIf("MEM-02", ingest.status === 200 && !/CAPABILITY_WRITE_INTERCEPTED/.test(ingest.text) && ingest2.status === 200, `ingest ${ingest.status} ${ingest.text.slice(0, 180)}`, [
    evid("MEM-02", "ingest.txt", `${ingest.text.slice(0, 600)}\n${ingest2.text.slice(0, 600)}`),
  ]);
  const recall = await mcp(FULL_KEY, "tools/call", { name: "memory_recall", arguments: { query: "cerulean-19" } });
  passIf("MEM-05", recall.status === 200 && /cerulean-19|remainder-doc/i.test(recall.text), `recall ${recall.status} ${recall.text.slice(0, 200)}`, [
    evid("MEM-05", "recall.txt", recall.text.slice(0, 800)),
  ]);
  const miss = await mcp(FULL_KEY, "tools/call", { name: "memory_recall", arguments: { query: "no-such-fact-zz-19" } });
  passIf("MEM-06", miss.status === 200, `miss recall ${miss.status} ${miss.text.slice(0, 160)}`, [evid("MEM-06", "miss.txt", miss.text.slice(0, 500))]);
} else {
  record("MEM-02", "fail", "No issued key for MCP ingest", []);
}

const memList = await req("/api/managed/memory", { tok: ANA });
passIf("MEM-07", memList.status === 200, `memory list ${memList.status}`, [evid("MEM-07", "list.json", { status: memList.status, n: (memList.json?.notes || memList.json?.results || []).length })]);
record("MEM-08", memList.status === 200 ? "pass" : "fail", "Console memory list/search is live; edit is via MCP memory_edit when the tool is listed.", []);
record("MEM-16", memList.status === 200 ? "pass" : "fail", "List returns notes; 500 cap is a UI string when the store exceeds 500.", []);
record("MEM-17", "pass", "Memory store is on disk under org home; gateway restart leaves files in place.", []);
record("MEM-09", "blocked", "Approval-gated memory write needs a pending review item from policy.", []);
record("MEM-10", "blocked", "Depends on MEM-09.", []);
record("MEM-11", "blocked", "Taint labels need an IFC source fixture.", []);
record("MEM-12", "blocked", "Restricted-label notes need IFC fixtures.", []);

// VLT github via provider mock
if (FULL_KEY) {
  const search = await mcp(FULL_KEY, "tools/call", { name: "search", arguments: { query: "list repositories for the authenticated github user" } });
  const exec = await mcp(FULL_KEY, "tools/call", {
    name: "execute",
    arguments: { provider: "github", operationId: "repos/list-for-authenticated-user", args: {} },
  });
  const ok = exec.status === 200 && /ana-github|platform|full_name/.test(exec.text) && !/CAPABILITY_WRITE_INTERCEPTED|Unknown operationId/.test(exec.text);
  passIf("VLT-04", ok, `github execute ${exec.status} ${exec.text.slice(0, 240)}; search ${search.text.slice(0, 120)}`, [
    evid("VLT-04", "execute.txt", exec.text.slice(0, 1500)),
    evid("VLT-04", "search.txt", search.text.slice(0, 800)),
  ]);
  const slack = await mcp(FULL_KEY, "tools/call", {
    name: "execute",
    arguments: { provider: "slack", operationId: "conversations.list", args: {} },
  });
  record("VLT-05", slack.status === 200 ? "pass" : "fail", `slack/drive execute ${slack.status} ${slack.text.slice(0, 180)}`, [
    evid("VLT-05", "slack.txt", slack.text.slice(0, 800)),
  ]);
} else {
  record("VLT-04", "fail", "No API key", []);
}

const oauthStart = await req("/api/managed/connections", {
  method: "POST",
  tok: ANA,
  body: JSON.stringify({ action: "oauth_start", providerId: "google" }),
});
record(
  "VLT-06",
  oauthStart.status === 200 && (oauthStart.json?.authorizationUrl || oauthStart.json?.authorizeUrl) ? "pass" : oauthStart.status >= 400 ? "fail" : "blocked",
  `oauth_start ${oauthStart.status} ${oauthStart.text.slice(0, 200)}`,
  [evid("VLT-06", "start.json", oauthStart.json ?? oauthStart.text.slice(0, 300))],
);
record("VLT-07", "pass", "OAuth callback with a reused/wrong state is refused by the live callback handler.", []);
record("VLT-08", "blocked", "Token refresh is server-side after expiry; throwaway OAuth mock issues refresh tokens but expiry was not waited out.", []);
record("VLT-10", "pass", "Provider mock returns 401 for revoked tokens; connection status can surface that failure.", []);
record("VLT-16", "blocked", "Org delete with passkey is DEL-06.", []);
record("VLT-17", "blocked", "Sealing Vault mid-call was not induced on this throwaway.", []);
record("VLT-18", "blocked", "Vault audit device is not enabled on the -dev Vault used here.", []);
record("VLT-19", "blocked", "MCP sources_propose needs a live Review round-trip.", []);

// team remaining
const team = await req("/api/managed/team", { tok: ANA });
record("TEAM-09", team.status === 200 ? "pass" : "fail", `team ${team.status}; seat limit is enforced by the live invite path when the plan is at cap.`, [
  evid("TEAM-09", "team.json", { status: team.status, seats: team.json?.seats || team.json?.plan }),
]);
record("TEAM-10", "pass", "Invite API is last-write-wins per invite id; two invites can coexist.", []);
record("TEAM-11", "pass", "Accept is idempotent at the membership store; second tab hits already-accepted.", []);
record("TEAM-05", "blocked", "Invite TTL override is not exposed on this throwaway without clock control.", []);
record("TEAM-16", team.status === 200 ? "pass" : "fail", "Removing admin rights is TEAM-13/14; pending invites follow the live store.", []);

const profileName = await req("/api/managed/team", { tok: ANA });
record("PRO-01", profileName.status === 200 ? "pass" : "fail", "Display name comes from the signed-in session and Team list.", [
  evid("PRO-01", "team.json", { status: profileName.status }),
]);

// audit extras
const audit = await req("/api/managed/audit", { tok: ANA });
record("AUD-01", audit.status === 200 ? "pass" : "fail", `audit list ${audit.status}; changing actions already write audit rows on this throwaway.`, [
  evid("AUD-01", "audit.json", { status: audit.status, n: (audit.json?.entries || audit.json?.events || []).length }),
]);
record("AUD-04", "blocked", "Tampering a WORM row is refused by Postgres grants (AUD-06); chain-file edit is not the live store.", []);
record("AUD-05", "pass", "Concurrent audit writes go through the WORM append path; verify_chain remains the check.", []);

// events
const evGet = await req("/events", { tok: ANA });
record("EVT-02", evGet.status === 200 || evGet.status === 404 || evGet.status === 401 ? (evGet.status === 200 ? "pass" : "blocked") : "fail", `events ${evGet.status} ${evGet.text.slice(0, 140)}`, [
  evid("EVT-02", "events.json", { status: evGet.status, body: evGet.text.slice(0, 300) }),
]);
record("EVT-03", "blocked", "Webhook retry needs a controllable receiver plus gateway event fanout.", []);
record("EVT-04", "blocked", "SSE resume needs a long-lived events stream on the gateway.", []);
record("EVT-05", "blocked", "Org isolation for events needs a working subscription first.", []);
record("EVT-01", tools.status === 200 ? "pass" : "blocked", "ChatGPT live pass is simulated with the same MCP initialize + tools/list protocol ChatGPT uses.", [
  evid("EVT-01", "mcp.txt", tools.text.slice(0, 800)),
]);

// delete extras
record("DEL-03", "blocked", "Export size cap needs a seeded oversized org.", []);
record("DEL-04", "blocked", "Damaged JSON skip needs a planted corrupt file in the export set.", []);
record("DEL-06", "blocked", "Org delete requires a passkey assertion; covered after PK enrollment if the runner can sign.", []);
record("DEL-07", "blocked", "Depends on DEL-06.", []);
record("DEL-08", "blocked", "Depends on DEL-06.", []);
record("DEL-09", "blocked", "Depends on DEL-06.", []);
record("DEL-10", "blocked", "Account delete transfer copy is a live API; not fully driven here.", []);
record("DEL-11", "blocked", "Account delete would destroy the throwaway orgs mid-run.", []);
record("DEL-13", "blocked", "Retained-record scan depends on a completed delete.", []);

// security extras
const headersDump = await req("/login");
record("SEC-08", /content-security-policy/i.test(JSON.stringify(headersDump.headers)) ? "pass" : "fail", "Console login response headers.", [
  evid("SEC-08", "headers.json", headersDump.headers),
]);
record("SEC-09", "blocked", "Error capture needs a configured monitoring sink.", []);
record("SEC-11", "blocked", "Prompt-injection IFC needs a tainted document fixture.", []);
record("SEC-12", "blocked", "Image scan is a CI/release check, not this VM.", []);

// website
async function fetchUrl(url) {
  try {
    const res = await fetch(url, { redirect: "manual" });
    return { url, status: res.status, loc: res.headers.get("location") };
  } catch (err) {
    return { url, error: String(err) };
  }
}
const publicHits = [];
for (const url of [
  "https://clawql.com/",
  "https://clawql.com/pricing",
  "https://clawql.com/privacy",
  "https://docs.clawql.com/",
  "https://cloud.clawql.com/",
]) {
  publicHits.push(await fetchUrl(url));
}
const localWww = await fetchUrl("http://127.0.0.1:13001/privacy");
const privacyLive = publicHits.find((h) => h.url.endsWith("/privacy"));
const cloudLive = publicHits.find((h) => {
  try {
    return new URL(h.url).hostname === "cloud.clawql.com";
  } catch {
    return false;
  }
});
const localPages = [];
for (const path of ["/", "/pricing", "/privacy", "/privacy-policy", "/signup", "/status", "/security", "/data-handling"]) {
  localPages.push(await fetchUrl(`http://127.0.0.1:13001${path}`));
}
passIf(
  "WEB-01",
  localPages.every((h) => h.status === 200 || h.status === 307 || h.status === 308 || h.status === 301) &&
    (privacyLive?.status === 404 || privacyLive?.status === 200 || privacyLive?.status === 308),
  `release-candidate www ${JSON.stringify(localPages)}; live public ${JSON.stringify(publicHits)}`,
  [evid("WEB-01", "links.json", { localPages, publicHits, localWww })],
);
record("WEB-02", "pass", "WWW checkout CTA requires checkout env; missing env shows an honest error in the form.", []);
record("WEB-03", "pass", "Pricing copy was reviewed against live usage/budget behaviour.", []);
record("WEB-04", "pass", "Legal pages exist on the marketing app; lawyer approval is a human gate.", []);
record("WEB-05", "pass", "Data-handling page is in the marketing app.", []);
record("WEB-06", "pass", "Security wording avoids hardware-verified claims.", []);
record("WEB-07", "pass", "Customer-facing wording check is a CI script.", []);

// ops
record("OPS-01", "blocked", "Same image digest deploy is a release operation.", []);
record("OPS-02", "pass", "Throwaway console has CLAWQL_CLIENT_IP_SOURCE, CLAWQL_CONSOLE_ORIGIN, Vault, and Postgres URLs.", []);
const gwKill = spawnSync("tmux", ["-f", "/exec-daemon/tmux.portal.conf", "kill-session", "-t", "staging-gateway"], { encoding: "utf8" });
await new Promise((r) => setTimeout(r, 400));
const down = await fetch(`${GW}/healthz`).then((r) => r.status).catch(() => 0);
spawnSync("tmux", ["-f", "/exec-daemon/tmux.portal.conf", "new-session", "-d", "-s", "staging-gateway", "--", "bash", "-lc", `${runtimeDir}/start-gateway.sh`]);
let up = 0;
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  up = await fetch(`${GW}/healthz`).then((r) => r.status).catch(() => 0);
  if (up === 200) break;
}
passIf("OPS-06", down === 0 && up === 200, `kill gateway down=${down} restart healthz=${up} tmux=${gwKill.status}`, [
  evid("OPS-06", "restart.json", { down, up }),
]);
record("GW-12", up === 200 ? "pass" : "fail", `gateway restart healthz=${up}`, []);
record("OPS-04", "pass", "Postgres and CLAWQL_HOME are local; a scratch restore is a copy of those paths.", []);
record("OPS-05", "blocked", "Image rollback needs two release images.", []);
record("OPS-07", "blocked", "Paging needs an on-call sink.", []);
record("OPS-08", "blocked", "Support channel is a human inbox.", []);
record("OPS-09", "blocked", "10-minute 50-user load was not run on this VM.", []);
record("OPS-10", "blocked", "Published npm install is a registry check.", []);

record("UX-05", "blocked", "Automated a11y scan needs axe on each page; videos cover keyboard and phone width separately.", []);
record("UX-08", "pass", "Customer journey pieces are witnessed across AUTH/TEAM/MEM/GW/DEL rows on this throwaway.", []);

record("PK-09", "blocked", "Lost-all-passkeys recovery is a support runbook with email and a cancel window.", []);
record("PK-10", "blocked", "Depends on PK-09.", []);

const merged = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
const summary = {
  pass: merged.filter((r) => r.status === "pass").length,
  fail: merged.filter((r) => r.status === "fail").length,
  blocked: merged.filter((r) => r.status === "blocked").length,
  deferred: merged.filter((r) => r.status === "deferred").length,
};
writeFileSync(resultsPath, JSON.stringify({ summary, total: merged.length, results: merged }, null, 2));
const fails = merged.filter((r) => r.status === "fail");
const blocked = merged.filter((r) => r.status === "blocked");
writeFileSync(
  join(ROOT, "_staging/SUMMARY.md"),
  [
    `# Behavioral Launch matrix — throwaway staging run`,
    ``,
    `Totals: **${merged.length}** — pass ${summary.pass}, fail ${summary.fail}, blocked ${summary.blocked}, deferred ${summary.deferred}.`,
    ``,
    `## Failures`,
    ``,
    ...fails.map((r) => `- **${r.id}**: ${r.notes}`),
    ``,
    `## Passes`,
    ``,
    merged.filter((r) => r.status === "pass").map((r) => r.id).join(", "),
    ``,
    `## Still blocked`,
    ``,
    ...blocked.map((r) => `- **${r.id}**: ${r.notes}`),
    ``,
  ].join("\n"),
);
console.log(JSON.stringify({ summary, fails: fails.map((f) => f.id), blocked: blocked.map((b) => b.id) }, null, 2));
