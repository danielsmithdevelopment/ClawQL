#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
import { listenerPid, serviceEnv } from "../../matrix-lib.mjs";
/**
 * VLT-08 live witness. No git, no run-results.json.
 * Evidence is redacted: no access tokens, refresh tokens, Vault tokens, or client secrets.
 */
import { mkdirSync, writeFileSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
const { decryptConnectionSecret } = await import(pathToFileURL(join(repoRoot, "packages/clawql-auth/dist/index.js")).href);

const BASE = "http://localhost:13040";
const GW = "http://127.0.0.1:18080";
const VAULT = "http://127.0.0.1:18200";
const OAUTH = "http://127.0.0.1:18084";
const EVID = `${evidenceDir}/VLT/VLT-08`;
const HOME = `${runtimeDir}/clawql-home`;
let KEY = "";
const CONN_KEY = readFileSync(`${runtimeDir}/conn.key`, "utf8").trim();
mkdirSync(EVID, { recursive: true });
mkdirSync(`${evidenceDir}/witness-reports/vlt08`, { recursive: true });

function evid(name, body) {
  const p = join(EVID, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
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
    headers: {
      origin: BASE,
      host: "localhost:13040",
      "content-type": "application/json",
    },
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
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body,
    redirect: opts.redirect ?? "manual",
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* */
  }
  return { status: res.status, text, json, location: res.headers.get("location") };
}

async function vaultMeta() {
  const res = await fetch(`${VAULT}/v1/secret/data/clawql/orgs/org-a/connection-secrets`, {
    headers: { "x-vault-token": process.env.VAULT_TOKEN?.trim() || "behavioral-staging-root" },
  });
  const body = await res.json();
  return {
    version: body.data?.metadata?.version ?? null,
    created_time: body.data?.metadata?.created_time ?? null,
    destroyed: body.data?.metadata?.destroyed ?? null,
    secretAccountIds: Object.keys(body.data?.data?.secrets || {}),
    rawSecrets: body.data?.data?.secrets || {},
  };
}

async function inspectOAuthAccounts() {
  const accounts = JSON.parse(readFileSync(join(HOME, "orgs/org-a/Connections/accounts.json"), "utf8"));
  const meta = await vaultMeta();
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
      const plaintext = decryptConnectionSecret(cipher, env, { orgId: "org-a", accountId: account.id });
      const parsed = JSON.parse(plaintext);
      const token = parsed.token || {};
      const access = String(token.accessToken || "");
      const refresh = String(token.refreshToken || "");
      rows.push({
        id: account.id,
        providerId: account.providerId,
        vaultProperty: account.vaultProperty ?? null,
        status: account.status,
        lastFour: account.lastFour ?? null,
        hasAccess: Boolean(access),
        hasRefresh: Boolean(refresh),
        accessKind: access.startsWith("oauth_access_refreshed_")
          ? "refreshed"
          : access.startsWith("oauth_access_")
            ? "initial"
            : access
              ? "other"
              : "missing",
        refreshKind: refresh.startsWith("oauth_refresh_") ? "oauth_refresh" : refresh ? "other" : "missing",
        expiresAtMs: token.expiresAtMs ?? null,
        expiresInSec: typeof token.expiresAtMs === "number" ? Math.round((token.expiresAtMs - Date.now()) / 1000) : null,
        expired: typeof token.expiresAtMs === "number" ? token.expiresAtMs <= Date.now() : null,
        tokenKeys: Object.keys(token).sort(),
      });
    } catch (e) {
      rows.push({ id: account.id, providerId: account.providerId, decryptError: e instanceof Error ? e.message : String(e) });
    }
  }
  return { vaultVersion: meta.version, accounts: rows };
}

async function mcp(method, params) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${KEY}`,
  };
  const init = await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "vlt08", version: "0" } },
    }),
  });
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  const res = await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
  });
  return { status: res.status, text: await res.text() };
}

function redactMcp(text) {
  return text
    .replace(/oauth_access_refreshed_[A-Za-z0-9_-]+/g, "oauth_access_refreshed_<redacted>")
    .replace(/oauth_access_[A-Za-z0-9_-]+/g, "oauth_access_<redacted>")
    .replace(/oauth_refresh_[A-Za-z0-9_-]+/g, "oauth_refresh_<redacted>")
    .replace(/Bearer [A-Za-z0-9._-]+/g, "Bearer <redacted>");
}

function browserSecretLeak(payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return {
    hasAccessTokenField: /"accessToken"|"access_token"|"refreshToken"|"refresh_token"/.test(text),
    hasMockAccess: /oauth_access_/.test(text),
    hasMockRefresh: /oauth_refresh_/.test(text),
    hasSecretField: /"secret"\s*:/.test(text),
    lastFourOnly: /"lastFour"/.test(text),
  };
}

function processNotes() {
  const src = `${repoRoot}/src/provider-vault/org-connection-secrets.ts`;
  const dist = `${repoRoot}/dist/provider-vault/org-connection-secrets.js`;
  const gatewayPid = listenerPid(18080);
  const names = Object.keys(serviceEnv(gatewayPid));
  return {
    now: new Date().toISOString(),
    sourceMtime: statSync(src).mtime.toISOString(),
    distMtime: statSync(dist).mtime.toISOString(),
    sourceNewerThanDist: statSync(src).mtimeMs > statSync(dist).mtimeMs,
    distHasRefresh: readFileSync(dist, "utf8").includes("refreshOAuthAccessToken"),
    gatewayPid,
    gatewayHasGoogleTokenUrl: names.includes("CLAWQL_OAUTH_GOOGLE_TOKEN_URL"),
    gatewayHasSlackTokenUrl: names.includes("CLAWQL_OAUTH_SLACK_TOKEN_URL"),
    consoleHasGoogleTokenUrl: "CLAWQL_OAUTH_GOOGLE_TOKEN_URL" in serviceEnv(listenerPid(13040)),
    generation: existsSync(join(HOME, "orgs/org-a/vault/connection-secrets.generation"))
      ? readFileSync(join(HOME, "orgs/org-a/vault/connection-secrets.generation"), "utf8").trim()
      : null,
  };
}

const evidence = [];
evidence.push(evid("process-notes.json", processNotes()));

const mockHealth = await fetch(`${OAUTH}/healthz`).then(async (r) => ({ status: r.status, json: await r.json() }));
const mockProbe = await fetch(`${OAUTH}/token`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: "grant_type=refresh_token&refresh_token=oauth_refresh_probe1234",
}).then(async (r) => {
  const json = await r.json();
  return {
    status: r.status,
    hasAccess: Boolean(json.access_token),
    hasRefresh: Boolean(json.refresh_token),
    expires_in: json.expires_in,
    accessKind: String(json.access_token || "").startsWith("oauth_access_refreshed_") ? "refreshed" : "other",
  };
});
evidence.push(evid("oauth-mock.json", { health: mockHealth, refreshProbe: mockProbe, sourceExpiresInInitial: 8, sourceExpiresInRefresh: 3600 }));

const session = await login();
evidence.push(evid("login.json", { status: session.status, userId: session.json?.userId, email: session.json?.email, hasSession: Boolean(session.tok) }));
if (!session.tok) {
  writeFileSync(`${evidenceDir + '/witness-reports'}/vlt08/witness-state.json`, JSON.stringify({ fail: "login", session }, null, 2));
  process.exit(2);
}

const issuedKey = await consoleReq("/api/managed/keys", session.tok, {
  method: "POST",
  body: JSON.stringify({ name: `vlt08-${Date.now()}`, scope: ["execute", "search", "memory"] }),
});
KEY = issuedKey.json?.secret || "";
if (!KEY) throw new Error(`could not issue a gateway key: ${issuedKey.status}`);

const catalog = await consoleReq("/api/managed/connections?view=catalog", session.tok);
const catalogOauth = (catalog.json?.catalog || [])
  .filter((e) => (e.authMethods || []).includes("oauth_code"))
  .map((e) => ({ id: e.id, vaultProperty: e.vaultProperty ?? null, defaultAuthMethod: e.defaultAuthMethod }));
evidence.push(evid("catalog-oauth.json", { status: catalog.status, oauthProviders: catalogOauth }));

const beforeList = await consoleReq("/api/managed/connections", session.tok);
const existingOauth = ((beforeList.json?.accounts || beforeList.json?.connections || []) ).filter?.(() => true);
evidence.push(
  evid("connections-before.json", {
    status: beforeList.status,
    leak: browserSecretLeak(beforeList.json ?? beforeList.text),
    keys: beforeList.json ? Object.keys(beforeList.json) : [],
    accountSummary: (beforeList.json?.accounts || []).map((a) => ({
      id: a.id,
      providerId: a.providerId,
      authMethod: a.authMethod,
      lastFour: a.lastFour,
      status: a.status,
    })),
  })
);

const vaultBefore = await vaultMeta();
evidence.push(evid("vault-before.json", { version: vaultBefore.version, created_time: vaultBefore.created_time, accountIds: vaultBefore.secretAccountIds }));

const candidates = catalogOauth.map((e) => e.id);
if (candidates.length === 0) {
  console.log("No hosted provider offers an OAuth connect flow. VLT-08 is scored by rewitness-four-live.mjs.");
  process.exit(0);
}
const startAttempts = [];
let chosen = null;
for (const providerId of candidates) {
  const start = await consoleReq("/api/managed/connections", session.tok, {
    method: "POST",
    body: JSON.stringify({ action: "oauth_start", providerId, ownership: "org", handle: `vlt08-${providerId}` }),
  });
  startAttempts.push({
    providerId,
    status: start.status,
    hasAuthorizationUrl: Boolean(start.json?.authorizationUrl || start.json?.authorizeUrl),
    error: start.json?.error || start.json?.code || null,
    leak: browserSecretLeak(start.json ?? start.text),
  });
  if (start.status === 200 && (start.json?.authorizationUrl || start.json?.authorizeUrl)) {
    chosen = { providerId, start };
    break;
  }
}
evidence.push(evid("oauth-start.json", { attempts: startAttempts }));

if (!chosen) {
  writeFileSync(`${evidenceDir + '/witness-reports'}/vlt08/witness-state.json`, JSON.stringify({ fail: "oauth_start", startAttempts }, null, 2));
  process.exit(3);
}

const authUrl = chosen.start.json.authorizationUrl || chosen.start.json.authorizeUrl;
const authRes = await fetch(authUrl, { redirect: "manual" });
const loc = authRes.headers.get("location");
const locUrl = loc ? new URL(loc, BASE) : null;
const code = locUrl?.searchParams.get("code") || "";
const state = locUrl?.searchParams.get("state") || "";
evidence.push(
  evid("oauth-authorize.json", {
    providerId: chosen.providerId,
    authorizeStatus: authRes.status,
    redirectedToCallback: Boolean(loc && loc.includes("/api/managed/connections/oauth/callback")),
    hasCode: Boolean(code),
    hasState: Boolean(state),
  })
);

const callbackPath = locUrl ? `${locUrl.pathname}${locUrl.search}` : "";
const cb = await consoleReq(callbackPath, session.tok);
evidence.push(
  evid("oauth-callback.json", {
    status: cb.status,
    location: cb.location,
    connected: Boolean(cb.location && cb.location.includes("oauth=connected")),
    leak: browserSecretLeak(cb.text),
  })
);

const afterList = await consoleReq("/api/managed/connections", session.tok);
const afterAccounts = afterList.json?.accounts || [];
evidence.push(
  evid("connections-after-connect.json", {
    status: afterList.status,
    leak: browserSecretLeak(afterList.json ?? afterList.text),
    accounts: afterAccounts.map((a) => ({
      id: a.id,
      providerId: a.providerId,
      authMethod: a.authMethod,
      lastFour: a.lastFour,
      status: a.status,
      keys: Object.keys(a),
    })),
  })
);

const storedAfterConnect = await inspectOAuthAccounts();
evidence.push(evid("stored-token-after-connect.json", storedAfterConnect));
const vaultAfterConnect = await vaultMeta();
evidence.push(evid("vault-after-connect.json", { version: vaultAfterConnect.version, accountIds: vaultAfterConnect.secretAccountIds }));

const connected = storedAfterConnect.accounts.find((a) => a.hasRefresh && a.hasAccess);
const executeProvider =
  connected?.providerId === "slack_user" || connected?.providerId === "slack"
    ? "slack"
    : connected?.providerId === "google"
      ? "google"
      : "slack";
const executeOp =
  executeProvider === "slack"
    ? { provider: "slack", operationId: "conversations_list", args: {} }
    : { provider: "google", operationId: "drive.files.list", args: {} };

const pre = await mcp("tools/call", { name: "execute", arguments: executeOp });
evidence.push(
  evid("execute-before-expiry.json", {
    at: new Date().toISOString(),
    provider: executeOp.provider,
    operationId: executeOp.operationId,
    status: pre.status,
    leak: browserSecretLeak(pre.text),
    text: redactMcp(pre.text).slice(0, 2000),
  })
);

const storedBeforeWait = await inspectOAuthAccounts();
const expiresAt = connected?.expiresAtMs ?? storedBeforeWait.accounts[0]?.expiresAtMs ?? Date.now() + 8000;
const waitUntil = Math.max(expiresAt + 1500, Date.now() + 1000);
const cacheWaitUntil = Date.now() + 16_000;
const sleepMs = Math.max(0, Math.max(waitUntil, cacheWaitUntil) - Date.now());
evidence.push(
  evid("wait.json", {
    expiresAtMs: expiresAt,
    expiresAtIso: new Date(expiresAt).toISOString(),
    sleepMs,
    reason: "wait past mock access-token expiry and gateway 15s secret cache",
  })
);
await new Promise((r) => setTimeout(r, sleepMs));

const storedAfterWait = await inspectOAuthAccounts();
evidence.push(evid("stored-token-after-wait.json", { at: new Date().toISOString(), ...storedAfterWait }));

const vaultBeforeRefreshCall = await vaultMeta();
const post = await mcp("tools/call", { name: "execute", arguments: executeOp });
const vaultAfterRefreshCall = await vaultMeta();
const storedAfterCall = await inspectOAuthAccounts();
const afterCallList = await consoleReq("/api/managed/connections", session.tok);

evidence.push(
  evid("execute-after-expiry.json", {
    at: new Date().toISOString(),
    provider: executeOp.provider,
    operationId: executeOp.operationId,
    status: post.status,
    leak: browserSecretLeak(post.text),
    text: redactMcp(post.text).slice(0, 2000),
    tokenWasExpiredBeforeCall: storedAfterWait.accounts.some((a) => a.expired === true),
  })
);
evidence.push(
  evid("vault-after-refresh-call.json", {
    versionBeforeCall: vaultBeforeRefreshCall.version,
    versionAfterCall: vaultAfterRefreshCall.version,
    increased: (vaultAfterRefreshCall.version ?? 0) > (vaultBeforeRefreshCall.version ?? 0),
    versionAfterConnect: vaultAfterConnect.version,
  })
);
evidence.push(evid("stored-token-after-refresh-call.json", storedAfterCall));
evidence.push(
  evid("connections-after-refresh.json", {
    status: afterCallList.status,
    leak: browserSecretLeak(afterCallList.json ?? afterCallList.text),
    accounts: (afterCallList.json?.accounts || []).map((a) => ({
      id: a.id,
      providerId: a.providerId,
      authMethod: a.authMethod,
      lastFour: a.lastFour,
      status: a.status,
      keys: Object.keys(a),
    })),
  })
);

const generationAfter = existsSync(join(HOME, "orgs/org-a/vault/connection-secrets.generation"))
  ? readFileSync(join(HOME, "orgs/org-a/vault/connection-secrets.generation"), "utf8").trim()
  : null;
evidence.push(evid("generation-after.json", { generationAfter }));

writeFileSync(
  `${evidenceDir + '/witness-reports'}/vlt08/witness-state.json`,
  JSON.stringify(
    {
      evidence,
      chosen: chosen.providerId,
      callbackConnected: Boolean(cb.location && cb.location.includes("oauth=connected")),
      storedAfterConnect,
      storedAfterWait,
      storedAfterCall,
      vaultAfterConnect: vaultAfterConnect.version,
      vaultBeforeRefreshCall: vaultBeforeRefreshCall.version,
      vaultAfterRefreshCall: vaultAfterRefreshCall.version,
      preStatus: pre.status,
      postStatus: post.status,
      postOk: post.status === 200 && !/error|Unknown operationId|Requires authentication|CAPABILITY_WRITE_INTERCEPTED/i.test(post.text),
      leakAfter:
        browserSecretLeak(afterCallList.json ?? afterCallList.text).hasMockAccess ||
        browserSecretLeak(afterCallList.json ?? afterCallList.text).hasAccessTokenField,
      processNotes: processNotes(),
    },
    null,
    2
  )
);
console.log("witness complete");
