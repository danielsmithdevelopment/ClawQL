#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
/**
 * Multi-user Supabase Auth stub for throwaway behavioral staging.
 * GET /auth/v1/user is the only product-path identity check.
 */
import { createServer } from "node:http";

const port = Number(process.env.CLAWQL_STAGING_STUB_PORT ?? "54321");

const users = {
  "tok-ana": {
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
  "tok-max": {
    id: "user_max",
    email: "max@org-a.example",
    app_metadata: {
      role: "Member",
      org_id: "org-a",
      org_name: "Org A",
      plan_label: "Team plan",
    },
    user_metadata: { full_name: "Max" },
  },
  "tok-bo": {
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
  "tok-noorg": {
    id: "user_noorg",
    email: "lonely@example.test",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "No Org User" },
  },
  "tok-hire": {
    id: "user_hire",
    email: "newhire@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "New Hire" },
  },
  "tok-wrong": {
    id: "user_wrong",
    email: "other@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "Wrong Email" },
  },
  "tok-ops03": {
    id: "user_ops03",
    email: "ops03@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "Ops Origin" },
  },
  "tok-accept": {
    id: "user_accept",
    email: "accept-me@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "Accept Me" },
  },
  "tok-fresh": {
    id: "user_fresh",
    email: "fresh-accept@org-a.example",
    app_metadata: { role: "Member" },
    user_metadata: { full_name: "Fresh Accept" },
  },
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const auth = req.headers.authorization ?? "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";

  if (req.method === "GET" && url.pathname === "/auth/v1/user") {
    let user = users[bearer];
    if (!user && bearer.split(".").length >= 2) {
      try {
        const payload = JSON.parse(Buffer.from(bearer.split(".")[1], "base64url").toString("utf8"));
        user = users[payload.token_id] || Object.values(users).find((u) => u.id === payload.sub);
      } catch {
        user = undefined;
      }
    }
    if (!user) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ msg: "invalid claim" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(user));
    return;
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/auth/v1/admin/users/")) {
    const service = process.env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY?.trim() || "staging-service-role";
    if (bearer !== service) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ msg: "service role required" }));
      return;
    }
    const id = decodeURIComponent(url.pathname.slice("/auth/v1/admin/users/".length));
    for (const [token, user] of Object.entries(users)) {
      if (user.id === id) delete users[token];
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, id }));
    return;
  }

  if (url.pathname.startsWith("/auth/v1/")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(port, "127.0.0.1", () => {
  console.error(`[staging-stub] supabase auth on http://127.0.0.1:${port}`);
});
