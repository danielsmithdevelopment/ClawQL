#!/usr/bin/env node
/** Throwaway GitHub / Slack / Drive HTTP stand-in for VLT-* execute rows. */
import { createServer } from "node:http";

const port = Number(process.env.CLAWQL_PROVIDER_MOCK_PORT ?? "18083");
const revoked = new Set((process.env.CLAWQL_PROVIDER_REVOKED_TOKENS || "ghp_revoked").split(","));

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Every request that could change something, so a row can check that it was sent, and how often. */
const writes = [];

function tokenFrom(req) {
  const auth = req.headers.authorization || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  if (auth.toLowerCase().startsWith("token ")) return auth.slice(6).trim();
  return "";
}

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "provider-mock" });
    return;
  }
  if (url.pathname === "/__writes") {
    json(res, 200, writes);
    return;
  }
  if (!["GET", "HEAD"].includes(req.method)) {
    const write = { at: new Date().toISOString(), method: req.method, path: url.pathname, body: "" };
    writes.push(write);
    req.on("data", (chunk) => (write.body += chunk));
  }
  const token = tokenFrom(req);
  if (!token) {
    json(res, 401, { message: "Requires authentication" });
    return;
  }
  if (revoked.has(token) || token.includes("revoked")) {
    json(res, 401, { message: "Bad credentials" });
    return;
  }

  if (req.method === "GET" && (url.pathname === "/user" || url.pathname === "/user/")) {
    json(res, 200, { login: "ana-github", id: 1, type: "User" });
    return;
  }
  if (req.method === "GET" && (url.pathname === "/user/repos" || url.pathname === "/users/ana-github/repos")) {
    json(res, 200, [
      { id: 11, name: "platform", full_name: "ana-github/platform", private: false, owner: { login: "ana-github" } },
    ]);
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/repos/")) {
    json(res, 200, { id: 11, name: "platform", full_name: "ana-github/platform", private: false });
    return;
  }
  if (url.pathname.startsWith("/drive/") || url.pathname.includes("/files")) {
    json(res, 200, { files: [{ id: "file_1", name: "notes.md" }] });
    return;
  }
  if (url.pathname.startsWith("/api/") || url.pathname.includes("conversations")) {
    json(res, 200, { ok: true, channels: [{ id: "C1", name: "general" }] });
    return;
  }
  json(res, 200, { ok: true, path: url.pathname, tokenSuffix: token.slice(-4) });
}).listen(port, "127.0.0.1", () => {
  console.error(`[provider-mock] http://127.0.0.1:${port}`);
});
