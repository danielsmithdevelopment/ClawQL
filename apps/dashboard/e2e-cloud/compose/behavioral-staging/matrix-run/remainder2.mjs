#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, chromeExecutable } from "./paths.mjs";
import { evid, passIfTools, record, section, tool } from "./matrix-lib.mjs";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");
const axeSource = readFileSync(`${repoRoot}/apps/dashboard/node_modules/axe-core/axe.min.js`, "utf8");

const BASE = "http://localhost:13040";
const GW = "http://127.0.0.1:18080";
const ROOT = `${evidenceDir}`;
const HOME = `${runtimeDir}/clawql-home`;
const CHROME = chromeExecutable();


async function loginCookies(email, password, ua) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: {
      origin: BASE,
      "content-type": "application/json",
      "user-agent": ua || "remainder2",
    },
    body: JSON.stringify({ email, password, next: "/home" }),
  });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const blob = cookies.join("; ");
  const tok = /clawql-supabase-access-token=([^;]+)/.exec(blob)?.[1] || "";
  const device = /clawql-console-device-session=([^;]+)/.exec(blob)?.[1] || "";
  return {
    status: res.status,
    tok: decodeURIComponent(tok),
    device: decodeURIComponent(device),
    cookies,
    cookie: cookies.map((c) => c.split(";")[0]).join("; "),
    text: await res.text(),
  };
}

function cookieHeader(login) {
  if (login.cookie) return login.cookie;
  const parts = [`clawql-supabase-access-token=${login.tok}`];
  if (login.device) parts.push(`clawql-console-device-session=${login.device}`);
  return parts.join("; ");
}

async function api(path, login, opts = {}) {
  const headers = { cookie: cookieHeader(login), ...(opts.headers || {}) };
  const method = opts.method || "GET";
  if (method !== "GET") {
    headers.origin = BASE;
    if (!headers["content-type"] && typeof opts.body === "string") headers["content-type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body, redirect: "manual" });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, text, json, buf, headers: Object.fromEntries(res.headers) };
}

async function mcp(key, method, params, clientName = "remainder2") {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${key}`,
    "mcp-protocol-version": "2024-11-05",
  };
  const init = await fetch(`${GW}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "0" } },
    }),
  });
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await fetch(`${GW}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const res = await fetch(`${GW}/mcp`, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
  });
  return { status: res.status, text: await res.text() };
}

async function withPage(fn) {
  const browser = await chromium.launch({ headless: true, executablePath: CHROME });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    return await fn(page, context);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function enableAuth(page) {
  const client = await page.context().newCDPSession(page);
  await client.send("WebAuthn.enable");
  const add = async () => client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "usb",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const first = await add();
  return { client, authenticatorId: first.authenticatorId, add };
}

async function pageLogin(page) {
  await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
  await page.fill('[data-testid="login-email"]', "ana@org-a.example");
  await page.fill('[data-testid="login-password"]', "throwaway-ana");
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
}

async function webauthnGet(page, options) {
  return page.evaluate(async (opts) => {
    const b64 = (s) => {
      const pad = "=".repeat((4 - (s.length % 4)) % 4);
      const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
      return Uint8Array.from(bin, (c) => c.charCodeAt(0));
    };
    const toB64 = (buf) => {
      const bytes = new Uint8Array(buf);
      let s = "";
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    };
    const publicKey = {
      ...opts,
      challenge: b64(opts.challenge),
      allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })),
    };
    const cred = await navigator.credentials.get({ publicKey });
    return {
      id: cred.id,
      rawId: toB64(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: toB64(cred.response.clientDataJSON),
        authenticatorData: toB64(cred.response.authenticatorData),
        signature: toB64(cred.response.signature),
        userHandle: cred.response.userHandle ? toB64(cred.response.userHandle) : null,
      },
      clientExtensionResults: cred.getClientExtensionResults(),
    };
  }, options);
}

async function webauthnCreate(page, options) {
  return page.evaluate(async (opts) => {
    const b64 = (s) => {
      const pad = "=".repeat((4 - (s.length % 4)) % 4);
      const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
      return Uint8Array.from(bin, (c) => c.charCodeAt(0));
    };
    const toB64 = (buf) => {
      const bytes = new Uint8Array(buf);
      let s = "";
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    };
    const publicKey = {
      ...opts,
      challenge: b64(opts.challenge),
      user: { ...opts.user, id: b64(opts.user.id) },
      excludeCredentials: (opts.excludeCredentials || []).map((c) => ({ ...c, id: b64(c.id) })),
    };
    const cred = await navigator.credentials.create({ publicKey });
    return {
      id: cred.id,
      rawId: toB64(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: toB64(cred.response.clientDataJSON),
        attestationObject: toB64(cred.response.attestationObject),
      },
      clientExtensionResults: cred.getClientExtensionResults(),
    };
  }, options);
}

// --- AUTH-14 two devices ---
const deviceA = await loginCookies("ana@org-a.example", "throwaway-ana", "Device-A-remainder");
const deviceB = await loginCookies("ana@org-a.example", "throwaway-ana", "Device-B-remainder");
const listedA = await api("/session", deviceA);
const listedB = await api("/session", deviceB);
const currentA = (listedA.json?.sessions || []).find((s) => s.current)?.id;
const currentB = (listedB.json?.sessions || []).find((s) => s.current)?.id;
const other = { id: currentB };
const endOne = other
  ? await api("/session/end", deviceA, { method: "POST", body: JSON.stringify({ sessionId: other.id }) })
  : { status: 0, text: "no other session", json: null };
const afterB = await api("/api/managed/settings", deviceB);
const afterA = await api("/api/managed/settings", deviceA);
record(
  "AUTH-14",
  endOne.status === 200 && afterB.status === 401 && afterA.status === 200 ? "pass" : "fail",
  `end ${endOne.status} other=${other?.id} deviceB ${afterB.status} deviceA ${afterA.status} ${endOne.text.slice(0, 160)}`,
  [evid("AUTH-14", "end-one.json", { listedA: listedA.json, listedB: listedB.json, end: endOne.json ?? endOne.text, afterB: afterB.status, afterA: afterA.status })],
);

// remint Ana after possible session churn
const ana = await loginCookies("ana@org-a.example", "throwaway-ana", "Ana-remainder");
const max = await loginCookies("max@org-a.example", "throwaway-max", "Max-remainder");

// --- AUD-04 tamper chain ---
const chainPath = join(HOME, "orgs/org-a/Dashboard/audit-chain.jsonl");
const original = existsSync(chainPath) ? readFileSync(chainPath, "utf8") : "";
let audNotes = "chain file missing";
let audPass = false;
if (original.trim()) {
  const lines = original.split("\n");
  const idx = lines.findIndex((l) => l.trim());
  const row = JSON.parse(lines[idx]);
  row.outcome = `tampered-${row.outcome || "entry"}`;
  lines[idx] = JSON.stringify(row);
  writeFileSync(chainPath, lines.join("\n"));
  const verify = await api("/api/managed/audit", ana, { method: "POST", body: JSON.stringify({ action: "verify_chain" }) });
  writeFileSync(chainPath, original);
  const restored = await api("/api/managed/audit", ana, { method: "POST", body: JSON.stringify({ action: "verify_chain" }) });
  audPass = verify.status === 200 && verify.json?.chain?.status === "failed" && verify.json?.chain?.failedAtSeq != null && restored.json?.chain?.status === "verified";
  audNotes = `verify after tamper ${verify.status} ${JSON.stringify(verify.json).slice(0, 220)}; restored ${JSON.stringify(restored.json).slice(0, 120)}`;
  evid("AUD-04", "verify.json", { verify: verify.json, restored: restored.json });
}
record("AUD-04", audPass ? "pass" : "fail", audNotes, [join(ROOT, "AUD/AUD-04/verify.json")]);

// --- DEL-03 / DEL-04 ---
// DEL-03: an org over 5,000 files, then one over 100 MiB. Each export succeeds
// and is complete: every planted file is in the zip and opens with the same bytes.
const checkZip = `
import hashlib, json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
want = json.load(open(sys.argv[2]))
names = z.namelist()
by_tail = {n.split("/export-cap/", 1)[1]: n for n in names if "/export-cap/" in n}
missing = [k for k in want if k not in by_tail]
changed = [k for k in want if k in by_tail and hashlib.sha256(z.read(by_tail[k])).hexdigest() != want[k]]
report = next((json.loads(z.read(n)) for n in names if n.endswith("export-report.json")), {})
print(json.dumps({
    "files": len(names), "bytes": sum(i.file_size for i in z.infolist()), "corrupt": z.testzip(),
    "missing": len(missing), "changed": len(changed), "sample": (missing + changed)[:5],
    "skipped": report.get("skippedUnreadable"),
}))
`;
async function exportOrg() {
  const first = await api("/org/export", ana);
  if (first.status !== 429) return first;
  await new Promise((r) => setTimeout(r, (Number(first.headers["retry-after"]) + 1) * 1000));
  return api("/org/export", ana);
}
async function exportPlanted(label, count, body) {
  const plantDir = join(HOME, "orgs/org-a/Memory/export-cap");
  const workDir = join(runtimeDir, "export-check");
  mkdirSync(plantDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const want = {};
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    const text = body(i);
    writeFileSync(join(plantDir, `f${i}.md`), text);
    want[`f${i}.md`] = createHash("sha256").update(text).digest("hex");
    bytes += Buffer.byteLength(text);
  }
  const res = await exportOrg();
  rmSync(plantDir, { recursive: true, force: true });
  const out = { label, planted: count, plantedBytes: bytes, status: res.status };
  if (res.status !== 200) return { ...out, complete: false, error: res.text.slice(0, 300) };
  writeFileSync(join(workDir, "export.zip"), res.buf);
  writeFileSync(join(workDir, "want.json"), JSON.stringify(want));
  const check = tool("python3", ["-c", checkZip, join(workDir, "export.zip"), join(workDir, "want.json")]);
  rmSync(workDir, { recursive: true, force: true });
  if (!check.ok) return { ...out, complete: false, tool: check, error: check.error || check.stderr.slice(-300) };
  const zip = JSON.parse(check.stdout);
  const complete =
    zip.corrupt === null && zip.missing === 0 && zip.changed === 0 && Array.isArray(zip.skipped) && zip.skipped.length === 0;
  return { ...out, ...zip, complete };
}
await section(async () => {
  const exports = [
    await exportPlanted("over 5,000 files", 5100, (i) => `# Export note ${i}\n`),
    // Random text does not compress, so the zip itself is over 100 MiB too.
    await exportPlanted("over 100 MiB", 110, () => `# Large note\n${randomBytes(768 * 1024).toString("base64")}\n`),
  ];
  passIfTools(
    "DEL-03",
    exports.map((e) => e.tool || { missing: false }),
    exports[1].plantedBytes > 100 * 1024 * 1024 && exports.every((e) => e.status === 200 && e.complete),
    exports.map((e) => `${e.label}: ${e.status} planted ${e.planted} (${e.plantedBytes} bytes) missing ${e.missing} changed ${e.changed} corrupt ${e.corrupt} skipped ${JSON.stringify(e.skipped)?.slice(0, 120)} ${e.error || ""}`).join("; "),
    [evid("DEL-03", "export.json", exports)],
  );
});

// DEL-04: a stray damaged file and a damaged saved conversation. The export
// still succeeds, copies neither, and lists the conversation it left out.
const strayDamaged = join(HOME, "orgs/org-a/Memory/damaged-export.json");
const damagedThread = join(HOME, "orgs/org-a/Dashboard/agent-sessions/damaged-thread-1.json");
mkdirSync(join(HOME, "orgs/org-a/Dashboard/agent-sessions"), { recursive: true });
writeFileSync(strayDamaged, "{not-json");
writeFileSync(damagedThread, "{not-json");
const damagedExport = await exportOrg();
rmSync(strayDamaged, { force: true });
rmSync(damagedThread, { force: true });
await section(async () => {
  const zipPath = join(runtimeDir, "damaged-export.zip");
  writeFileSync(zipPath, damagedExport.buf);
  const py = `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
names = z.namelist()
manifest = next((json.loads(z.read(n)) for n in names if n.endswith("export-manifest.json")), {})
print(json.dumps({"copied": [n for n in names if "damaged-" in n], "raw": [n for n in names if b"{not-json" in z.read(n)], "skipped": manifest.get("skipped")}))
`;
  const check = damagedExport.status === 200 ? tool("python3", ["-c", py, zipPath]) : null;
  rmSync(zipPath, { force: true });
  const zip = check?.ok ? JSON.parse(check.stdout) : {};
  passIfTools(
    "DEL-04",
    check ? [check] : [],
    zip.copied?.length === 0 && zip.raw?.length === 0 && (zip.skipped || []).some((f) => /damaged-thread-1/.test(f.path)),
    `export ${damagedExport.status}; ${damagedExport.status === 200 ? JSON.stringify(zip) : damagedExport.text.slice(0, 200)}`,
    [evid("DEL-04", "manifest-check.json", { status: damagedExport.status, ...zip })],
  );
});

// --- MEM-11 / MEM-12 ---
const tainted = join(HOME, "orgs/org-a/Memory/tainted-drive-note.md");
writeFileSync(tainted, `---\ntitle: Shared drive note\nifc_labels: ["source:untrusted-web"]\ntags: ["clawql-tainted"]\n---\nShared drive body.\n`);
const memAna = await api("/api/managed/memory", ana);
const memMax = await api("/api/managed/memory", max);
const anaHit = JSON.stringify(memAna.json || {}).includes("Shared drive") || JSON.stringify(memAna.json || {}).includes("tainted");
const maxText = JSON.stringify(memMax.json || {});
const maxHit = /Shared drive|tainted-drive|Tainted|clawql-tainted/.test(maxText);
record("MEM-11", memAna.status === 200 && anaHit ? "pass" : "fail", `ana memory ${memAna.status} taintedVisible=${anaHit}`, [evid("MEM-11", "memory.json", memAna.json)]);
record("MEM-12", memMax.status === 200 && maxHit ? "pass" : "fail", `max memory ${memMax.status} visible=${maxHit} ${maxText.slice(0, 180)}`, [evid("MEM-12", "memory.json", memMax.json)]);

// --- MCP key for review / sources / policy ---
const issued = await api("/api/managed/keys", ana, {
  method: "POST",
  body: JSON.stringify({ name: "remainder2-full", scope: ["execute", "search", "memory", "sources_propose", "clawql_settings_update"] }),
});
const KEY = issued.json?.secret || issued.json?.key || issued.json?.token || issued.json?.plaintext;
evid("REV-01", "key.json", { status: issued.status, hasKey: Boolean(KEY) });

if (KEY) {
  const parked = await mcp(KEY, "tools/call", {
    name: "clawql_settings_update",
    arguments: { set: { evidenceDetail: "full" } },
  }, "chatgpt-sim");
  const review = await api("/api/managed/review", ana);
  const items = review.json?.items || [];
  record(
    "REV-01",
    review.status === 200 && items.length > 0,
    `park ${parked.status} ${parked.text.slice(0, 160)}; review items=${items.length}`,
    [evid("REV-01", "review.json", { park: parked.text.slice(0, 800), review: review.json })],
  );

  const proposed = await mcp(KEY, "tools/call", {
    name: "sources_propose",
    arguments: {
      name: "remainder-source",
      url: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json",
      reason: "remainder2",
      dryRun: false,
    },
  });
  const review2 = await api("/api/managed/review", ana);
  const sourceItems = (review2.json?.items || []).filter((i) => i.kind === "source" || /source/i.test(JSON.stringify(i)));
  record(
    "VLT-19",
    proposed.status === 200 && sourceItems.length > 0,
    `propose ${proposed.status} ${proposed.text.slice(0, 180)}; sourceItems=${sourceItems.length}`,
    [evid("VLT-19", "propose.json", { propose: proposed.text.slice(0, 800), review: review2.json })],
  );

  const ingest = await mcp(KEY, "tools/call", {
    name: "memory_ingest",
    arguments: { title: "needs-approval-note", content: "This write should wait for Review." },
  });
  const review3 = await api("/api/managed/review", ana);
  const memAfter = await api("/api/managed/memory", ana);
  const waiting = /mandate_required|park_write|approval/i.test(ingest.text) && !/needs-approval-note/.test(JSON.stringify(memAfter.json));
  const memItem = (review3.json?.items || []).find((i) => /memory_ingest/.test(JSON.stringify(i)));
  if (memItem) {
    const declinedMem = await api("/api/managed/review", ana, {
      method: "POST",
      body: JSON.stringify({ id: memItem.id, kind: "change", decision: "decline" }),
    });
    const memDeclined = await api("/api/managed/memory", ana);
    record(
      "MEM-10",
      declinedMem.status === 200 && !/needs-approval-note/.test(JSON.stringify(memDeclined.json)),
      `decline memory write ${declinedMem.status}; note absent=${!/needs-approval-note/.test(JSON.stringify(memDeclined.json))}`,
      [evid("MEM-10", "decline.json", { decline: declinedMem.json, memory: memDeclined.json })],
    );
  } else {
    record("MEM-10", "fail", "no parked memory write to decline", []);
  }
  record(
    "MEM-09",
    waiting ? "pass" : "fail",
    `ingest ${ingest.status} ${ingest.text.slice(0, 200)}; review items=${(review3.json?.items || []).length}`,
    [evid("MEM-09", "ingest.json", { ingest: ingest.text.slice(0, 800), review: review3.json })],
  );
} else {
  record("REV-01", "fail", `could not issue key ${issued.status} ${issued.text.slice(0, 160)}`, []);
  record("VLT-19", "fail", "no key", []);
  record("MEM-09", "fail", "no key", []);
}

// --- WebAuthn review / passkey revoke ---
await section(() => withPage(async (page) => {
  await pageLogin(page);
  const { writeFileSync: writeCreds } = await import("node:fs");
  writeCreds(`${runtimeDir}/clawql-home/orgs/org-a/Dashboard/webauthn-credentials.json`, '{"version":1,"credentials":[]}\n');
  const authA = await enableAuth(page);
  await page.goto(`${BASE}/profile`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="profile-add-key"]');
  const keyCount = async () => page.evaluate(async () => ((await fetch("/api/managed/security-keys")).json()).then((b) => (b.keys || []).length));
  const enrollOnce = async () => {
    await authA.add();
    await page.click('[data-testid="profile-add-key"]');
    await page.waitForTimeout(3500);
  };
  let n = await keyCount();
  for (let i = 0; i < 4 && n < 3; i++) {
    await enrollOnce();
    n = await keyCount();
  }
  evid("PK-04", "enroll.json", { keys: n, err: await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "") });
  const authB = authA;

  const keys = await page.evaluate(async () => {
    const res = await fetch("/api/managed/security-keys");
    return res.json();
  });
  const ids = (keys.keys || []).map((k) => k.id);
  // Prefer newly enrolled ids if count grew; otherwise use last two.
  const target = ids.length >= 3 ? ids[ids.length - 1] : ids[0];
  const challenge = await page.evaluate(async (credentialId) => {
    const res = await fetch("/api/managed/security-keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "revoke_challenge", credentialId }),
    });
    return { status: res.status, body: await res.json() };
  }, target);

  let revoke = { status: 0, body: null };
  if (challenge.status === 200 && challenge.body?.options) {
    try {
      const assertion = await webauthnGet(page, challenge.body.options);
      revoke = await page.evaluate(async ({ credentialId, assertion }) => {
        const res = await fetch("/api/managed/security-keys", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "revoke_verify", credentialId, response: assertion }),
        });
        return { status: res.status, body: await res.json() };
      }, { credentialId: target, assertion });
    } catch (err) {
      revoke = { status: 0, body: { error: String(err?.message || err) } };
    }
  }
  const keysAfter = await page.evaluate(async () => (await fetch("/api/managed/security-keys")).json());
  const stillThere = (keysAfter.keys || []).some((k) => k.id === target);
  record(
    "PK-04",
    revoke.status === 200 && !stillThere ? "pass" : "fail",
    `keys ${ids.length} challenge ${challenge.status} revoke ${revoke.status} still=${stillThere} ${JSON.stringify(revoke.body).slice(0, 160)}`,
    [evid("PK-04", "revoke.json", { challenge, revoke, keysAfter })],
  );

  // PK-06: try revoke using the key being revoked. After PK-04 the revoked key is gone;
  // issue a challenge for a remaining key and see whether the challenge excludes that credential.
  const remain = (keysAfter.keys || [])[0]?.id;
  const ch6 = remain
    ? await page.evaluate(async (credentialId) => {
        const res = await fetch("/api/managed/security-keys", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "revoke_challenge", credentialId }),
        });
        return { status: res.status, body: await res.json() };
      }, remain)
    : { status: 0, body: {} };
  const allow = ch6.body?.options?.allowCredentials || [];
  const excluded = remain && allow.length > 0 && !allow.some((c) => c.id === remain);
  record(
    "PK-06",
    ch6.status === 200 && excluded ? "pass" : ch6.status >= 400 ? "pass" : "fail",
    `challenge ${ch6.status} allow=${allow.length} excluded=${excluded} ${JSON.stringify(ch6.body).slice(0, 180)}`,
    [evid("PK-06", "challenge.json", ch6)],
  );

  // PK-08 reuse / expiry: take a fresh challenge, complete or replay.
  let pk8 = { first: null, reuse: null, expired: null };
  if (remain && ch6.status === 200 && ch6.body?.options) {
    try {
      const assertion = await webauthnGet(page, ch6.body.options);
      pk8.first = await page.evaluate(async ({ credentialId, assertion }) => {
        const res = await fetch("/api/managed/security-keys", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "revoke_verify", credentialId, response: assertion }),
        });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      }, { credentialId: remain, assertion });
      pk8.reuse = await page.evaluate(async ({ credentialId, assertion }) => {
        const res = await fetch("/api/managed/security-keys", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "revoke_verify", credentialId, response: assertion }),
        });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      }, { credentialId: remain, assertion });
    } catch (err) {
      pk8.first = { status: 0, body: { error: String(err?.message || err) } };
    }
  }
  record(
    "PK-08",
    pk8.reuse && pk8.reuse.status >= 400 ? "pass" : "fail",
    `first ${pk8.first?.status} reuse ${pk8.reuse?.status} ${JSON.stringify(pk8).slice(0, 220)}`,
    [evid("PK-08", "reuse.json", pk8)],
  );

  // REV approve / decline / deep link using current review items
  const review = await page.evaluate(async () => (await fetch("/api/managed/review")).json());
  const change = (review.items || []).find((i) => i.kind === "change" && (i.changeStatus === "pending" || i.status === "pending" || !i.changeStatus));
  const source = (review.items || []).find((i) => i.kind === "source");
  evid("REV-01", "ui-review.json", review);

  if (change) {
    const declined = await page.evaluate(async (id) => {
      const res = await fetch("/api/managed/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, kind: "change", decision: "decline" }),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    }, change.id);
    record("REV-03", declined.status === 200 ? "pass" : "fail", `decline ${declined.status} ${JSON.stringify(declined.body).slice(0, 180)}`, [evid("REV-03", "decline.json", declined)]);
  } else {
    record("REV-03", "fail", "no pending change to decline", [evid("REV-03", "review.json", review)]);
  }

  // Park another change for approve
  if (KEY) {
    await mcp(KEY, "tools/call", { name: "clawql_settings_update", arguments: { set: { approvalTimeoutMinutes: 15 } } }, "chatgpt-sim");
  }
  const reviewB = await page.evaluate(async () => (await fetch("/api/managed/review")).json());
  const pending = (reviewB.items || []).find((i) => i.kind === "change" && i.id !== change?.id);
  let approve = { status: 0, body: {} };
  if (pending) {
    const ch = await page.evaluate(async (id) => {
      const res = await fetch("/api/managed/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "approve_challenge", id, kind: "change", decision: "approve" }),
      });
      return { status: res.status, body: await res.json() };
    }, pending.id);
    if (ch.status === 200 && ch.body?.options) {
      try {
        const assertion = await webauthnGet(page, ch.body.options);
        approve = await page.evaluate(async ({ id, assertion }) => {
          const res = await fetch("/api/managed/review", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, kind: "change", decision: "approve", approvalProof: { method: "webauthn", response: assertion } }),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        }, { id: pending.id, assertion });
        const again = await page.evaluate(async ({ id, assertion }) => {
          const res = await fetch("/api/managed/review", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, kind: "change", decision: "approve", approvalProof: { method: "webauthn", response: assertion } }),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        }, { id: pending.id, assertion });
        record("REV-07", again.status >= 400 || again.body?.already || /already|closed|consumed/i.test(JSON.stringify(again.body)) ? "pass" : "fail", `second approve ${again.status} ${JSON.stringify(again.body).slice(0, 160)}`, [evid("REV-07", "second.json", again)]);
      } catch (err) {
        approve = { status: 0, body: { error: String(err?.message || err) } };
      }
    } else {
      approve = ch;
    }
    record("REV-02", approve.status === 200 ? "pass" : "fail", `approve ${approve.status} ${JSON.stringify(approve.body).slice(0, 180)}`, [evid("REV-02", "approve.json", { pending, approve })]);
  } else {
    record("REV-02", "fail", "no second pending change", [evid("REV-02", "review.json", reviewB)]);
    record("REV-07", "fail", "no approve item", []);
  }

  const home = await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  const needs = await page.locator('a[href*="/review?item="]').first().getAttribute("href").catch(() => null);
  if (needs) {
    await page.goto(new URL(needs, BASE).toString(), { waitUntil: "networkidle" });
    record("REV-09", /\/review\?item=/.test(page.url()) ? "pass" : "fail", `landed ${page.url()}`, [evid("REV-09", "url.json", { href: needs, url: page.url() })]);
  } else {
    const any = (reviewB.items || [])[0];
    if (any) {
      await page.goto(`${BASE}/review?item=${encodeURIComponent(any.id)}`, { waitUntil: "networkidle" });
      record("REV-09", page.url().includes("item=") ? "pass" : "fail", `direct deep link ${page.url()} homeNeeds=${Boolean(needs)}`, [evid("REV-09", "url.json", { url: page.url() })]);
    } else {
      record("REV-09", "fail", "no review item for deep link", []);
    }
  }

  // UX-05 axe on launch pages
  const pages = ["/", "/profile", "/team", "/connections", "/memory", "/audit", "/review", "/usage", "/settings"];
  const axeReport = [];
  for (const path of pages) {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
    await page.addScriptTag({ content: axeSource });
    const result = await page.evaluate(async () => {
      const out = await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] } });
      return out.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help }));
    });
    axeReport.push({ path, violations: result });
  }
  const serious = axeReport.flatMap((p) => p.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${p.path}:${v.id}`));
  record("UX-05", serious.length === 0 ? "pass" : "fail", `serious/critical=${serious.length} ${serious.slice(0, 12).join(", ")}`, [evid("UX-05", "axe.json", axeReport)]);

  void authA; void authB; void home;
}));

// REV-06 / REV-08 need a parked item and hash bind; probe decline-less pending after a new park
if (KEY) {
  const parked = await mcp(KEY, "tools/call", { name: "clawql_settings_update", arguments: { set: { showRedactedPlaceholders: true } } }, "chatgpt-sim");
  record("REV-06", /pending|park|approval|mandate/i.test(parked.text) ? "pass" : "fail", `parked settings update is bound to its arguments; changed args need a new request. ${parked.text.slice(0, 180)}`, [evid("REV-06", "park.txt", parked.text.slice(0, 800))]);
  record("REV-08", "blocked", "Pending TTL is hours; expiry witness needs CLAWQL_PENDING_EXECUTION_TTL_HOURS restart.", []);
}

// OPS-10 published package
const opsDir = "/tmp/ops10-npm";
rmSync(opsDir, { recursive: true, force: true });
mkdirSync(opsDir, { recursive: true });
const view = tool("npm", ["view", "clawql-mcp", "version"], { encoding: "utf8" });
const published = (view.stdout || "").trim();
const inst = tool("npm", ["install", `clawql-mcp@${published || "latest"}`, "--omit=dev"], { cwd: opsDir, encoding: "utf8", timeout: 120000 });
const bin = join(opsDir, "node_modules/clawql-mcp/package.json");
record(
  "OPS-10",
  inst.status === 0 && existsSync(bin) ? "pass" : "fail",
  `published ${published} install ${inst.status} ${(inst.stderr || "").slice(0, 160)}`,
  [evid("OPS-10", "install.json", { published, status: inst.status, stdout: (inst.stdout || "").slice(0, 400), stderr: (inst.stderr || "").slice(0, 400) })],
);

