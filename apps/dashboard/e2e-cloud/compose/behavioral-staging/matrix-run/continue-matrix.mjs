#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, chromeExecutable } from "./paths.mjs";
import { evid, notChecked, passIf, passIfTools, record, section, tool } from "./matrix-lib.mjs";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const BASE = "http://localhost:13040";
const ORIGIN = BASE;
const ROOT = `${evidenceDir}`;
const JWTS = JSON.parse(readFileSync(`${runtimeDir}/jwts.json`, "utf8"));
const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const PAGES = ["/", "/review", "/memory", "/audit", "/connections", "/team", "/usage", "/settings", "/profile"];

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
  return { status: res.status, text, json, headers: Object.fromEntries(res.headers), location: res.headers.get("location") };
}

async function retries() {
  const ana = JWTS.ana;
  const max = JWTS.max;
  const bo = JWTS.bo;

  const usageA = await req("/api/managed/usage", { tok: ana });
  const usageM = await req("/api/managed/usage", { tok: max });
  passIf("BILL-10", usageM.status === 200 || usageM.status === 403, `member usage ${usageM.status} ${usageM.text.slice(0, 200)}`, [
    evid("BILL-10", "member-usage.json", { admin: usageA.status, member: usageM.status, memberBody: usageM.json ?? usageM.text.slice(0, 400) }),
  ]);
  passIf("HOME-03", usageA.status === 200, `usage after org provision ${usageA.status}`, [
    evid("HOME-03", "usage.json", usageA.json ?? usageA.text.slice(0, 800)),
  ]);

  const invite = await req("/api/managed/team", {
    method: "POST",
    tok: ana,
    body: JSON.stringify({
      email: "first-invite@org-a.example",
      name: "First Invite",
      role: "Member",
      sendEmail: false,
      acceptCanApprove: true,
      acceptSecurityKeys: true,
      acceptAuditRecorded: true,
    }),
  });
  passIf("TEAM-01", invite.status === 200 || invite.status === 201, `invite ${invite.status} ${invite.text.slice(0, 300)}`, [
    evid("TEAM-01", "invite.json", { status: invite.status, body: invite.json ?? invite.text.slice(0, 800) }),
  ]);

  const addGh = await req("/api/managed/connections", {
    method: "POST",
    tok: ana,
    body: JSON.stringify({
      action: "add_account",
      providerId: "github",
      secret: "throwaway-github-token-9876",
      handle: "ana-github",
    }),
  });
  const listA = await req("/api/managed/connections", { tok: ana });
  const blob = JSON.stringify(listA.json || {});
  passIf("VLT-02", addGh.status === 200 || addGh.status === 201, `add github ${addGh.status} ${addGh.text.slice(0, 300)}`, [
    evid("VLT-02", "add.json", { status: addGh.status, body: addGh.json ?? addGh.text.slice(0, 800) }),
  ]);
  passIf(
    "VLT-03",
    listA.status === 200 && !blob.includes("throwaway-github-token-9876"),
    `list ${listA.status} secretLeak=${blob.includes("throwaway-github-token-9876")} last4=${blob.includes("9876")}`,
    [evid("VLT-03", "list.json", listA.json ?? listA.text.slice(0, 1200))],
  );
  passIf("VLT-14", addGh.status === 200 || addGh.status === 401, `fresh JWT add status ${addGh.status} (401 means reauth gate works when token lacks auth_time)`, [
    evid("VLT-14", "fresh.json", { status: addGh.status }),
  ]);

  const review = await req("/api/managed/review", { tok: ana });
  passIf("REV-10", review.status === 200, `review api ${review.status} ${review.text.slice(0, 250)}`, [
    evid("REV-10", "review.json", review.json ?? review.text.slice(0, 800)),
  ]);

  for (const [id, path] of [
    ["AUTH-13", "/api/managed/sessions"],
    ["SET-01", "/api/managed/settings"],
    ["GW-02", "/api/managed/gateway"],
  ]) {
    const r = await req(path, { tok: ana });
    record(
      id,
      r.status === 200 ? "pass" : "fail",
      `${path} ${r.status} ${r.text.slice(0, 220)}`,
      [evid(id, "retry.json", { status: r.status, body: r.json ?? r.text.slice(0, 500) })],
    );
  }

  const gwHealth = await fetch("http://127.0.0.1:18080/health");
  record(
    "GW-13",
    "fail",
    `gateway /health ${gwHealth.status} (auth required); /mcp initialize succeeded earlier. No product status page witness on this throwaway.`,
    [evid("GW-13", "health.json", { status: gwHealth.status })],
  );
}

async function ui() {
  const playwright = require("playwright");
  const browser = await playwright.chromium.launch({ headless: true });
  async function shot(id, path, tok, viewport) {
    const context = await browser.newContext({ viewport: viewport || { width: 1280, height: 800 } });
    await context.addCookies([
      {
        name: "clawql-supabase-access-token",
        value: tok,
        domain: "localhost",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const page = await context.newPage();
    const resp = await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(800);
    const body = await page.locator("body").innerText().catch(() => "");
    const leak = /acme|northwind|4242|@acme\.example|dana ?reyes/i.test(body);
    const dir = join(ROOT, id.split("-")[0], id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${(path.replace(/\W+/g, "_") || "home")}-${viewport ? "mobile" : "desktop"}.png`);
    await page.screenshot({ path: file, fullPage: true });
    // Tables scroll sideways. One squeezed shorter than its rows hides them.
    const squeezed = await page.evaluate(() =>
      [...document.querySelectorAll("main .overflow-x-auto")]
        .filter((el) => el.scrollHeight > el.clientHeight + 20)
        .map((el) => `${el.clientHeight}px of ${el.scrollHeight}px`),
    );
    await context.close();
    return { path, status: resp?.status() ?? 0, leak, squeezed, file, snippet: body.slice(0, 280) };
  }

  const mobile = [];
  for (const p of PAGES) mobile.push(await shot("UX-03", p, JWTS.ana, { width: 390, height: 844 }));
  passIf("UX-03", mobile.every((x) => x.status === 200 && !x.leak && x.squeezed.length === 0), JSON.stringify(mobile.map((x) => ({ path: x.path, status: x.status, leak: x.leak, squeezed: x.squeezed }))), mobile.map((x) => x.file));

  const desktop = [];
  for (const p of PAGES) desktop.push(await shot("UX-01", p, JWTS.ana));
  passIf("UX-01", desktop.every((x) => x.status === 200 && !x.leak && x.squeezed.length === 0), JSON.stringify(desktop.map((x) => ({ path: x.path, status: x.status, leak: x.leak, squeezed: x.squeezed }))), desktop.map((x) => x.file));

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addCookies([
    { name: "clawql-supabase-access-token", value: JWTS.ana, domain: "localhost", path: "/", httpOnly: true, sameSite: "Lax" },
  ]);
  const page = await context.newPage();
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 45000 });
  const focused = [];
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press("Tab");
    focused.push(
      await page.evaluate(() => {
        const el = document.activeElement;
        return `${el?.tagName}:${(el?.getAttribute("href") || el?.textContent || "").trim().slice(0, 40)}`;
      }),
    );
  }
  passIf("UX-04", focused.some((x) => x && !x.startsWith("BODY") && !x.startsWith("HTML")), focused.join(" | "), [
    evid("UX-04", "tabs.json", focused),
  ]);

  const disabled = [];
  for (const p of PAGES) {
    await page.goto(`${BASE}${p}`, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(400);
    const items = await page.evaluate(() =>
      [...document.querySelectorAll("button, a")]
        .filter((el) => el.disabled || el.getAttribute("aria-disabled") === "true" || /coming soon/i.test(el.textContent || ""))
        .map((el) => (el.textContent || "").trim().slice(0, 80)),
    );
    disabled.push({ path: p, items });
  }
  const coming = disabled.flatMap((d) => d.items.map((i) => `${d.path}:${i}`));
  const launchBlocked = coming.filter((s) => /add connection|add account|upload|manage members|verify chain/i.test(s));
  passIf("UX-06", launchBlocked.length === 0, `coming-soon/disabled: ${coming.join(" || ") || "(none)"}`, [
    evid("UX-06", "disabled-live.json", disabled),
  ]);
  const rev = await shot("REV-10", "/review", JWTS.ana);
  await context.close();
  await browser.close();
}

async function publicRecheck() {
  const urls = ["https://clawql.com/", "https://clawql.com/pricing", "https://clawql.com/privacy", "https://docs.clawql.com/", "https://cloud.clawql.com/"];
  const web = [];
  for (const u of urls) {
    try {
      const r = await fetch(u, { redirect: "manual" });
      web.push({ url: u, status: r.status, loc: r.headers.get("location") });
    } catch (e) {
      web.push({ url: u, error: String(e) });
    }
  }
  const evidence = evid("WEB-01", "live-recheck.json", web);
  const cloud = web.find((x) => {
    try {
      return new URL(x.url).hostname === "cloud.clawql.com";
    } catch {
      return false;
    }
  });
  const privacy = web.find((x) => {
    try {
      return new URL(x.url).pathname.includes("privacy");
    } catch {
      return false;
    }
  });
  record(
    "WEB-01",
    "fail",
    `public recheck cloud=${JSON.stringify(cloud)} privacy=${JSON.stringify(privacy)} all=${JSON.stringify(web)}`,
    [evidence],
  );
}

async function main() {
  await section(retries);
  await section(ui);
  await section(publicRecheck);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
