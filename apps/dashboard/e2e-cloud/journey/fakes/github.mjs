#!/usr/bin/env node
/**
 * Fake outside GitHub API + Git Smart HTTP server.
 * Records every request body. Supports both REST API (`/user`, `/repos`, `/pulls`)
 * and real `git ls-remote` / `git push` over Git Smart HTTP (`info/refs`, `git-receive-pack`).
 */
import { createServer } from "node:http";

import { json, readBody, recordFake } from "./record.mjs";

const port = Number(process.env.CLAWQL_JOURNEY_GITHUB_PORT ?? "28083");
const refsByRepo = new Map();
const pullsByRepo = new Map();

/** GitHub refuses requests without a valid token. Every journey token starts like this. */
const TOKEN_PREFIX = "ghp_journey_";

function apiTokenOk(req) {
  const header = String(req.headers.authorization ?? "");
  return header.replace(/^(?:Bearer|token) /i, "").startsWith(TOKEN_PREFIX);
}

function gitLoginOk(req) {
  const [scheme, value = ""] = String(req.headers.authorization ?? "").split(" ");
  if (scheme.toLowerCase() !== "basic") return false;
  const login = Buffer.from(value, "base64").toString("utf8");
  return login.slice(login.indexOf(":") + 1).startsWith(TOKEN_PREFIX);
}

function refuseGitLogin(res) {
  res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' });
  res.end("Authentication required");
}

function pktLine(str) {
  const buf = Buffer.from(str, "utf8");
  const len = (buf.length + 4).toString(16).padStart(4, "0");
  return Buffer.concat([Buffer.from(len, "ascii"), buf]);
}

const FLUSH_PKT = Buffer.from("0000", "ascii");

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function repoRefs(repoKey) {
  let map = refsByRepo.get(repoKey);
  if (!map) {
    map = new Map();
    refsByRepo.set(repoKey, map);
  }
  return map;
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "github" });
    return;
  }

  // Git Smart HTTP endpoints: /:owner/:repo(.git)?/info/refs, /git-receive-pack, /git-upload-pack
  const gitInfoMatch = /^\/([^/]+\/[^/]+?)(?:\.git)?\/info\/refs$/.exec(url.pathname);
  if (req.method === "GET" && gitInfoMatch) {
    if (!gitLoginOk(req)) return refuseGitLogin(res);
    const repoKey = gitInfoMatch[1].toLowerCase();
    const service = url.searchParams.get("service") ?? "git-upload-pack";
    const refs = repoRefs(repoKey);
    await recordFake("github", { method: req.method, path: url.pathname, service });
    const parts = [pktLine(`# service=${service}\n`), FLUSH_PKT];
    const entries = [...refs.entries()];
    const mainSha = refs.get("refs/heads/main");
    if (service === "git-upload-pack") {
      if (mainSha) {
        parts.push(pktLine(`${mainSha} HEAD\0symref=HEAD:refs/heads/main agent=journey-github\n`));
        for (const [ref, sha] of entries) {
          parts.push(pktLine(`${sha} ${ref}\n`));
        }
      } else {
        parts.push(
          pktLine(
            "0000000000000000000000000000000000000000 capabilities^{}\0agent=journey-github\n"
          )
        );
      }
    } else if (entries.length > 0) {
      const [firstRef, firstSha] = entries[0];
      parts.push(
        pktLine(`${firstSha} ${firstRef}\0report-status delete-refs agent=journey-github\n`)
      );
      for (const [ref, sha] of entries.slice(1)) {
        parts.push(pktLine(`${sha} ${ref}\n`));
      }
    } else {
      parts.push(
        pktLine(
          "0000000000000000000000000000000000000000 capabilities^{}\0report-status delete-refs agent=journey-github\n"
        )
      );
    }
    parts.push(FLUSH_PKT);
    res.writeHead(200, {
      "content-type": `application/x-${service}-advertisement`,
      "cache-control": "no-cache",
    });
    res.end(Buffer.concat(parts));
    return;
  }

  const gitUploadMatch = /^\/([^/]+\/[^/]+?)(?:\.git)?\/git-upload-pack$/.exec(url.pathname);
  if (req.method === "POST" && gitUploadMatch) {
    if (!gitLoginOk(req)) return refuseGitLogin(res);
    const raw = await readRawBody(req);
    await recordFake("github", { method: req.method, path: url.pathname, bytes: raw.length });
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
    res.end(pktLine("NAK\n"));
    return;
  }

  const gitReceiveMatch = /^\/([^/]+\/[^/]+?)(?:\.git)?\/git-receive-pack$/.exec(url.pathname);
  if (req.method === "POST" && gitReceiveMatch) {
    if (!gitLoginOk(req)) return refuseGitLogin(res);
    const repoKey = gitReceiveMatch[1].toLowerCase();
    const raw = await readRawBody(req);
    const refs = repoRefs(repoKey);
    const updatedRefs = [];
    let offset = 0;
    while (offset + 4 <= raw.length) {
      const hex = raw.subarray(offset, offset + 4).toString("ascii");
      const len = Number.parseInt(hex, 16);
      if (!Number.isFinite(len) || len === 0) break;
      if (len < 4 || offset + len > raw.length) break;
      const line = raw
        .subarray(offset + 4, offset + len)
        .toString("utf8")
        .split("\0")[0]
        .trim();
      const m = /^([0-9a-f]{40})\s+([0-9a-f]{40})\s+(\S+)$/.exec(line);
      if (m) {
        const [, , nextSha, refName] = m;
        if (nextSha === "0000000000000000000000000000000000000000") {
          refs.delete(refName);
        } else {
          refs.set(refName, nextSha);
        }
        updatedRefs.push(refName);
      }
      offset += len;
    }
    await recordFake("github", {
      method: req.method,
      path: url.pathname,
      updatedRefs,
      bytes: raw.length,
    });
    const out = [pktLine("unpack ok\n")];
    for (const refName of updatedRefs) {
      out.push(pktLine(`ok ${refName}\n`));
    }
    out.push(FLUSH_PKT);
    res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
    res.end(Buffer.concat(out));
    return;
  }

  const body = await readBody(req);
  await recordFake("github", {
    method: req.method,
    path: `${url.pathname}${url.search}`,
    body,
  });
  if (!apiTokenOk(req)) {
    json(res, 401, { message: "Bad credentials" });
    return;
  }
  if (req.method === "GET" && /^\/user\/?$/.test(url.pathname)) {
    json(res, 200, { login: "journey-org", id: 1, type: "User" });
    return;
  }
  if (req.method === "GET" && url.pathname === "/user/repos") {
    json(res, 200, [
      { full_name: "journey-org/journey-repo", default_branch: "main", private: true },
    ]);
    return;
  }

  const repoMatch = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname);
  const repoKey = repoMatch?.[1].toLowerCase();
  const rest = repoMatch?.[2] ?? "";
  const refs = repoKey ? repoRefs(repoKey) : new Map();
  const pulls = pullsByRepo.get(repoKey) ?? [];
  const view = (pull) => ({
    ...pull,
    head: { ref: pull.head, sha: refs.get(`refs/heads/${pull.head}`) ?? null },
    base: { ref: pull.base },
  });
  if (req.method === "GET" && rest === "/pulls") {
    const head = url.searchParams.get("head")?.split(":").at(-1);
    json(res, 200, pulls.filter((pull) => !head || pull.head === head).map(view));
    return;
  }
  if (req.method === "POST" && rest === "/pulls") {
    const input = JSON.parse(body || "{}");
    const refusal = !refs.has(`refs/heads/${input.head}`)
      ? "head is not a pushed branch"
      : !refs.has(`refs/heads/${input.base}`)
        ? "base is not a pushed branch"
        : refs.get(`refs/heads/${input.head}`) === refs.get(`refs/heads/${input.base}`)
          ? `No commits between ${input.base} and ${input.head}`
          : pulls.some((pull) => pull.head === input.head)
            ? "A pull request already exists"
            : null;
    if (refusal) {
      json(res, 422, { message: "Validation Failed", errors: [{ message: refusal }] });
      return;
    }
    const number = pulls.length + 1;
    const pull = {
      number,
      html_url: `https://github.example/${repoMatch[1]}/pull/${number}`,
      title: input.title,
      state: "open",
      head: input.head,
      base: input.base,
    };
    pullsByRepo.set(repoKey, [...pulls, pull]);
    json(res, 201, view(pull));
    return;
  }
  const onePull = /^\/pulls\/(\d+)$/.exec(rest);
  const pull = onePull && pulls.find((row) => row.number === Number(onePull[1]));
  if (req.method === "GET" && pull) {
    json(res, 200, view(pull));
    return;
  }
  if (req.method === "GET" && /^\/commits\/[0-9a-f]{40}\/check-runs$/.test(rest)) {
    json(res, 200, { total_count: 0, check_runs: [] });
    return;
  }
  if (req.method === "GET" && /^\/commits\/[0-9a-f]{40}\/status$/.test(rest)) {
    json(res, 200, { state: "pending", total_count: 0, statuses: [] });
    return;
  }
  json(res, 404, { message: "Not Found" });
}).listen(port, "0.0.0.0", () => {
  process.stdout.write(`github fake listening on ${port}\n`);
});
