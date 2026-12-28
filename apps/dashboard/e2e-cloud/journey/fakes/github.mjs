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
    const raw = await readRawBody(req);
    await recordFake("github", { method: req.method, path: url.pathname, bytes: raw.length });
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
    res.end(pktLine("NAK\n"));
    return;
  }

  const gitReceiveMatch = /^\/([^/]+\/[^/]+?)(?:\.git)?\/git-receive-pack$/.exec(url.pathname);
  if (req.method === "POST" && gitReceiveMatch) {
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
  if (req.method === "GET" && url.pathname.endsWith("/pulls")) {
    json(res, 200, []);
    return;
  }
  if (req.method === "GET" && url.pathname.includes("/repos")) {
    json(res, 200, [
      { full_name: "journey-org/journey-repo", default_branch: "main", private: true },
    ]);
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
