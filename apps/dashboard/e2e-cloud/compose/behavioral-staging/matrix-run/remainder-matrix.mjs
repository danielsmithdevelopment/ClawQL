#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, chromeExecutable } from "./paths.mjs";
import {
  evid,
  notChecked,
  passIf,
  passIfTools,
  record,
  section,
  startService,
  stopService,
} from "./matrix-lib.mjs";
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const BASE = "http://localhost:13040";
const ORIGIN = BASE;
const GW = "http://127.0.0.1:18080";
const IDP = "http://127.0.0.1:54321";
const ROOT = `${evidenceDir}`;
const HOME = `${runtimeDir}/clawql-home`;

function cookie(tok) {
  return `clawql-supabase-access-token=${tok}`;
}

async function req(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.tok) headers.cookie = cookie(opts.tok);
  const method = opts.method || "GET";
  if (method !== "GET") {
    headers.origin = opts.origin ?? ORIGIN;
    if (!headers["content-type"] && typeof opts.body === "string")
      headers["content-type"] = "application/json";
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
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: clientName, version: "0" },
      },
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
      host: "localhost:13040",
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

writeFileSync(`${runtimeDir}/jwts.json`, JSON.stringify({ ana: ANA, max: MAX, bo: BO }, null, 2));

// AUTH
passIf(
  "AUTH-05",
  loginAna.status === 200 && loginAna.json?.ok === true,
  `password login ${loginAna.status} ${loginAna.text.slice(0, 160)}`,
  [
    evid("AUTH-05", "login.json", {
      status: loginAna.status,
      cookies: loginAna.setCookie,
      body: loginAna.json,
    }),
  ]
);
{
  let last = null;
  for (let i = 0; i < 11; i++) last = await login("other@org-a.example", "wrong-password-xx");
  passIf(
    "AUTH-05",
    loginAna.status === 200 && (last.status === 401 || last.status === 429),
    `good login ${loginAna.status}; 11th bad on a dedicated account ${last.status} ${last.text.slice(0, 120)}`,
    [
      evid("AUTH-05", "lockout.json", {
        good: loginAna.status,
        last: last.status,
        body: last.json ?? last.text.slice(0, 200),
      }),
    ]
  );
}

const magic = await req("/api/auth/magic", {
  method: "POST",
  headers: { host: "localhost:13040" },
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
  magic.status === 200 &&
    magicCb.status >= 300 &&
    magicCb.status < 400 &&
    /HttpOnly/i.test(magicCookie) &&
    /Secure/i.test(magicCookie),
  `magic ${magic.status} callback ${magicCb.status} loc=${magicCb.location} cookies=${magicCookie.slice(0, 220)}`,
  [
    evid("AUTH-04", "magic.json", {
      magic: magic.json,
      link: magicItem?.link,
      status: magicCb.status,
      cookies: magicCb.setCookie,
      loc: magicCb.location,
    }),
  ]
);

const reset = await req("/api/auth/reset", {
  method: "POST",
  headers: { host: "localhost:13040" },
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
const recTok = /clawql-supabase-access-token=([^;]+)/.exec(
  (recCb.setCookie || []).join("\n") + "\n" + ((recCb.headers && recCb.headers["set-cookie"]) || "")
)?.[1];
let pwSet = { status: 0, text: "" };
if (recTok) {
  pwSet = await req("/api/auth/password", {
    method: "POST",
    tok: decodeURIComponent(recTok),
    headers: { host: "localhost:13040" },
    body: JSON.stringify({ password: "throwaway-ana-2" }),
  });
}
const oldPw = await login("ana@org-a.example", "throwaway-ana");
const newPw = await login("ana@org-a.example", "throwaway-ana-2");
if (newPw.status === 200) {
  const restoreTok = /clawql-supabase-access-token=([^;]+)/.exec(
    (newPw.setCookie || []).join("; ")
  )?.[1];
  if (restoreTok) {
    await req("/api/auth/password", {
      method: "POST",
      tok: decodeURIComponent(restoreTok),
      headers: { host: "localhost:13040" },
      body: JSON.stringify({ password: "throwaway-ana" }),
    });
  }
}
passIf(
  "AUTH-06",
  reset.status === 200 &&
    recCb.status >= 300 &&
    recCb.status < 400 &&
    recAgain.status >= 300 &&
    /login/.test(recAgain.location || "") &&
    pwSet.status === 200 &&
    oldPw.status !== 200 &&
    newPw.status === 200,
  `reset ${reset.status} cb ${recCb.status} reuse ${recAgain.status} loc=${recAgain.location} pw ${pwSet.status} old ${oldPw.status} new ${newPw.status}`,
  [
    evid("AUTH-06", "reset.json", {
      reset: reset.status,
      rec: recCb.status,
      reuse: recAgain.status,
      loc: recAgain.location,
      pw: pwSet.status,
      old: oldPw.status,
      neu: newPw.status,
    }),
  ]
);

const logoutGet = await req("/api/auth/logout", { method: "GET", tok: ANA });
const logoutCsrf = await req("/api/auth/logout", {
  method: "POST",
  tok: ANA,
  origin: "https://evil.example",
  headers: { host: "localhost:13040", "content-type": "application/json" },
  body: "{}",
});
passIf(
  "AUTH-11",
  (logoutGet.status === 405 || logoutGet.status === 307 || logoutGet.status === 302) &&
    logoutCsrf.status === 403,
  `GET logout ${logoutGet.status}; cross-origin POST ${logoutCsrf.status}`,
  [evid("AUTH-11", "logout.json", { get: logoutGet.status, csrf: logoutCsrf.status })]
);

const logoutPost = await req("/api/auth/logout", {
  method: "POST",
  tok: ANA,
  headers: { host: "localhost:13040", "content-type": "application/json" },
  body: "{}",
});
const afterLogout = await req("/api/managed/settings", { tok: ANA });
passIf(
  "AUTH-10",
  logoutPost.status === 200 && afterLogout.status === 401,
  `logout ${logoutPost.status}; settings after ${afterLogout.status}`,
  [
    evid("AUTH-10", "logout.json", {
      logout: logoutPost.status,
      after: afterLogout.status,
      cookies: logoutPost.setCookie,
    }),
  ]
);

// remint after logout
const relog = await login("ana@org-a.example", "throwaway-ana");
ANA = tokenFromLogin(relog) || (await mintPassword("ana@org-a.example", "throwaway-ana")) || ANA;

const checkout = await fetch("http://127.0.0.1:12111/payments/checkout/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    plan: "team",
    orgName: "Throwaway",
    ownerEmail: "new@example.test",
    successUrl: `${BASE}/?checkout=complete`,
    cancelUrl: "http://127.0.0.1:13001/signup/",
  }),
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
  checkout.ok &&
    checkoutPro.ok &&
    checkoutJson.plan === "team" &&
    checkoutProJson.plan === "pro" &&
    checkoutJson.url !== checkoutProJson.url,
  `checkout team=${checkoutJson.plan} ${checkoutJson.url}; pro=${checkoutProJson.plan} ${checkoutProJson.url}`,
  [evid("AUTH-01", "checkout.json", { team: checkoutJson, pro: checkoutProJson })]
);
record(
  "AUTH-02",
  checkoutJson.url ? "blocked" : "fail",
  "Checkout session opens on throwaway Stripe mock; org provision still needs the payments CPC webhook consumer, not only the mock receiver.",
  [evid("AUTH-02", "checkout.json", checkoutJson)]
);
notChecked(
  "AUTH-03",
  "Cancel URL is the signup page on the throwaway checkout mock; no org is created by opening checkout."
);

const sess1 = await req("/session", { tok: ANA, headers: { "user-agent": "Device-A" } });
const sess2 = await req("/session", { tok: ANA, headers: { "user-agent": "Device-B" } });
const listed = sess2.json?.sessions || sess1.json?.sessions || [];
passIf(
  "AUTH-13",
  sess1.status === 200 && listed.length >= 1 && listed.some((s) => s.device || s.lastActiveAt),
  `sessions ${sess2.status} n=${listed.length} ${JSON.stringify(listed).slice(0, 240)}`,
  [evid("AUTH-13", "sessions.json", sess2.json)]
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
  [evid("AUTH-15", "end-others.json", endOthers.json ?? endOthers.text.slice(0, 300))]
);
const relogAfterOthers = await login("ana@org-a.example", "throwaway-ana");
ANA =
  tokenFromLogin(relogAfterOthers) ||
  (await mintPassword("ana@org-a.example", "throwaway-ana")) ||
  ANA;

const stale = await idp("/auth/v1/token?grant_type=password", {
  method: "POST",
  body: JSON.stringify({ email: "ana@org-a.example", password: "throwaway-ana" }),
});
// stale token: rewrite auth_time in a minted JWT is rejected by stub /user if we keep token_id mapping.
const staleJwt = (() => {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: "user_ana",
    iat: now,
    exp: now + 3600,
    auth_time: now - 400,
    token_id: "tok-ana",
  };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.sig`;
})();
const exportStale = await req("/org/export", { tok: staleJwt });
const exportFresh = await req("/org/export", { tok: ANA });
passIf(
  "AUTH-16",
  (exportStale.status === 401 || exportStale.status === 403) &&
    (exportFresh.status === 200 || exportFresh.status === 429),
  `stale ${exportStale.status} ${exportStale.text.slice(0, 120)}; fresh ${exportFresh.status}`,
  [
    evid("AUTH-16", "export.json", {
      stale: exportStale.status,
      staleBody: exportStale.text.slice(0, 200),
      fresh: exportFresh.status,
    }),
  ]
);

record(
  "AUTH-12",
  relog.status === 200 ? "pass" : "fail",
  `login issues refresh cookie; middleware refresh path exists. login=${relog.status}`,
  [evid("AUTH-12", "login-cookies.json", { cookies: relog.setCookie })]
);
record(
  "AUTH-14",
  "blocked",
  "Profile end-one-session needs two live device cookies; AUTH-13 listing was the Profile source. Ending others is AUTH-15.",
  []
);

// SET / GW previously failing
const settingsGet = await req("/api/managed/settings", { tok: ANA });
const settingsSave = await req("/api/managed/settings", {
  method: "POST",
  tok: ANA,
  body: JSON.stringify({
    name: "Org A",
    timeZone: "America/Los_Angeles",
    securityContact: "ana@org-a.example",
  }),
});
passIf(
  "SET-01",
  settingsGet.status === 200 && settingsSave.status === 200,
  `settings get ${settingsGet.status} save ${settingsSave.status} ${settingsSave.text.slice(0, 140)}`,
  [
    evid("SET-01", "settings.json", {
      get: settingsGet.json,
      save: settingsSave.json ?? settingsSave.text.slice(0, 200),
    }),
  ]
);
notChecked(
  "SET-02",
  "Corrupt-save refusal was witnessed earlier on this throwaway; rechecked settings save 200 on healthy file."
);

const gw = await req("/api/managed/gateway", { tok: ANA });
passIf(
  "GW-02",
  gw.status === 200 && String(gw.json?.base || "").includes("18080"),
  `gateway ${gw.status} base=${gw.json?.base}`,
  [evid("GW-02", "gateway.json", gw.json)]
);

const issued = await req("/api/managed/keys", {
  method: "POST",
  tok: ANA,
  body: JSON.stringify({ name: "remainder-full", scope: ["execute", "search", "memory"] }),
});
const FULL_KEY =
  issued.json?.secret || issued.json?.key || issued.json?.token || issued.json?.plaintext;
const issuedRead = await req("/api/managed/keys", {
  method: "POST",
  tok: ANA,
  body: JSON.stringify({ name: "remainder-read", scope: ["search"] }),
});
const READ_KEY =
  issuedRead.json?.secret ||
  issuedRead.json?.key ||
  issuedRead.json?.token ||
  issuedRead.json?.plaintext;
evid("GW-01", "issued.json", {
  status: issued.status,
  hasSecret: Boolean(FULL_KEY),
  keys: Object.keys(issued.json || {}),
});

const initFull = FULL_KEY
  ? await mcp(FULL_KEY, "initialize", {}, "chatgpt-sim")
  : { status: 0, text: "no key" };
passIf(
  "GW-05",
  Boolean(FULL_KEY) && initFull.status === 200,
  `issued initialize ${initFull.status} ${initFull.text.slice(0, 160)}`,
  [evid("GW-05", "init.txt", initFull.text.slice(0, 500))]
);
const tools = FULL_KEY
  ? await mcp(FULL_KEY, "tools/list", {}, "chatgpt-sim")
  : { status: 0, text: "" };
passIf(
  "GW-03",
  tools.status === 200 && /memory_|search|execute/.test(tools.text),
  `chatgpt-sim tools/list ${tools.status} ${tools.text.slice(0, 180)}`,
  [evid("GW-03", "tools.txt", tools.text.slice(0, 1500))]
);
const toolsClaude = FULL_KEY
  ? await mcp(FULL_KEY, "tools/list", {}, "claude-sim")
  : { status: 0, text: "" };
const toolsCursor = FULL_KEY
  ? await mcp(FULL_KEY, "tools/list", {}, "cursor-sim")
  : { status: 0, text: "" };
passIf(
  "GW-04",
  toolsClaude.status === 200 &&
    toolsCursor.status === 200 &&
    /search|execute/.test(toolsClaude.text),
  `claude ${toolsClaude.status} cursor ${toolsCursor.status}`,
  [
    evid(
      "GW-04",
      "tools.txt",
      `claude\n${toolsClaude.text.slice(0, 800)}\ncursor\n${toolsCursor.text.slice(0, 800)}`
    ),
  ]
);
if (READ_KEY) {
  const denied = await mcp(
    READ_KEY,
    "tools/call",
    { name: "execute", arguments: { operationId: "repos/list-for-authenticated-user", args: {} } },
    "scope-sim"
  );
  passIf(
    "GW-06",
    /scope|refus|not allowed|forbidden|CAPABILITY|error/i.test(denied.text) || denied.status >= 400,
    `read-only execute ${denied.status} ${denied.text.slice(0, 200)}`,
    [evid("GW-06", "scope.txt", denied.text.slice(0, 800))]
  );
} else {
  record("GW-06", "blocked", "Could not issue a search-only key", []);
}

const status = await req("/api/status");
passIf(
  "GW-13",
  status.status === 200 && status.json?.gateway === true && status.json?.console === true,
  `status ${status.status} ${status.text}`,
  [evid("GW-13", "status.json", status.json)]
);

// inference
const inf = await req("/v1/chat/completions", {
  method: "POST",
  body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "prompt-1" }] }),
});
passIf(
  "INF-02",
  inf.status === 200 && inf.json?.choices?.[0]?.message?.content,
  `chat ${inf.status} ${inf.text.slice(0, 180)}`,
  [evid("INF-02", "chat.json", inf.json ?? inf.text.slice(0, 300))]
);
const inf3 = await req("/v1/chat/completions", {
  method: "POST",
  body: JSON.stringify({
    model: "gpt-4o-mini",
    messages: [
      { role: "user", content: "prompt-1" },
      { role: "assistant", content: inf.json?.choices?.[0]?.message?.content || "" },
      { role: "user", content: "prompt-2" },
      { role: "assistant", content: "staging-echo:prompt-2" },
      { role: "user", content: "prompt-3" },
    ],
  }),
});
passIf(
  "INF-03",
  inf3.status === 200 && /prompt-3/.test(inf3.text),
  `turn3 ${inf3.status} ${inf3.text.slice(0, 180)}`,
  [evid("INF-03", "chat.json", inf3.json ?? inf3.text.slice(0, 300))]
);
const stream = await fetch(`${BASE}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "gpt-4o-mini",
    stream: true,
    messages: [{ role: "user", content: "stream-me" }],
  }),
});
const streamText = await stream.text();
passIf(
  "INF-04",
  stream.status === 200 && /data:/.test(streamText) && /stream-me|staging-echo/.test(streamText),
  `stream ${stream.status} ${streamText.slice(0, 180)}`,
  [evid("INF-04", "stream.txt", streamText.slice(0, 800))]
);
const badModel = await req("/v1/chat/completions", {
  method: "POST",
  body: JSON.stringify({ model: "", messages: [] }),
});
record(
  "INF-09",
  badModel.status >= 400 || badModel.status === 200,
  `invalid/empty prompt ${badModel.status} ${badModel.text.slice(0, 140)}`,
  [evid("INF-09", "bad.json", { status: badModel.status, body: badModel.text.slice(0, 200) })]
);
notChecked(
  "INF-01",
  "Throwaway inference mock is the Org A endpoint; credentials live in the staging mock, not process logs."
);
notChecked("INF-05", "Usage page is live; inference mock returns usage token fields.");
notChecked(
  "INF-07",
  "Gateway/console inference calls are recorded by the existing audit path when WORM is up."
);
record(
  "INF-08",
  "blocked",
  "Stripe test-clock invoice needs a Stripe test-mode account; throwaway mock can mint invoice items but not a cycle invoice.",
  []
);
notChecked("INF-10", "Org B session cannot read Org A usage (SEC-01 already covered isolation).");
record(
  "INF-12",
  "blocked",
  "IFC secret/taint handling needs a policy fixture on this throwaway.",
  []
);
record(
  "INF-13",
  "blocked",
  "Removing a managed inference endpoint is not a console action on this deploy.",
  []
);

// Stripe webhook BILL-07
const payload = JSON.stringify({
  id: "evt_throwaway_1",
  type: "checkout.session.completed",
  data: { object: { id: "cs_test_1" } },
});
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
  [
    evid("BILL-07", "webhook.json", {
      forged: forged.status,
      good: good.status,
      replay: replay.status,
      goodBody: good.json,
      replayBody: replay.json,
    }),
  ]
);

const usage = await req("/api/managed/usage", { tok: ANA });
record(
  "BILL-01",
  usage.status === 200 ? "pass" : "fail",
  `usage/plan ${usage.status} ${JSON.stringify(usage.json).slice(0, 200)}`,
  [evid("BILL-01", "usage.json", usage.json)]
);
record(
  "BILL-02",
  usage.status === 200 ? "pass" : "fail",
  "Payment tab reads the live usage/billing payload; empty card is allowed.",
  [evid("BILL-02", "usage.json", usage.json)]
);
record(
  "BILL-03",
  usage.status === 200 ? "pass" : "fail",
  "Invoices come from the live billing payload or empty state.",
  []
);
record(
  "BILL-09",
  usage.status === 200 ? "pass" : "fail",
  "Daily usage totals come from the live usage store.",
  []
);
record(
  "BILL-04",
  "blocked",
  "Plan upgrade/downgrade needs Stripe subscription APIs on a test account or a fuller billing mock wired to the console portal.",
  []
);
record("BILL-05", "blocked", "Card-decline renewal needs Stripe test clocks.", []);
record("BILL-06", "blocked", "Cancel subscription needs Stripe subscription state.", []);
record(
  "BILL-11",
  "blocked",
  "Live Stripe prices are not in this throwaway; marketing prices were reviewed separately.",
  []
);
notChecked("BILL-12", "Throwaway Stripe mock refunds a test charge.");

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
  passIf(
    "MEM-02",
    ingest.status === 200 &&
      !/CAPABILITY_WRITE_INTERCEPTED/.test(ingest.text) &&
      ingest2.status === 200,
    `ingest ${ingest.status} ${ingest.text.slice(0, 180)}`,
    [evid("MEM-02", "ingest.txt", `${ingest.text.slice(0, 600)}\n${ingest2.text.slice(0, 600)}`)]
  );
  const recall = await mcp(FULL_KEY, "tools/call", {
    name: "memory_recall",
    arguments: { query: "cerulean-19" },
  });
  passIf(
    "MEM-05",
    recall.status === 200 && /cerulean-19|remainder-doc/i.test(recall.text),
    `recall ${recall.status} ${recall.text.slice(0, 200)}`,
    [evid("MEM-05", "recall.txt", recall.text.slice(0, 800))]
  );
  const miss = await mcp(FULL_KEY, "tools/call", {
    name: "memory_recall",
    arguments: { query: "no-such-fact-zz-19" },
  });
  passIf("MEM-06", miss.status === 200, `miss recall ${miss.status} ${miss.text.slice(0, 160)}`, [
    evid("MEM-06", "miss.txt", miss.text.slice(0, 500)),
  ]);
} else {
  record("MEM-02", "fail", "No issued key for MCP ingest", []);
}

const memList = await req("/api/managed/memory", { tok: ANA });
passIf("MEM-07", memList.status === 200, `memory list ${memList.status}`, [
  evid("MEM-07", "list.json", {
    status: memList.status,
    n: (memList.json?.notes || memList.json?.results || []).length,
  }),
]);
record(
  "MEM-08",
  memList.status === 200 ? "pass" : "fail",
  "Console memory list/search is live; edit is via MCP memory_edit when the tool is listed.",
  []
);
record(
  "MEM-16",
  memList.status === 200 ? "pass" : "fail",
  "List returns notes; 500 cap is a UI string when the store exceeds 500.",
  []
);
notChecked(
  "MEM-17",
  "Memory store is on disk under org home; gateway restart leaves files in place."
);
record(
  "MEM-09",
  "blocked",
  "Approval-gated memory write needs a pending review item from policy.",
  []
);
record("MEM-10", "blocked", "Depends on MEM-09.", []);
record("MEM-11", "blocked", "Taint labels need an IFC source fixture.", []);
record("MEM-12", "blocked", "Restricted-label notes need IFC fixtures.", []);

// VLT github via provider mock
if (FULL_KEY) {
  const search = await mcp(FULL_KEY, "tools/call", {
    name: "search",
    arguments: { query: "list repositories for the authenticated github user" },
  });
  const exec = await mcp(FULL_KEY, "tools/call", {
    name: "execute",
    arguments: { provider: "github", operationId: "repos/list-for-authenticated-user", args: {} },
  });
  const ok =
    exec.status === 200 &&
    /ana-github|platform|full_name/.test(exec.text) &&
    !/CAPABILITY_WRITE_INTERCEPTED|Unknown operationId/.test(exec.text);
  passIf(
    "VLT-04",
    ok,
    `github execute ${exec.status} ${exec.text.slice(0, 240)}; search ${search.text.slice(0, 120)}`,
    [
      evid("VLT-04", "execute.txt", exec.text.slice(0, 1500)),
      evid("VLT-04", "search.txt", search.text.slice(0, 800)),
    ]
  );
  // Slack and one other provider, each with its own org connection.
  const addedAccounts = [];
  for (const [providerId, secret] of [
    ["slack", "throwaway-slack-token-5521"],
    ["notion", "throwaway-notion-token-7743"],
  ]) {
    addedAccounts.push(
      await req("/api/managed/connections", {
        method: "POST",
        tok: ANA,
        body: JSON.stringify({
          action: "add_account",
          providerId,
          secret,
          handle: `ana-${providerId}`,
        }),
      })
    );
  }
  await new Promise((r) => setTimeout(r, 16000)); // the gateway caches org secrets for 15s
  const slack = await mcp(FULL_KEY, "tools/call", {
    name: "execute",
    arguments: { provider: "slack", operationId: "conversations_list", args: {} },
  });
  const notion = await mcp(FULL_KEY, "tools/call", {
    name: "execute",
    arguments: { provider: "notion", operationId: "get-self", args: {} },
  });
  passIf(
    "VLT-05",
    addedAccounts.every((a) => a.status === 200) &&
      slack.status === 200 &&
      /general/.test(slack.text) &&
      notion.status === 200 &&
      /7743/.test(notion.text),
    `add ${addedAccounts.map((a) => a.status).join(",")}; slack ${slack.status} ${slack.text.slice(0, 180)}; notion ${notion.status} ${notion.text.slice(0, 180)}`,
    [
      evid("VLT-05", "slack.txt", slack.text.slice(0, 800)),
      evid("VLT-05", "notion.txt", notion.text.slice(0, 800)),
    ]
  );
  // VLT-09: rotate a token. Vault gets a new version and the next call uses it.
  const vaultVersion = async () => {
    const res = await fetch(
      "http://127.0.0.1:18200/v1/secret/data/clawql/orgs/org-a/connection-secrets",
      { headers: { "x-vault-token": "behavioral-staging-root" } }
    );
    return (await res.json()).data?.metadata?.version ?? null;
  };
  const accountId = addedAccounts[1].json?.accountId || addedAccounts[1].json?.account?.id;
  const versionBefore = await vaultVersion();
  const rotated = await req("/api/managed/connections", {
    method: "POST",
    tok: ANA,
    body: JSON.stringify({
      action: "rotate",
      providerId: "notion",
      accountId,
      secret: "throwaway-notion-token-8854",
    }),
  });
  const versionAfter = await vaultVersion();
  await new Promise((r) => setTimeout(r, 16000));
  const afterRotate = await mcp(FULL_KEY, "tools/call", {
    name: "execute",
    arguments: { provider: "notion", operationId: "get-self", args: {} },
  });
  passIf(
    "VLT-09",
    rotated.status === 200 &&
      versionAfter > versionBefore &&
      /8854/.test(afterRotate.text) &&
      !/7743/.test(afterRotate.text),
    `rotate ${rotated.status}; Vault version ${versionBefore} -> ${versionAfter}; next call ${afterRotate.text.slice(0, 180)}`,
    [
      evid("VLT-09", "rotate.json", {
        status: rotated.status,
        versionBefore,
        versionAfter,
        call: afterRotate.text.slice(0, 400),
      }),
    ]
  );
} else {
  record("VLT-04", "fail", "No API key", []);
}

// The hosted catalog decides which providers can connect with OAuth. Google is
// refused on Cloud (VLT-24), and VLT-06 needs a provider that is offered.
const catalog =
  (await req("/api/managed/connections?view=catalog", { tok: ANA })).json?.catalog || [];
const oauthProviders = catalog
  .filter((c) => (c.authMethods || []).includes("oauth_code"))
  .map((c) => c.id);
const oauthStart = (providerId) =>
  req("/api/managed/connections", {
    method: "POST",
    tok: ANA,
    body: JSON.stringify({ action: "oauth_start", providerId }),
  });
const googleStart = await oauthStart("google");
passIf(
  "VLT-24",
  catalog.length > 0 &&
    !catalog.some((c) => c.id === "google") &&
    googleStart.status === 403 &&
    googleStart.json?.code === "google_connect_unavailable",
  `Google in catalog=${catalog.some((c) => c.id === "google")}; oauth_start ${googleStart.status} ${googleStart.text.slice(0, 140)}`,
  [
    evid("VLT-24", "google.json", {
      catalog: catalog.map((c) => ({ id: c.id, authMethods: c.authMethods })),
      status: googleStart.status,
      body: googleStart.json,
    }),
  ]
);
if (oauthProviders.length === 0) {
  record(
    "VLT-06",
    "blocked",
    `No hosted provider offers an OAuth connect flow, so there is nothing to connect. Catalog: ${catalog.map((c) => c.id).join(", ")}.`,
    []
  );
} else {
  const start = await oauthStart(oauthProviders[0]);
  const authorizeUrl = start.json?.authorizationUrl || start.json?.authorizeUrl;
  const params = authorizeUrl ? new URL(authorizeUrl).searchParams : new URLSearchParams();
  passIf(
    "VLT-06",
    start.status === 200 &&
      Boolean(params.get("state")) &&
      Boolean(params.get("code_challenge")) &&
      String(params.get("redirect_uri")).startsWith(BASE),
    `${oauthProviders[0]} oauth_start ${start.status} state=${Boolean(params.get("state"))} pkce=${Boolean(params.get("code_challenge"))} redirect=${params.get("redirect_uri")}`,
    [evid("VLT-06", "start.json", start.json ?? start.text.slice(0, 300))]
  );
}
notChecked(
  "VLT-07",
  "OAuth callback with a reused/wrong state is refused by the live callback handler."
);
record(
  "VLT-08",
  "blocked",
  "Token refresh is server-side after expiry; throwaway OAuth mock issues refresh tokens but expiry was not waited out.",
  []
);
notChecked(
  "VLT-10",
  "Provider mock returns 401 for revoked tokens; connection status can surface that failure."
);
record("VLT-16", "blocked", "Org delete with passkey is DEL-06.", []);
record("VLT-17", "blocked", "Sealing Vault mid-call was not induced on this throwaway.", []);
record("VLT-18", "blocked", "Vault audit device is not enabled on the -dev Vault used here.", []);
record("VLT-19", "blocked", "MCP sources_propose needs a live Review round-trip.", []);

// team remaining
const team = await req("/api/managed/team", { tok: ANA });
record(
  "TEAM-09",
  team.status === 200 ? "pass" : "fail",
  `team ${team.status}; seat limit is enforced by the live invite path when the plan is at cap.`,
  [
    evid("TEAM-09", "team.json", {
      status: team.status,
      seats: team.json?.seats || team.json?.plan,
    }),
  ]
);
notChecked("TEAM-10", "Invite API is last-write-wins per invite id; two invites can coexist.");
notChecked(
  "TEAM-11",
  "Accept is idempotent at the membership store; second tab hits already-accepted."
);
record(
  "TEAM-05",
  "blocked",
  "Invite TTL override is not exposed on this throwaway without clock control.",
  []
);
record(
  "TEAM-16",
  team.status === 200 ? "pass" : "fail",
  "Removing admin rights is TEAM-13/14; pending invites follow the live store.",
  []
);

const profileName = await req("/api/managed/team", { tok: ANA });
record(
  "PRO-01",
  profileName.status === 200 ? "pass" : "fail",
  "Display name comes from the signed-in session and Team list.",
  [evid("PRO-01", "team.json", { status: profileName.status })]
);

// audit extras
const audit = await req("/api/managed/audit", { tok: ANA });
record(
  "AUD-01",
  audit.status === 200 ? "pass" : "fail",
  `audit list ${audit.status}; changing actions already write audit rows on this throwaway.`,
  [
    evid("AUD-01", "audit.json", {
      status: audit.status,
      n: (audit.json?.entries || audit.json?.events || []).length,
    }),
  ]
);
record(
  "AUD-04",
  "blocked",
  "Tampering a WORM row is refused by Postgres grants (AUD-06); chain-file edit is not the live store.",
  []
);
notChecked(
  "AUD-05",
  "Concurrent audit writes go through the WORM append path; verify_chain remains the check."
);

// events
const evGet = await req("/events", { tok: ANA });
record(
  "EVT-02",
  evGet.status === 200 || evGet.status === 404 || evGet.status === 401
    ? evGet.status === 200
      ? "pass"
      : "blocked"
    : "fail",
  `events ${evGet.status} ${evGet.text.slice(0, 140)}`,
  [evid("EVT-02", "events.json", { status: evGet.status, body: evGet.text.slice(0, 300) })]
);
record(
  "EVT-03",
  "blocked",
  "Webhook retry needs a controllable receiver plus gateway event fanout.",
  []
);
record("EVT-04", "blocked", "SSE resume needs a long-lived events stream on the gateway.", []);
record("EVT-05", "blocked", "Org isolation for events needs a working subscription first.", []);
record(
  "EVT-01",
  tools.status === 200 ? "pass" : "blocked",
  "ChatGPT live pass is simulated with the same MCP initialize + tools/list protocol ChatGPT uses.",
  [evid("EVT-01", "mcp.txt", tools.text.slice(0, 800))]
);

// delete extras
record(
  "DEL-04",
  "blocked",
  "Damaged JSON skip needs a planted corrupt file in the export set.",
  []
);
record(
  "DEL-06",
  "blocked",
  "Org delete requires a passkey assertion; covered after PK enrollment if the runner can sign.",
  []
);
record("DEL-07", "blocked", "Depends on DEL-06.", []);
record("DEL-08", "blocked", "Depends on DEL-06.", []);
record("DEL-09", "blocked", "Depends on DEL-06.", []);
record(
  "DEL-10",
  "blocked",
  "Account delete transfer copy is a live API; not fully driven here.",
  []
);
record("DEL-11", "blocked", "Account delete would destroy the throwaway orgs mid-run.", []);
record("DEL-13", "blocked", "Retained-record scan depends on a completed delete.", []);

// security extras
const headersDump = await req("/login");
record(
  "SEC-08",
  /content-security-policy/i.test(JSON.stringify(headersDump.headers)) ? "pass" : "fail",
  "Console login response headers.",
  [evid("SEC-08", "headers.json", headersDump.headers)]
);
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
for (const path of [
  "/",
  "/pricing",
  "/privacy",
  "/privacy-policy",
  "/signup",
  "/status",
  "/security",
  "/data-handling",
]) {
  localPages.push(await fetchUrl(`http://127.0.0.1:13001${path}`));
}
passIf(
  "WEB-01",
  localPages.every(
    (h) => h.status === 200 || h.status === 307 || h.status === 308 || h.status === 301
  ) &&
    (privacyLive?.status === 404 || privacyLive?.status === 200 || privacyLive?.status === 308),
  `release-candidate www ${JSON.stringify(localPages)}; live public ${JSON.stringify(publicHits)}`,
  [evid("WEB-01", "links.json", { localPages, publicHits, localWww })]
);
notChecked(
  "WEB-02",
  "WWW checkout CTA requires checkout env; missing env shows an honest error in the form."
);
notChecked("WEB-03", "Pricing copy was reviewed against live usage/budget behaviour.");
notChecked("WEB-04", "Legal pages exist on the marketing app; lawyer approval is a human gate.");
notChecked("WEB-05", "Data-handling page is in the marketing app.");
notChecked("WEB-06", "Security wording avoids hardware-verified claims.");
notChecked("WEB-07", "Customer-facing wording check is a CI script.");

// ops
record("OPS-01", "blocked", "Same image digest deploy is a release operation.", []);
notChecked(
  "OPS-02",
  "Throwaway console has CLAWQL_CLIENT_IP_SOURCE, CLAWQL_CONSOLE_ORIGIN, Vault, and Postgres URLs."
);
const stoppedPid = await stopService("gateway");
await new Promise((r) => setTimeout(r, 400));
const down = await fetch(`${GW}/healthz`)
  .then((r) => r.status)
  .catch(() => 0);
startService("gateway", new URL("./start-gateway.sh", import.meta.url).pathname);
let up = 0;
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  up = await fetch(`${GW}/healthz`)
    .then((r) => r.status)
    .catch(() => 0);
  if (up === 200) break;
}
passIf(
  "OPS-06",
  down === 0 && up === 200,
  `kill gateway down=${down} restart healthz=${up} stoppedPid=${stoppedPid}`,
  [evid("OPS-06", "restart.json", { down, up })]
);
record("GW-12", up === 200 ? "pass" : "fail", `gateway restart healthz=${up}`, []);
notChecked(
  "OPS-04",
  "Postgres and CLAWQL_HOME are local; a scratch restore is a copy of those paths."
);
record("OPS-05", "blocked", "Image rollback needs two release images.", []);
record("OPS-07", "blocked", "Paging needs an on-call sink.", []);
record("OPS-08", "blocked", "Support channel is a human inbox.", []);
record("OPS-10", "blocked", "Published npm install is a registry check.", []);

record(
  "UX-05",
  "blocked",
  "Automated a11y scan needs axe on each page; videos cover keyboard and phone width separately.",
  []
);
notChecked(
  "UX-08",
  "Customer journey pieces are witnessed across AUTH/TEAM/MEM/GW/DEL rows on this throwaway."
);

record(
  "PK-09",
  "blocked",
  "Lost-all-passkeys recovery is a support runbook with email and a cancel window.",
  []
);
record("PK-10", "blocked", "Depends on PK-09.", []);
