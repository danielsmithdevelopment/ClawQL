#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");
const BASE = "http://127.0.0.1:13040";
const CHROME = chromeExecutable();
const DIR = `${evidenceDir}/VLT/VLT-20`;
mkdirSync(DIR, { recursive: true });

const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
await page.goto(`${BASE}/login?next=/connections`, { waitUntil: "networkidle", timeout: 30000 });
await page.fill('[data-testid="login-email"]', "ana@org-a.example");
await page.fill('[data-testid="login-password"]', "throwaway-ana");
await Promise.all([
  page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30000 }).catch(() => null),
  page.click('[data-testid="login-submit"]'),
]);
await page.waitForTimeout(1500);
if (page.url().includes("/login")) {
  await page.screenshot({ path: join(DIR, "login-failed.png"), fullPage: true });
  writeFileSync(join(DIR, "login-failed.txt"), await page.locator("body").innerText());
  throw new Error(`still on login: ${page.url()}`);
}

await page.goto(`${BASE}/connections`, { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
await page.screenshot({ path: join(DIR, "connections-live.png"), fullPage: true });
writeFileSync(join(DIR, "connections-live.txt"), await page.locator("body").innerText());

const connTab = page.locator('[data-testid="connections-tab-connections"]');
if (await connTab.count()) await connTab.click();
await page.waitForTimeout(800);

const rows = page.locator("table tbody tr");
const rowCount = await rows.count();
if (rowCount > 0) {
  await rows.first().click();
  await page.waitForTimeout(800);
}

const groupsTab = page.locator('[data-testid="connections-tab-groups"]');
await page.screenshot({ path: join(DIR, "connections-selected.png"), fullPage: true });

if (await groupsTab.count()) await groupsTab.click();
await page.waitForTimeout(600);
await page.screenshot({ path: join(DIR, "key-groups-live.png"), fullPage: true });

if (await connTab.count()) await connTab.click();
await page.waitForTimeout(800);
if ((await rows.count()) > 0) {
  await rows.first().click();
  await page.waitForTimeout(800);
}
await page.screenshot({ path: join(DIR, "connections-selected-live.png"), fullPage: true });

const controls = await page.evaluate(() => {
  const o = document.querySelector('[data-testid="connections-override-op"]');
  const g = document.querySelector('[data-testid="connections-new-key-group"]');
  return {
    url: location.href,
    sourceLine: [...document.querySelectorAll("p")].map((p) => p.innerText).find((t) => /source/i.test(t)) || null,
    override: o ? { text: o.innerText, title: o.getAttribute("title"), disabled: o.disabled } : null,
    group: g ? { text: g.innerText, title: g.getAttribute("title"), disabled: g.disabled } : null,
    tabs: [...document.querySelectorAll("[data-testid^='connections-tab-']")].map((el) => el.innerText),
    body: document.body.innerText.slice(0, 3000),
  };
});
writeFileSync(join(DIR, "live-controls.json"), JSON.stringify(controls, null, 2));
console.log(JSON.stringify(controls, null, 2));
await browser.close();
