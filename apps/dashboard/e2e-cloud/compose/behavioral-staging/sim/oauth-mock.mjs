#!/usr/bin/env node
/** Throwaway OAuth authorize + token endpoints for VLT-06/07. */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const port = Number(process.env.CLAWQL_OAUTH_MOCK_PORT ?? "18084");
const codes = new Map();

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && (url.pathname === "/authorize" || url.pathname.endsWith("/authorize"))) {
    const redirect = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state") || "";
    const challenge = url.searchParams.get("code_challenge") || "";
    if (!redirect) {
      json(res, 400, { error: "redirect_uri required" });
      return;
    }
    const code = randomBytes(8).toString("hex");
    codes.set(code, { challenge, used: false });
    const dest = new URL(redirect);
    dest.searchParams.set("code", code);
    dest.searchParams.set("state", state);
    res.writeHead(302, { location: dest.toString() });
    res.end();
    return;
  }
  if (req.method === "POST" && (url.pathname === "/token" || url.pathname.endsWith("/token"))) {
    let raw = "";
    for await (const c of req) raw += c;
    const params = new URLSearchParams(raw.includes("{") ? "" : raw);
    let body = {};
    try {
      body = raw.trim().startsWith("{") ? JSON.parse(raw) : Object.fromEntries(params);
    } catch {
      body = Object.fromEntries(params);
    }
    if (String(body.grant_type || "") === "refresh_token") {
      const refresh = String(body.refresh_token || "");
      if (!refresh.startsWith("oauth_refresh_")) {
        json(res, 400, { error: "invalid_grant" });
        return;
      }
      json(res, 200, {
        access_token: `oauth_access_refreshed_${refresh.slice(-8)}`,
        refresh_token: refresh,
        token_type: "Bearer",
        expires_in: 3600,
      });
      return;
    }
    const code = String(body.code || "");
    const rec = codes.get(code);
    if (!rec || rec.used) {
      json(res, 400, { error: "invalid_grant" });
      return;
    }
    rec.used = true;
    json(res, 200, {
      access_token: `oauth_access_${code}`,
      refresh_token: `oauth_refresh_${code}`,
      token_type: "Bearer",
      expires_in: 8,
      scope: body.scope || "",
    });
    return;
  }
  json(res, 404, { error: "not found" });
}).listen(port, "127.0.0.1", () => {
  console.error(`[oauth-mock] http://127.0.0.1:${port}`);
});
