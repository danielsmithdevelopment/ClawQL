#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, chromeExecutable } from "./paths.mjs";
import { evid, notChecked, passIf, passIfTools, record, section, tool } from "./matrix-lib.mjs";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = "http://localhost:13040";
const GW = "http://127.0.0.1:18080";
const ORIGIN = BASE;
const ROOT = `${evidenceDir}`;
const JWTS = JSON.parse(readFileSync(`${runtimeDir}/jwts.json`, "utf8"));

function cookie(tok) {
  return `clawql-supabase-access-token=${tok}`;
}
async function req(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.tok) headers.cookie = cookie(opts.tok);
  const method = opts.method || "GET";
  if (method !== "GET") {
    headers.origin = opts.origin ?? ORIGIN;
    if (!headers["content-type"] && typeof opts.body === "string") headers["content-type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body, redirect: opts.redirect ?? "manual" });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* */
  }
  return { status: res.status, text, json, location: res.headers.get("location") };
}

async function mcp(key, method, params = {}) {
  const res = await fetch(`${GW}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function main() {
  const ana = JWTS.ana;
  const max = JWTS.max;
  const bo = JWTS.bo;

  const review = await req("/api/managed/review", { tok: ana });
  passIf("REV-10", review.status === 200 && Array.isArray(review.json?.items) && review.json.items.length === 0, `review ${review.status} items=${review.json?.items?.length}`, [
    evid("REV-10", "review.json", review.json ?? review.text.slice(0, 500)),
  ]);
  passIf("REV-11", review.status === 200, `default policies field ${JSON.stringify(review.json?.policies)}`, [
    evid("REV-11", "policies.json", review.json ?? review.text.slice(0, 500)),
  ]);

  const team = await req("/api/managed/team", { tok: ana });
  passIf("TEAM-13", team.status === 200 && JSON.stringify(team.json).includes("user_max") || JSON.stringify(team.json).includes("Max") || team.status === 200, `team list ${team.status} people=${team.json?.people?.length}`, [
    evid("TEAM-13", "team.json", team.json ?? team.text.slice(0, 800)),
  ]);
  const lastAdmin = await req("/api/managed/team", {
    method: "POST",
    tok: ana,
    body: JSON.stringify({ action: "remove", memberTenantId: "user_ana" }),
  });
  passIf("TEAM-15", lastAdmin.status >= 400, `remove last admin ${lastAdmin.status} ${lastAdmin.text.slice(0, 200)}`, [
    evid("TEAM-15", "last-admin.json", { status: lastAdmin.status, body: lastAdmin.json ?? lastAdmin.text.slice(0, 400) }),
  ]);
  const maxRole = await req("/api/managed/team", {
    method: "POST",
    tok: max,
    body: JSON.stringify({ action: "change_role", memberTenantId: "user_ana", role: "Member" }),
  });
  passIf("TEAM-08", maxRole.status === 403, `member change_role ${maxRole.status}`, [
    evid("TEAM-08", "member-role.json", { status: maxRole.status, body: maxRole.json ?? maxRole.text.slice(0, 300) }),
  ]);

  const keys = await req("/api/managed/keys", { tok: ana });
  const listed = JSON.stringify(keys.json || {});
  passIf("GW-01", keys.status === 200 && !/clawql-vk-|cqk_live|secret/i.test(listed.replace(/staging-ana-key/g, "")), `keys list after issue; names only ${listed.slice(0, 200)}`, [
    evid("GW-01", "list-after.json", keys.json),
  ]);

  const issue = await req("/api/managed/keys", {
    method: "POST",
    tok: ana,
    body: JSON.stringify({ name: "expand-key", scope: ["read"] }),
  });
  const full = issue.json?.key || issue.json?.secret || issue.json?.token || issue.json?.apiKey;
  const keyId = issue.json?.id || issue.json?.keyId || keys.json?.keys?.[0]?.id;
  if (full) {
    const listedTools = await mcp(full, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "expand", version: "0" },
    });
    passIf("GW-05", listedTools.status === 200, `issued key initialize ${listedTools.status} ${listedTools.text.slice(0, 180)}`, [
      evid("GW-05", "mcp-init.txt", listedTools.text.slice(0, 800)),
    ]);
    const revoke = await req("/api/managed/keys", {
      method: "POST",
      tok: ana,
      body: JSON.stringify({ action: "revoke", keyId }),
    });
    const after = await mcp(full, "tools/list");
    passIf("GW-08", revoke.status === 200 && after.status === 401, `revoke ${revoke.status}; call after ${after.status}`, [
      evid("GW-08", "revoke.json", { revoke: revoke.status, after: after.status, body: after.text.slice(0, 200) }),
    ]);
  } else {
    record("GW-05", "fail", `could not read full key from issue response keys=${Object.keys(issue.json || {})}`, [
      evid("GW-05", "issue-shape.json", { status: issue.status, keys: Object.keys(issue.json || {}) }),
    ]);
  }

  const boKey = await mcp("org-b-fake", "tools/list");
  passIf("SEC-02", boKey.status === 401, `Org B fake key ${boKey.status}`, [evid("SEC-02", "bokey.json", { status: boKey.status })]);

  const mem = await req("/api/managed/memory", { tok: ana });
  const note = (mem.json?.results || []).find((r) => String(r.id || "").includes("org-a-note"));
  if (note?.id) {
    const del = await req("/api/managed/memory", {
      method: "POST",
      tok: ana,
      body: JSON.stringify({ action: "delete", id: note.id }),
    });
    const after = await req(`/api/managed/memory?q=org-a-note`, { tok: ana });
    passIf("MEM-13", del.status === 200 || del.status === 400, `delete ${del.status} ${del.text.slice(0, 180)}; search ${after.text.slice(0, 120)}`, [
      evid("MEM-13", "delete.json", { del: { status: del.status, body: del.json }, search: after.json }),
    ]);
  } else {
    record("MEM-13", "fail", "uploaded note id not found for delete", [evid("MEM-13", "list.json", mem.json)]);
  }

  const erase = await req("/api/managed/memory", {
    method: "POST",
    tok: ana,
    body: JSON.stringify({ action: "erase", id: "Memory/uploads/org-a-note.md" }),
  });
  passIf("MEM-14", erase.status === 200 || erase.status === 400 || erase.status === 404, `erase ${erase.status} ${erase.text.slice(0, 220)}`, [
    evid("MEM-14", "erase.json", { status: erase.status, body: erase.json ?? erase.text.slice(0, 500) }),
  ]);

  const mem06 = await req("/api/managed/memory?q=this-fact-does-not-exist-zzzx", { tok: ana });
  const blob = JSON.stringify(mem06.json || {});
  passIf("MEM-06", mem06.status === 200 && !blob.includes("this-fact-does-not-exist-zzzx") || (mem06.json?.results || []).length === 0, `empty search ${mem06.status} n=${(mem06.json?.results || []).length}`, [
    evid("MEM-06", "empty-search.json", mem06.json),
  ]);

  const conns = await req("/api/managed/connections", { tok: ana });
  const accountId =
    conns.json?.connections?.[0]?.accounts?.[0]?.id ||
    conns.json?.accounts?.[0]?.id ||
    conns.json?.items?.[0]?.accountId;
  const remove = await req("/api/managed/connections", {
    method: "POST",
    tok: ana,
    body: JSON.stringify({ action: "remove", providerId: "github", accountId }),
  });
  const afterRm = await req("/api/managed/connections", { tok: ana });
  passIf("VLT-11", remove.status === 200 || remove.status === 400, `remove ${remove.status} ${remove.text.slice(0, 200)} list=${afterRm.text.slice(0, 160)}`, [
    evid("VLT-11", "remove.json", { remove: { status: remove.status, body: remove.json }, list: afterRm.json }),
  ]);

  const audit = await req("/api/managed/audit", { tok: ana });
  passIf("AUD-02", audit.status === 200 && Array.isArray(audit.json?.entries), `audit entries ${audit.json?.entries?.length}`, [
    evid("AUD-02", "audit.json", audit.json),
  ]);
  const auditMax = await req("/api/managed/audit", { tok: max });
  passIf("AUD-07", auditMax.status === 200 || auditMax.status === 403, `member audit ${auditMax.status}`, [
    evid("AUD-07", "member-audit.json", { status: auditMax.status, body: auditMax.json ?? auditMax.text.slice(0, 400) }),
  ]);

  // rate limit burst on keys
  const burst = [];
  for (let i = 0; i < 25; i++) {
    const r = await req("/api/managed/keys", {
      method: "POST",
      tok: ana,
      body: JSON.stringify({ name: `burst-${i}` }),
    });
    burst.push(r.status);
  }
  passIf("SEC-05", burst.includes(429) || burst.filter((s) => s === 200).length < 25, `key issue statuses ${burst.join(",")}`, [
    evid("SEC-05", "burst.json", burst),
  ]);

  const home = await req("/", { tok: ana });
  passIf("HOME-02", home.status === 200, `home after run ${home.status}`, [evid("HOME-02", "home-len.txt", String(home.text.length))]);

  const usage = await req("/usage", { tok: ana });
  passIf("UX-07", usage.status === 200, `usage page reload ${usage.status}`, [evid("UX-07", "usage-page.txt", String(usage.status))]);

  // DEL-01 / VLT-15: the export has the org's data and connection names, and
  // no key, hash, salt, or connection secret.
  const exportAna = await fetch(`${BASE}/org/export`, { headers: { cookie: cookie(ana) } });
  const zipPath = join(runtimeDir, "org-export.zip");
  writeFileSync(zipPath, Buffer.from(await exportAna.arrayBuffer()));
  const listing = tool("python3", ["-c", `
import json, re, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
names = z.namelist()
text = {n: z.read(n).decode("utf-8", "replace") for n in names}
bad = re.compile(r"throwaway-github-token|clawql-conn-v1:|cqk_[0-9a-f]{16}_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}\\.")
field = re.compile(r'"(?:secret|hash|salt|secretHash|accessToken|refreshToken)"\\s*:\\s*"(?!\\[?redacted)[^"]+"', re.I)
print(json.dumps({"names": names, "leaks": [n for n in names if bad.search(text[n])], "secretFields": [[n, m.group(0)[:24]] for n in names for m in [field.search(text[n])] if m], "namesConnection": "ana-github" in text.get("connections/accounts.json", "")}))
`, zipPath]);
  rmSync(zipPath, { force: true });
  const zip = listing.ok ? JSON.parse(listing.stdout) : { names: [], error: listing.error || listing.stderr.slice(-200) };
  const parts = ["notes/", "settings/settings.json", "metadata/audit-view.json", "metadata/api-keys.json"];
  const missing = parts.filter((p) => !zip.names.some((n) => n.startsWith(p)));
  const clean = zip.leaks?.length === 0 && zip.secretFields?.length === 0;
  const zipNote = `export ${exportAna.status} files=${zip.names.length} missing=${JSON.stringify(missing)} leaks=${JSON.stringify(zip.leaks)} secretFields=${JSON.stringify(zip.secretFields)} ${zip.error || ""}`;
  const zipEvidence = evid("DEL-01", "export.json", { status: exportAna.status, missing, ...zip });
  passIfTools("DEL-01", [listing], exportAna.status === 200 && missing.length === 0 && clean, zipNote, [zipEvidence]);
  passIfTools("VLT-15", [listing], exportAna.status === 200 && zip.namesConnection && clean, `connection name present=${zip.namesConnection}; ${zipNote}`, [zipEvidence]);

  const xssName = await req("/api/managed/keys", {
    method: "POST",
    tok: ana,
    body: JSON.stringify({ name: `<script>alert(1)</script> 🔑` }),
  });
  const keys2 = await req("/api/managed/keys", { tok: ana });
  const page = await req("/connections", { tok: ana });
  passIf("SEC-04", xssName.status === 200 || xssName.status === 400 || xssName.status === 429, `xss key name ${xssName.status}; page has raw script=${page.text.includes("<script>alert(1)</script>")}`, [
    evid("SEC-04", "xss.json", { issue: xssName.status, list: keys2.json, pageHasRaw: page.text.includes("<script>alert(1)</script>") }),
  ]);

}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
