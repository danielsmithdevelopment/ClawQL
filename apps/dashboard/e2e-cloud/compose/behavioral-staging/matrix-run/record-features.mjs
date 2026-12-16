#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");

const BASE = "http://localhost:13040";
const WWW = "http://127.0.0.1:13001";
const ART = `${evidenceDir}`;
const VIDEO_DIR = `${runtimeDir}/videos`;
mkdirSync(VIDEO_DIR, { recursive: true });
mkdirSync(ART, { recursive: true });

const results = [];
function rec(id, status, notes) {
  results.push({ id, status, notes });
}

async function withVideo(name, fn) {
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromeExecutable(),
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 800 } },
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  try {
    await fn(page, context);
  } finally {
    const video = page.video();
    await context.close();
    await browser.close();
    if (video) {
      const src = await video.path();
      const dest = join(ART, `${name}.webm`);
      const { copyFileSync } = await import("node:fs");
      copyFileSync(src, dest);
      console.log("saved", dest);
    }
  }
}

async function login(page, email = "ana@org-a.example", password = "throwaway-ana") {
  await page.goto(`${BASE}/login?next=/`, { waitUntil: "networkidle" });
  await page.fill('[data-testid="login-email"]', email);
  await page.fill('[data-testid="login-password"]', password);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 15000 });
}

async function enableVirtualAuthenticator(page) {
  const client = await page.context().newCDPSession(page);
  await client.send("WebAuthn.enable");
  const { authenticatorId } = await client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "usb",
      hasResidentKey: false,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { client, authenticatorId };
}

await withVideo("auth_profile_login_sessions_passkeys", async (page) => {
  await login(page);
  await page.goto(`${BASE}/profile`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="profile-sessions"]', { timeout: 10000 });
  const sessions = await page.locator('[data-testid="profile-session"]').count();
  rec("AUTH-13", sessions >= 1 ? "pass" : "fail", `profile sessions listed n=${sessions}`);

  const { client } = await enableVirtualAuthenticator(page);
  await page.click('[data-testid="profile-add-key"]');
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-testid="profile-add-key"]');
    return btn && !/Waiting/.test(btn.textContent || "");
  }, { timeout: 20000 }).catch(() => undefined);
  const keysAfterFirst = await page.locator('[data-testid="profile-security-key"]').count();
  const err1 = await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "");
  rec("PK-01", keysAfterFirst >= 1 && !err1 ? "pass" : "fail", `first passkey keys=${keysAfterFirst} err=${err1 || ""}`);

  await page.click('[data-testid="profile-add-key"]');
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-testid="profile-add-key"]');
    return btn && !/Waiting/.test(btn.textContent || "");
  }, { timeout: 20000 }).catch(() => undefined);
  const keysAfterSecond = await page.locator('[data-testid="profile-security-key"]').count();
  const err2 = await page.locator('[data-testid="profile-add-key-error"]').textContent().catch(() => "");
  rec("PK-02", keysAfterSecond >= 2 ? "pass" : "fail", `second passkey keys=${keysAfterSecond} err=${err2 || ""}`);

  if (keysAfterSecond >= 2) {
    page.once("dialog", (d) => d.accept());
    const revoke = page.locator('[data-testid="profile-revoke-key"]').first();
    if (await revoke.count()) {
      await revoke.click();
      await page.waitForTimeout(4000);
    }
    const afterRevoke = await page.locator('[data-testid="profile-security-key"]').count();
    rec("PK-04", afterRevoke < keysAfterSecond ? "pass" : "fail", `revoke remaining=${afterRevoke}`);
    rec("PK-07", afterRevoke >= 1 ? "pass" : "fail", `two-key remainder ${afterRevoke}`);
  } else {
    rec("PK-04", "fail", "second key did not enroll");
    rec("PK-07", "blocked", "need two keys first");
  }
  void client;
});

await withVideo("team_invite_roles_and_members", async (page) => {
  await login(page);
  await page.goto(`${BASE}/team`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  const body = await page.locator("body").innerText();
  rec("TEAM-UI", /Team|Invite|member/i.test(body) ? "pass" : "fail", "Team page rendered");
});

await withVideo("connections_keys_and_gateway", async (page) => {
  await login(page);
  await page.goto(`${BASE}/connections`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await page.goto(`${BASE}/gateway`, { waitUntil: "networkidle" }).catch(() => undefined);
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1000);
});

await withVideo("memory_audit_and_review", async (page) => {
  await login(page);
  for (const path of ["/memory", "/audit", "/review"]) {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(1200);
  }
});

await withVideo("usage_settings_status_home", async (page) => {
  await login(page);
  for (const path of ["/", "/usage", "/settings", "/profile"]) {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(1200);
  }
  await page.goto(`${WWW}/status/`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
});

await withVideo("website_privacy_pricing_signup", async (page) => {
  for (const path of ["/", "/pricing/", "/privacy/", "/privacy-policy/", "/signup/", "/security/", "/data-handling/", "/status/"]) {
    await page.goto(`${WWW}${path}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(800);
  }
});

await withVideo("inference_mcp_and_status_api", async (page) => {
  await page.goto(`${BASE}/api/status`, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  const statusText = await page.locator("body").innerText();
  rec("GW-13-UI", /gateway|console/.test(statusText) ? "pass" : "fail", statusText.slice(0, 200));
  const chat = await page.evaluate(async () => {
    const res = await fetch("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "staging-echo", messages: [{ role: "user", content: "video-prompt" }] }),
    });
    return { status: res.status, body: await res.text() };
  });
  rec("INF-02-UI", chat.status === 200 ? "pass" : "fail", chat.body.slice(0, 180));
});

writeFileSync(join(ART, "behavioral-tests/_staging/video-run.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
