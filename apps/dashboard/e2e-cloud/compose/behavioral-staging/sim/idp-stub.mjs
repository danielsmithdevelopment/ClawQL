#!/usr/bin/env node
/**
 * Throwaway Supabase-shaped IdP for Launch AUTH rows.
 * GET /auth/v1/user, password, refresh, magic-link, recovery, password update, logout.
 */
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const port = Number(process.env.CLAWQL_STAGING_STUB_PORT ?? "54321");
const usersByEmail = new Map();
const tokenIndex = new Map();
const magic = new Map();
const recovery = new Map();
const failures = new Map();
const revoked = new Set();
const mailbox = [];

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function mintJwt(user, tokenId) {
  const now = Math.floor(Date.now() / 1000);
  const secret = process.env.CLAWQL_SUPABASE_JWT_SECRET?.trim() || "staging-jwt-secret-throwaway";
  const issuer = process.env.CLAWQL_SUPABASE_JWT_ISSUER?.trim() || "http://127.0.0.1:54321/auth/v1";
  const payload = {
    sub: user.id,
    email: user.email,
    role: "authenticated",
    aud: "authenticated",
    iss: issuer,
    iat: now,
    exp: now + 3600,
    auth_time: now,
    token_id: tokenId,
    session_id: `sess_${tokenId}_${now}_${randomBytes(4).toString("hex")}`,
  };
  const header = b64url({ alg: "HS256", typ: "JWT" });
  const body = b64url(payload);
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  const jwt = `${header}.${body}.${sig}`;
  tokenIndex.set(jwt, user);
  tokenIndex.set(tokenId, user);
  return jwt;
}

function addUser(tokenId, user, password) {
  const confirmed = {
    ...user,
    email_confirmed_at: user.email_confirmed_at || "2026-01-01T00:00:00.000Z",
  };
  usersByEmail.set(confirmed.email.toLowerCase(), { user: confirmed, password, tokenId });
  tokenIndex.set(tokenId, confirmed);
}

addUser(
  "tok-ana",
  {
    id: "user_ana",
    email: "ana@org-a.example",
    app_metadata: {
      role: "Org admin",
      org_id: "org-a",
      org_name: "Org A",
      plan_label: "Team plan",
    },
    user_metadata: { full_name: "Ana" },
  },
  "throwaway-ana"
);
addUser(
  "tok-max",
  {
    id: "user_max",
    email: "max@org-a.example",
    app_metadata: { role: "Member", org_id: "org-a", org_name: "Org A", plan_label: "Team plan" },
    user_metadata: { full_name: "Max" },
  },
  "throwaway-max"
);
addUser(
  "tok-bo",
  {
    id: "user_bo",
    email: "bo@org-b.example",
    app_metadata: {
      role: "Org admin",
      org_id: "org-b",
      org_name: "Org B",
      plan_label: "Team plan",
    },
    user_metadata: { full_name: "Bo" },
  },
  "throwaway-bo"
);
addUser(
  "tok-noorg",
  {
    id: "user_noorg",
    email: "lonely@example.test",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "No Org User" },
  },
  "throwaway-noorg"
);
addUser(
  "tok-hire",
  {
    id: "user_hire",
    email: "newhire@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "New Hire" },
  },
  "throwaway-hire"
);
addUser(
  "tok-wrong",
  {
    id: "user_wrong",
    email: "other@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "Wrong Email" },
  },
  "throwaway-wrong"
);
addUser(
  "tok-ops03",
  {
    id: "user_ops03",
    email: "ops03@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "Ops Origin" },
  },
  "throwaway-ops03"
);
addUser(
  "tok-accept",
  {
    id: "user_accept",
    email: "accept-me@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "Accept Me" },
  },
  "throwaway-accept"
);
addUser(
  "tok-fresh",
  {
    id: "user_fresh",
    email: "fresh-accept@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "Fresh Accept" },
  },
  "throwaway-fresh"
);

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

function userFromBearer(bearer) {
  if (!bearer || revoked.has(bearer)) return undefined;
  if (tokenIndex.has(bearer)) return tokenIndex.get(bearer);
  if (bearer.split(".").length >= 2) {
    try {
      const payload = JSON.parse(Buffer.from(bearer.split(".")[1], "base64url").toString("utf8"));
      if (payload.token_id && revoked.has(payload.token_id)) return undefined;
      return (
        tokenIndex.get(payload.token_id) ||
        [...usersByEmail.values()].find((r) => r.user.id === payload.sub)?.user
      );
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function rowForEmail(email) {
  return usersByEmail.get(
    String(email || "")
      .trim()
      .toLowerCase()
  );
}

function issueSession(row) {
  const access = mintJwt(row.user, row.tokenId);
  return {
    access_token: access,
    refresh_token: `rt_${row.tokenId}`,
    expires_in: 3600,
    token_type: "bearer",
    user: row.user,
  };
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const auth = req.headers.authorization ?? "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";

  if (req.method === "GET" && url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "idp-stub" });
    return;
  }

  if (req.method === "GET" && url.pathname === "/_staging/mailbox") {
    const email = (url.searchParams.get("email") || "").toLowerCase();
    const items = mailbox.filter((m) => !email || m.email === email);
    json(res, 200, { items });
    return;
  }

  if (req.method === "POST" && url.pathname === "/auth/v1/admin/users") {
    const body = await readBody(req);
    const email = String(body.email || "")
      .trim()
      .toLowerCase();
    if (!email.includes("@")) {
      json(res, 400, { error: "email required" });
      return;
    }
    const existing = usersByEmail.get(email);
    if (existing) {
      if (body.app_metadata && typeof body.app_metadata === "object") {
        existing.user.app_metadata = { ...existing.user.app_metadata, ...body.app_metadata };
      }
      if (typeof body.password === "string" && body.password.length >= 8)
        existing.password = body.password;
      json(res, 200, existing.user);
      return;
    }
    const id = String(body.id || `user_${randomBytes(6).toString("hex")}`);
    const password =
      typeof body.password === "string" && body.password.length >= 8
        ? body.password
        : "throwaway-new";
    const user = {
      id,
      email,
      app_metadata: body.app_metadata || { role: "Org admin" },
      user_metadata: body.user_metadata || {},
    };
    addUser(`tok-${id}`, user, password);
    json(res, 200, user);
    return;
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/auth/v1/admin/users/")) {
    const service = process.env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY?.trim() || "staging-service-role";
    if (bearer !== service) {
      json(res, 401, { msg: "service role required" });
      return;
    }
    const id = decodeURIComponent(url.pathname.slice("/auth/v1/admin/users/".length));
    for (const [email, row] of usersByEmail) if (row.user.id === id) usersByEmail.delete(email);
    for (const [token, user] of tokenIndex) if (user?.id === id) tokenIndex.delete(token);
    json(res, 200, { ok: true, id });
    return;
  }

  if (req.method === "GET" && url.pathname === "/auth/v1/user") {
    const user = userFromBearer(bearer);
    if (!user) {
      json(res, 401, { msg: "invalid claim" });
      return;
    }
    json(res, 200, user);
    return;
  }

  if (req.method === "PUT" && url.pathname === "/auth/v1/user") {
    const user = userFromBearer(bearer);
    if (!user) {
      json(res, 401, { msg: "invalid claim" });
      return;
    }
    const body = await readBody(req);
    const row = rowForEmail(user.email);
    if (!row || typeof body.password !== "string" || body.password.length < 8) {
      json(res, 400, { error: "weak_password" });
      return;
    }
    row.password = body.password;
    json(res, 200, user);
    return;
  }

  if (req.method === "POST" && url.pathname === "/auth/v1/token") {
    const body = await readBody(req);
    const grant = url.searchParams.get("grant_type") || body.grant_type;
    if (grant === "password" || body.password) {
      const row = rowForEmail(body.email);
      const key = String(body.email || "").toLowerCase();
      const fails = failures.get(key) ?? 0;
      if (fails >= 10) {
        json(res, 429, {
          error: "too_many_attempts",
          error_description: "Too many failed sign-in attempts",
        });
        return;
      }
      if (!row || row.password !== body.password) {
        failures.set(key, fails + 1);
        json(res, 400, { error: "invalid_grant", error_description: "Invalid login credentials" });
        return;
      }
      failures.set(key, 0);
      json(res, 200, issueSession(row));
      return;
    }
    if (grant === "refresh_token") {
      const tokenId = String(body.refresh_token || "").replace(/^rt_/, "");
      const row = [...usersByEmail.values()].find((r) => r.tokenId === tokenId);
      if (!row || revoked.has(`rt_${tokenId}`)) {
        json(res, 401, { error: "invalid_grant" });
        return;
      }
      json(res, 200, issueSession(row));
      return;
    }
    if (grant === "pkce") {
      const code = String(body.auth_code || body.code || "");
      const tokenId = magic.get(code)?.tokenId;
      const row = [...usersByEmail.values()].find((r) => r.tokenId === tokenId);
      if (!row) {
        json(res, 400, { error: "invalid_grant" });
        return;
      }
      magic.delete(code);
      json(res, 200, issueSession(row));
      return;
    }
    json(res, 400, { error: "unsupported_grant_type" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/auth/v1/otp") {
    const body = await readBody(req);
    const row = rowForEmail(body.email);
    if (!row) {
      json(res, 200, {});
      return;
    }
    const code = randomBytes(12).toString("hex");
    magic.set(code, { tokenId: row.tokenId, used: false });
    const redirect =
      body.options?.email_redirect_to ||
      body.email_redirect_to ||
      "http://127.0.0.1:13040/auth/callback";
    const link = `${redirect}${redirect.includes("?") ? "&" : "?"}token_hash=${code}&type=magiclink`;
    mailbox.push({
      kind: "magic",
      email: row.user.email.toLowerCase(),
      token: code,
      link,
      at: new Date().toISOString(),
    });
    json(res, 200, {});
    return;
  }

  if (req.method === "POST" && url.pathname === "/auth/v1/recover") {
    const body = await readBody(req);
    const row = rowForEmail(body.email);
    const code = randomBytes(12).toString("hex");
    if (row) {
      recovery.set(code, {
        email: row.user.email.toLowerCase(),
        used: false,
        tokenId: row.tokenId,
      });
      const redirect = body.redirect_to || "http://127.0.0.1:13040/auth/callback?next=/auth/reset";
      const link = `${redirect}${redirect.includes("?") ? "&" : "?"}token_hash=${code}&type=recovery`;
      mailbox.push({
        kind: "recovery",
        email: row.user.email.toLowerCase(),
        token: code,
        link,
        at: new Date().toISOString(),
      });
    }
    json(res, 200, {});
    return;
  }

  if (req.method === "POST" && url.pathname === "/auth/v1/verify") {
    const body = await readBody(req);
    const hash = String(body.token_hash || body.token || "");
    const type = String(body.type || "recovery");
    if (type === "magiclink" || type === "email") {
      const rec = magic.get(hash);
      if (!rec || rec.used) {
        json(res, 401, {
          error: "otp_expired",
          error_description: "Email link is invalid or has expired",
        });
        return;
      }
      rec.used = true;
      const row = [...usersByEmail.values()].find((r) => r.tokenId === rec.tokenId);
      json(res, 200, issueSession(row));
      return;
    }
    const rec = recovery.get(hash);
    if (!rec || rec.used) {
      json(res, 401, {
        error: "otp_expired",
        error_description: "Email link is invalid or has expired",
      });
      return;
    }
    rec.used = true;
    const row = [...usersByEmail.values()].find((r) => r.tokenId === rec.tokenId);
    json(res, 200, issueSession(row));
    return;
  }

  if (req.method === "POST" && url.pathname === "/auth/v1/logout") {
    const scope = url.searchParams.get("scope") || "global";
    if (scope !== "others" && bearer) revoked.add(bearer);
    if (scope === "others" && bearer) {
      const user = userFromBearer(bearer);
      if (user) {
        for (const [token, row] of tokenIndex.entries()) {
          if (token.split(".").length >= 2 && row?.id === user.id && token !== bearer)
            revoked.add(token);
        }
      }
    }
    if (scope === "global" && bearer) {
      const user =
        userFromBearer(bearer) ||
        (() => {
          try {
            const payload = JSON.parse(
              Buffer.from(bearer.split(".")[1], "base64url").toString("utf8")
            );
            return [...usersByEmail.values()].find((r) => r.user.id === payload.sub)?.user;
          } catch {
            return undefined;
          }
        })();
      if (user) {
        const row = rowForEmail(user.email);
        if (row) revoked.add(`rt_${row.tokenId}`);
      }
    }
    json(res, 204, {});
    return;
  }

  if (url.pathname.startsWith("/auth/v1/")) {
    json(res, 200, { ok: true });
    return;
  }
  json(res, 404, { error: "not found" });
}).listen(port, "127.0.0.1", () => {
  console.error(`[idp-stub] supabase-shaped auth on http://127.0.0.1:${port}`);
});
