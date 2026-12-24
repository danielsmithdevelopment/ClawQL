#!/usr/bin/env node
/** Fake GitHub API. Records every request body. */
import { createServer } from "node:http";

import { json, readBody, recordFake } from "./record.mjs";

const port = Number(process.env.CLAWQL_JOURNEY_GITHUB_PORT ?? "28083");

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "github" });
    return;
  }
  const body = await readBody(req);
  await recordFake("github", { method: req.method, path: url.pathname, body });
  const token = String(req.headers.authorization ?? "");
  if (!token) {
    json(res, 401, { message: "Requires authentication" });
    return;
  }
  if (req.method === "GET" && (url.pathname === "/user" || url.pathname === "/user/")) {
    json(res, 200, { login: "journey-org", id: 1, type: "User" });
    return;
  }
  if (req.method === "GET" && url.pathname.includes("/repos")) {
    json(res, 200, [{ full_name: "journey-org/journey-repo", default_branch: "main", private: true }]);
    return;
  }
  if (req.method === "POST" && url.pathname.endsWith("/pulls")) {
    json(res, 201, {
      number: 1,
      html_url: "https://github.example/journey-org/journey-repo/pull/1",
      title: "Journey pull request",
    });
    return;
  }
  json(res, 200, { ok: true });
}).listen(port, "0.0.0.0", () => {
  process.stdout.write(`github fake listening on ${port}\n`);
});
