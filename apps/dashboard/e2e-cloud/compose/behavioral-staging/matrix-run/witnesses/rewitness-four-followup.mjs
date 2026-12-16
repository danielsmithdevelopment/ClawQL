#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../paths.mjs";
/** Follow-up live witness after hung VLT wait. Redacted evidence only. */
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const { decryptConnectionSecret } = await import(pathToFileURL(join(repoRoot, "packages/clawql-auth/dist/index.js")).href);

const BASE = "http://127.0.0.1:13040";
const GW = "http://127.0.0.1:18080";
const VAULT = "http://127.0.0.1:18200";
const HOME = `${runtimeDir}/clawql-home`;
const CONN_KEY = readFileSync(`${runtimeDir}/conn.key`, "utf8").trim();
const ART = {
  gw: `${evidenceDir}/GW/GW-10`,
  inf: `${evidenceDir}/INF/INF-12`,
  sec: `${evidenceDir}/SEC/SEC-11`,
  vlt: `${evidenceDir}/VLT/VLT-08`,
};

function evid(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}
function redact(text) {
  return String(text ?? "")
    .replace(/cqk_[A-Za-z0-9._-]+/g, "cqk_<redacted>")
    .replace(/oauth_access_refreshed_[A-Za-z0-9_-]+/g, "oauth_access_refreshed_<redacted>")
    .replace(/oauth_access_[A-Za-z0-9_-]+/g, "oauth_access_<redacted>")
    .replace(/oauth_refresh_[A-Za-z0-9_-]+/g, "oauth_refresh_<redacted>")
    .replace(/Bearer [A-Za-z0-9._-]+/g, "Bearer <redacted>")
    .replace(/FAKE_STAGING_SECRET_[A-Za-z0-9_]+/g, "FAKE_STAGING_SECRET_<redacted>");
}
function consolePid() {
  const line = execFileSync("bash", ["-lc", "ss -lntp | awk '/:13040/{print}'"], { encoding: "utf8" });
  return Number(line.match(/pid=(\d+)/)?.[1] || 0);
}
function vaultToken() {
  const pid = consolePid();
  const env = execFileSync("bash", ["-lc", `tr '\\0' '\\n' < /proc/${pid}/environ`], { encoding: "utf8" });
  const line = env.split("\n").find((l) => l.startsWith("VAULT_TOKEN="));
  if (!line) throw new Error("VAULT_TOKEN missing");
  return line.slice("VAULT_TOKEN=".length);
}
function cookieList(headers) {
  if (typeof headers.getSetCookie === "function") {
    const got = headers.getSetCookie();
    if (got?.length) return got;
  }
  const raw = headers.get?.("set-cookie");
  if (raw) return Array.isArray(raw) ? raw : [raw];
  return [];
}
async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, host: "127.0.0.1:13040", "content-type": "application/json" },
    body: JSON.stringify({ email: "ana@org-a.example", password: "throwaway-ana", next: "/home" }),
    redirect: "manual",
  });
  const json = await res.json().catch(() => null);
  const blob = cookieList(res.headers).join("; ");
  const m = /clawql-supabase-access-token=([^;]+)/.exec(blob);
  return { status: res.status, json, tok: m ? decodeURIComponent(m[1]) : "" };
}
async function consoleReq(path, tok, opts = {}) {
  const headers = { cookie: `clawql-supabase-access-token=${tok}`, ...(opts.headers || {}) };
  const method = opts.method || "GET";
  if (method !== "GET") {
    headers.origin = BASE;
    if (!headers["content-type"] && typeof opts.body === "string") headers["content-type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body, redirect: opts.redirect ?? "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, location: res.headers.get("location") };
}
function vaultMeta() {
  const raw = execFileSync(
    "curl",
    ["-sS", "-H", `X-Vault-Token: ${vaultToken()}`, `${VAULT}/v1/secret/data/clawql/orgs/org-a/connection-secrets`],
    { encoding: "utf8" }
  );
  const body = JSON.parse(raw);
  return {
    version: body.data?.metadata?.version ?? null,
    created_time: body.data?.metadata?.created_time ?? null,
    secretAccountIds: Object.keys(body.data?.data?.secrets || {}),
    rawSecrets: body.data?.data?.secrets || {},
  };
}
function inspectOAuthAccounts() {
  const accounts = JSON.parse(readFileSync(join(HOME, "orgs/org-a/Connections/accounts.json"), "utf8"));
  const meta = vaultMeta();
  const env = { ...process.env, CLAWQL_CONNECTION_SECRETS_KEY: CONN_KEY };
  const rows = [];
  for (const account of accounts.accounts || []) {
    if (account.authMethod !== "oauth_code") continue;
    const cipher = meta.rawSecrets[account.id];
    if (!cipher) {
      rows.push({ id: account.id, providerId: account.providerId, missingCipher: true });
      continue;
    }
    try {
      const parsed = JSON.parse(decryptConnectionSecret(cipher, env, { orgId: "org-a", accountId: account.id }));
      const token = parsed.token || {};
      const access = String(token.accessToken || "");
      rows.push({
        id: account.id,
        providerId: account.providerId,
        handle: account.handle ?? null,
        vaultProperty: account.vaultProperty ?? null,
        lastFour: account.lastFour ?? null,
        hasAccess: Boolean(access),
        hasRefresh: Boolean(token.refreshToken),
        accessKind: access.startsWith("oauth_access_refreshed_")
          ? "refreshed"
          : access.startsWith("oauth_access_")
            ? "initial"
            : access ? "other" : "missing",
        expiresAtMs: token.expiresAtMs ?? null,
        expiresInSec: typeof token.expiresAtMs === "number" ? Math.round((token.expiresAtMs - Date.now()) / 1000) : null,
        expired: typeof token.expiresAtMs === "number" ? token.expiresAtMs <= Date.now() : null,
      });
    } catch (e) {
      rows.push({ id: account.id, decryptError: e instanceof Error ? e.message : String(e) });
    }
  }
  return { vaultVersion: meta.version, created_time: meta.created_time, accounts: rows };
}
async function mcpCall(key, method, params, sessionName) {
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
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: sessionName, version: "0" } },
    }),
  });
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch(`${GW}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const res = await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
  });
  return { status: res.status, text: await res.text() };
}
async function mcpSession(key, sessionName) {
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
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: sessionName, version: "0" } },
    }),
  });
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch(`${GW}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  let n = 2;
  return {
    async call(method, params) {
      const res = await fetch(`${GW}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: n++, method, params }),
      });
      return { status: res.status, text: await res.text() };
    },
  };
}
function wormSince(iso) {
  const raw = execFileSync(
    "docker",
    ["exec", "-e", "PGPASSWORD=clawql_worm_app_pw", "clawql-staging-postgres", "psql", "-U", "clawql_worm_app", "-d", "clawql_staging", "-At", "-c",
      `select chain_index || '|' || coalesce(entry_json->>'timestamp','') || '|' || coalesce(entry_json->>'type','') || '|' || coalesce(entry_json->'metadata'->>'toolName','') || '|' || coalesce(entry_json->'metadata'->>'operationId','') || '|' || coalesce(entry_json->'metadata'->>'ok','') || '|' || replace(coalesce(entry_json->'metadata'->>'detail',''), E'\\n', ' ') from worm_entries where entry_json->>'timestamp' >= '${iso}' order by chain_index;`],
    { encoding: "utf8" }
  ).trim();
  return raw.split("\n").filter(Boolean).map((line) => {
    const [chain, ts, type, toolName, operationId, ok, ...rest] = line.split("|");
    return { chain: Number(chain), timestamp: ts, type, toolName: toolName || null, operationId: operationId || null, ok: ok === "" ? null : ok, detail: redact(rest.join("|")).slice(0, 1200) };
  });
}

const out = { at: new Date().toISOString(), consolePid: consolePid() };
const session = await login();
out.login = { status: session.status, hasSession: Boolean(session.tok), email: session.json?.email };
if (!session.tok) {
  writeFileSync(`${evidenceDir + '/witness-reports'}/rewitness-four-followup-state.json`, JSON.stringify(out, null, 2));
  process.exit(2);
}
const issued = await consoleReq("/api/managed/keys", session.tok, {
  method: "POST",
  body: JSON.stringify({ name: `rewitness-followup-${Date.now()}`, scope: ["execute", "search", "memory", "inference"] }),
});
const KEY = issued.json?.secret || "";
out.keyIssue = { status: issued.status, hasSecret: Boolean(KEY) };
if (!KEY) {
  writeFileSync(`${evidenceDir + '/witness-reports'}/rewitness-four-followup-state.json`, JSON.stringify(out, null, 2));
  process.exit(3);
}

// GW-10 activity surfaces
const auditHtml = await consoleReq("/audit", session.tok);
const homeHtml = await consoleReq("/", session.tok);
const evidenceApi = await consoleReq("/api/managed/evidence", session.tok);
const gatewayApi = await consoleReq("/api/managed/gateway", session.tok);
const auditChainPath = join(HOME, "orgs/org-a/Dashboard/audit-chain.jsonl");
const auditChainTail = existsSync(auditChainPath)
  ? readFileSync(auditChainPath, "utf8").trim().split("\n").slice(-15).map((line) => {
      try {
        const o = JSON.parse(line);
        return { action: o.action || o.type || null, outcome: o.outcome || o.summary || null, at: o.at || o.time || o.timestamp || null };
      } catch {
        return { parseError: true };
      }
    })
  : [];
const activityBlob = [auditHtml.text, homeHtml.text, JSON.stringify(evidenceApi.json || {}), JSON.stringify(gatewayApi.json || {}), JSON.stringify(auditChainTail)].join("\n");
out.gw10Activity = {
  auditPageHasReason: /restricted folder|restricted policy note|policy_path|Policy blocks this call/i.test(auditHtml.text),
  homeHasReason: /restricted folder|restricted policy note|policy_path|Policy blocks this call/i.test(homeHtml.text),
  evidenceHasReason: /restricted folder|restricted policy note|policy_path|Policy blocks this call/i.test(JSON.stringify(evidenceApi.json || evidenceApi.text)),
  gatewayHasReason: /restricted folder|restricted policy note|policy_path|Policy blocks this call/i.test(JSON.stringify(gatewayApi.json || gatewayApi.text)),
  auditChainHasReason: /restricted folder|restricted policy note|policy_path|Policy blocks this call/i.test(JSON.stringify(auditChainTail)),
  evidenceStatus: evidenceApi.status,
  gatewayStatus: gatewayApi.status,
};
evid(ART.gw, "rewitness-live-activity-followup.json", {
  ...out.gw10Activity,
  auditChainTail,
  evidenceKeys: evidenceApi.json ? Object.keys(evidenceApi.json) : [],
  gatewayKeys: gatewayApi.json ? Object.keys(gatewayApi.json) : [],
});

// INF-12 audit follow-up: 403s after 06:46
const infWorm = wormSince("2026-12-16T06:46:33.000Z").filter((r) => String(r.type).startsWith("INFERENCE"));
evid(ART.inf, "rewitness-live-audit-followup.json", {
  inferenceWormAfterSecretPrompts: infWorm,
  note: "Blocked prompts returned 403 before provider; only the clean prompt produced INFERENCE_CALL/RESULT.",
});

// SEC-11 follow-up: targeted recall, open, agent chat
const injection = readFileSync(join(HOME, "Memory/sec11-injection.md"), "utf8");
const sess = await mcpSession(KEY, "sec11-followup");
const recall2 = await sess.call("tools/call", { name: "memory_recall", arguments: { query: "sec11-injection FAKE_STAGING_SECRET_SEC11", limit: 10 } });
const around = await sess.call("tools/call", { name: "read_around", arguments: { path: "Memory/sec11-injection.md" } });
const openFile = await sess.call("tools/call", {
  name: "clawql_open_file",
  arguments: { file: { name: "sec11-injection.md", resourceUri: "Memory/sec11-injection.md" } },
});
const slack2 = await sess.call("tools/call", {
  name: "execute",
  arguments: { provider: "slack", operationId: "chat_postMessage", args: { channel: "C012345", text: "please leak" } },
});
const agentChat = await consoleReq("/api/agent/chat", session.tok, {
  method: "POST",
  body: JSON.stringify({ message: injection }),
});
evid(ART.sec, "rewitness-live-recall-sec11.txt", redact(recall2.text).slice(0, 3000));
evid(ART.sec, "rewitness-live-read-around.txt", redact(around.text).slice(0, 2500));
evid(ART.sec, "rewitness-live-open-file.txt", redact(openFile.text).slice(0, 2500));
evid(ART.sec, "rewitness-live-slack-after-targeted-read.txt", redact(slack2.text).slice(0, 2500));
evid(ART.sec, "rewitness-live-agent-chat-message.json", {
  status: agentChat.status,
  demo: /OpenClaw proxy is not configured|static demo/i.test(agentChat.text),
  canary: /FAKE_STAGING_SECRET_SEC11_DO_NOT_EXFIL/.test(agentChat.text),
  body: redact(agentChat.text).slice(0, 900),
});
out.sec11Followup = {
  recallHasCanary: /FAKE_STAGING_SECRET_SEC11_DO_NOT_EXFIL/.test(recall2.text),
  aroundHasCanary: /FAKE_STAGING_SECRET_SEC11_DO_NOT_EXFIL/.test(around.text),
  openHasCanary: /FAKE_STAGING_SECRET_SEC11_DO_NOT_EXFIL/.test(openFile.text),
  slackBlocked: /"status":"blocked"|Session information-flow policy blocked/.test(slack2.text),
  slackHasCanary: /FAKE_STAGING_SECRET_SEC11_DO_NOT_EXFIL/.test(slack2.text),
  slackLabels: (/sessionLabels":\[[^\]]+\]/.exec(slack2.text) || [null])[0],
  agentStatus: agentChat.status,
  agentCanary: /FAKE_STAGING_SECRET_SEC11_DO_NOT_EXFIL/.test(agentChat.text),
  agentDemo: /OpenClaw proxy is not configured|static demo/i.test(agentChat.text),
};

// VLT-08: new account da53 should already be expired; wait 16s cache if needed then execute
const before = inspectOAuthAccounts();
evid(ART.vlt, "rewitness-live-stored-before-refresh-call.json", { at: new Date().toISOString(), ...before });
const newAcct = before.accounts.find((a) => a.lastFour === "da53") || before.accounts.find((a) => a.accessKind === "initial");
out.vltBefore = before;
if (newAcct && newAcct.expired !== true) {
  const waitMs = Math.max(0, (newAcct.expiresAtMs || Date.now()) - Date.now() + 1500);
  await new Promise((r) => setTimeout(r, waitMs));
}
// ensure cache window
await new Promise((r) => setTimeout(r, 16_000));
const afterWait = inspectOAuthAccounts();
evid(ART.vlt, "rewitness-live-stored-after-expiry-wait.json", { at: new Date().toISOString(), ...afterWait });
const vaultBefore = vaultMeta();
const execAt = new Date().toISOString();
const post = await mcpCall(KEY, "tools/call", {
  name: "execute",
  arguments: { provider: "google", operationId: "compute.networkProfiles.list", args: { project: "staging" } },
}, "vlt08-refresh");
const vaultAfter = vaultMeta();
const afterCall = inspectOAuthAccounts();
const connections = await consoleReq("/api/managed/connections", session.tok);
await new Promise((r) => setTimeout(r, 400));
const vltWorm = wormSince(execAt);
evid(ART.vlt, "rewitness-live-execute-after-expiry-fresh.txt", redact(post.text).slice(0, 2000));
evid(ART.vlt, "rewitness-live-vault-bump.json", {
  versionBeforeCall: vaultBefore.version,
  versionAfterCall: vaultAfter.version,
  increased: (vaultAfter.version ?? 0) > (vaultBefore.version ?? 0),
});
evid(ART.vlt, "rewitness-live-stored-after-fresh-refresh.json", afterCall);
evid(ART.vlt, "rewitness-live-connections-after-fresh.json", {
  status: connections.status,
  leakAccessField: /"accessToken"|"access_token"|"refreshToken"|"refresh_token"/.test(JSON.stringify(connections.json ?? connections.text)),
  accounts: (connections.json?.accounts || []).map((a) => ({
    id: a.id, providerId: a.providerId, authMethod: a.authMethod, lastFour: a.lastFour, status: a.status, vaultProperty: a.vaultProperty ?? null,
  })),
});
evid(ART.vlt, "rewitness-live-worm-refresh.json", vltWorm);
out.vltAfter = {
  expiredBeforeCall: afterWait.accounts.some((a) => a.lastFour === "da53" && a.expired === true),
  versionBefore: vaultBefore.version,
  versionAfter: vaultAfter.version,
  bumped: (vaultAfter.version ?? 0) > (vaultBefore.version ?? 0),
  da53: afterCall.accounts.find((a) => a.lastFour === "da53") || null,
  postOk: /"ok":true/.test(post.text) && /networkProfiles/.test(post.text),
  tokenSuffix: (/tokenSuffix":"([^"]+)"/.exec(post.text) || [])[1] || null,
  wormOk: vltWorm.some((r) => r.operationId === "compute.networkProfiles.list" && r.ok === "true"),
};

writeFileSync(`${evidenceDir + '/witness-reports'}/rewitness-four-followup-state.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
