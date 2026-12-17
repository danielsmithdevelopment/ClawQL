#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");

const BASE = "http://localhost:13040";
const WWW = "http://127.0.0.1:13001";
const VIDEO_DIR = `${runtimeDir}/videos-slow`;
const ART = `${evidenceDir}`;
mkdirSync(VIDEO_DIR, { recursive: true });

async function withVideo(mp4Name, fn) {
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromeExecutable(),
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 800 } },
  });
  const page = await context.newPage();
  try {
    await fn(page, context);
  } finally {
    const video = page.video();
    await context.close();
    await browser.close();
    const src = await video.path();
    const webm = `${ART}/${mp4Name.replace(/\.mp4$/, "")}.webm`;
    copyFileSync(src, webm);
    const out = `${ART}/${mp4Name}`;
    const ff = spawnSync(
      "ffmpeg",
      ["-y", "-i", webm, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "baseline", "-movflags", "+faststart", "-an", out],
      { stdio: "inherit" },
    );
    if (ff.status !== 0) throw new Error(`ffmpeg failed for ${mp4Name}`);
    console.log("saved", out);
  }
}

async function pause(page, ms = 2200) {
  await page.waitForTimeout(ms);
}

async function login(page) {
  await page.goto(`${BASE}/login?next=/`, { waitUntil: "networkidle" });
  await pause(page, 1200);
  await page.fill('[data-testid="login-email"]', "ana@org-a.example");
  await page.fill('[data-testid="login-password"]', "throwaway-ana");
  await pause(page, 800);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
  await pause(page, 1500);
}

await withVideo("walkthrough_auth_profile_passkeys.mp4", async (page) => {
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await pause(page, 1500);
  await page.fill('[data-testid="login-email"]', "ana@org-a.example");
  await page.fill('[data-testid="login-password"]', "throwaway-ana");
  await pause(page, 1000);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
  await pause(page, 1800);
  await page.goto(`${BASE}/profile`, { waitUntil: "networkidle" });
  await pause(page, 2500);
  await page.locator('[data-testid="profile-security-keys"]').scrollIntoViewIfNeeded();
  await pause(page, 2500);
  await page.locator('[data-testid="profile-sessions"]').scrollIntoViewIfNeeded();
  await pause(page, 2500);
});

await withVideo("walkthrough_team_members.mp4", async (page) => {
  await login(page);
  await page.goto(`${BASE}/team`, { waitUntil: "networkidle" });
  await pause(page, 2500);
  await page.mouse.wheel(0, 500);
  await pause(page, 2000);
});

await withVideo("walkthrough_connections_and_gateway.mp4", async (page) => {
  await login(page);
  await page.goto(`${BASE}/connections`, { waitUntil: "networkidle" });
  await pause(page, 2500);
  await page.mouse.wheel(0, 400);
  await pause(page, 1800);
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await pause(page, 2500);
});

await withVideo("walkthrough_memory_audit_review.mp4", async (page) => {
  await login(page);
  for (const path of ["/memory", "/audit", "/review"]) {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
    await pause(page, 2500);
    await page.mouse.wheel(0, 350);
    await pause(page, 1500);
  }
});

await withVideo("walkthrough_usage_settings_home.mp4", async (page) => {
  await login(page);
  for (const path of ["/", "/usage", "/settings"]) {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
    await pause(page, 2500);
    await page.mouse.wheel(0, 300);
    await pause(page, 1200);
  }
});

await withVideo("walkthrough_marketing_pages.mp4", async (page) => {
  for (const path of ["/", "/pricing/", "/privacy/", "/privacy-policy/", "/signup/", "/security/", "/data-handling/"]) {
    await page.goto(`${WWW}${path}`, { waitUntil: "networkidle" });
    await pause(page, 2200);
    await page.mouse.wheel(0, 400);
    await pause(page, 1000);
  }
});

await withVideo("walkthrough_status_and_inference.mp4", async (page) => {
  await page.goto(`${BASE}/api/status`, { waitUntil: "networkidle" });
  await pause(page, 2500);
  const chat = await page.evaluate(async () => {
    const res = await fetch("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "staging-echo", messages: [{ role: "user", content: "show inference" }] }),
    });
    return await res.text();
  });
  await page.setContent(`<pre style="font:18px/1.4 sans-serif;padding:24px;white-space:pre-wrap">${chat.replace(/[<>&]/g, "")}</pre>`);
  await pause(page, 3000);
});
