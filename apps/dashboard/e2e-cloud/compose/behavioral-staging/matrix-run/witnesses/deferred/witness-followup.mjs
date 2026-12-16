#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");
const BASE = "http://127.0.0.1:13040";
const CHROME = chromeExecutable();

function dir(id) {
  const p = join(`${evidenceDir}`, id.split("-")[0], id);
  mkdirSync(p, { recursive: true });
  return p;
}

const loginRes = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { origin: BASE, host: "127.0.0.1:13040", "content-type": "application/json" },
  body: JSON.stringify({ email: "ana@org-a.example", password: "throwaway-ana", next: "/" }),
});
if (!loginRes.ok) throw new Error(`login ${loginRes.status} ${await loginRes.text()}`);
const setCookies = loginRes.headers.getSetCookie?.() || [];
const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
await context.addCookies(
  setCookies.map((raw) => {
    const [pair] = raw.split(";");
    const eq = pair.indexOf("=");
    return {
      name: pair.slice(0, eq),
      value: pair.slice(eq + 1),
      url: BASE,
      httpOnly: /httponly/i.test(raw),
      secure: false,
      sameSite: "Lax",
    };
  }),
);
const page = await context.newPage();
await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
if (page.url().includes("/login")) throw new Error(`session cookie not accepted: ${page.url()}`);

// GW-14 decision sites + control titles
await page.goto(`${BASE}/gateway`, { waitUntil: "networkidle" });
await page.waitForTimeout(700);
const sitesTab = page.getByRole("tab", { name: /Decision sites/i }).or(page.getByText(/Decision sites/i));
if (await sitesTab.count()) await sitesTab.first().click();
await page.waitForTimeout(500);
await page.screenshot({ path: join(dir("GW-14"), "gateway-decision-sites.png"), fullPage: true });
const gwControls = await page.evaluate(() =>
  [...document.querySelectorAll("button")].map((b) => ({
    text: (b.innerText || "").trim(),
    title: b.getAttribute("title"),
    disabled: b.disabled,
    testid: b.getAttribute("data-testid"),
  })),
);
writeFileSync(join(dir("GW-14"), "gateway-controls.json"), JSON.stringify(gwControls, null, 2));

for (const href of ["/automations", "/skills", "/sessions"]) {
  await page.goto(`${BASE}${href}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(700);
  const name = href.slice(1);
  await page.screenshot({ path: join(dir("GW-14"), `${name}-viewport.png`) });
  const controls = await page.evaluate(() =>
    [...document.querySelectorAll("button")].map((b) => ({
      text: (b.innerText || "").trim(),
      title: b.getAttribute("title"),
      disabled: b.disabled,
      testid: b.getAttribute("data-testid"),
    })),
  );
  writeFileSync(join(dir("GW-14"), `${name}-controls.json`), JSON.stringify(controls, null, 2));
}

// VLT-20 connections override
await page.goto(`${BASE}/connections`, { waitUntil: "networkidle" });
await page.waitForTimeout(900);
const connTab = page.getByRole("tab", { name: /Connections/i }).or(page.getByText(/^Connections \d/));
if (await connTab.count()) await connTab.first().click();
await page.waitForTimeout(700);
const firstRow = page.locator("table tbody tr").first();
if (await firstRow.count()) await firstRow.click();
await page.waitForTimeout(700);
await page.screenshot({ path: join(dir("VLT-20"), "connections-detail.png"), fullPage: true });
const vltControls = await page.evaluate(() => {
  const override = document.querySelector('[data-testid="connections-override-op"]');
  const group = document.querySelector('[data-testid="connections-new-key-group"]');
  const buttons = [...document.querySelectorAll("button")].map((b) => ({
    text: (b.innerText || "").trim(),
    title: b.getAttribute("title"),
    disabled: b.disabled,
    testid: b.getAttribute("data-testid"),
  }));
  return {
    override: override
      ? { text: override.innerText, title: override.getAttribute("title"), disabled: override.disabled }
      : null,
    group: group ? { text: group.innerText, title: group.getAttribute("title"), disabled: group.disabled } : null,
    buttons,
    body: document.body.innerText.slice(0, 2500),
  };
});
writeFileSync(join(dir("VLT-20"), "followup-controls.json"), JSON.stringify(vltControls, null, 2));
writeFileSync(join(dir("VLT-20"), "connections-detail.txt"), vltControls.body);

// TEAM-18 edit approvers screenshot
await page.goto(`${BASE}/team`, { waitUntil: "networkidle" });
await page.waitForTimeout(800);
await page.screenshot({ path: join(dir("TEAM-18"), "team-approvers.png"), fullPage: true });
const teamControls = await page.evaluate(() => {
  const el = document.querySelector('[data-testid="team-edit-approvers"]');
  return {
    edit: el ? { text: el.innerText, title: el.getAttribute("title"), disabled: el.disabled } : null,
    bodyTail: document.body.innerText.slice(-1200),
  };
});
writeFileSync(join(dir("TEAM-18"), "followup.json"), JSON.stringify(teamControls, null, 2));

// BILL-13 hover titles
await page.goto(`${BASE}/usage`, { waitUntil: "networkidle" });
const pay = page.getByText(/Payment/i);
if (await pay.count()) await pay.first().click();
await page.waitForTimeout(700);
const hard = page.locator('[data-testid="usage-hard-stop"]');
if (await hard.count()) await hard.hover();
await page.screenshot({ path: join(dir("BILL-13"), "usage-payment-viewport.png") });
const bill = await page.evaluate(() => ({
  hard: (() => {
    const el = document.querySelector('[data-testid="usage-hard-stop"]');
    return el ? { title: el.getAttribute("title"), disabled: el.disabled, label: el.parentElement?.innerText } : null;
  })(),
  team: (() => {
    const el = document.querySelector('[data-testid="usage-team-budgets-edit"]');
    return el ? { text: el.innerText, title: el.getAttribute("title"), disabled: el.disabled } : null;
  })(),
}));
writeFileSync(join(dir("BILL-13"), "followup-controls.json"), JSON.stringify(bill, null, 2));

// WEB-08 viewport
const www = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const wp = await www.newPage();
await wp.goto("https://clawql.com/benchmarks/", { waitUntil: "networkidle", timeout: 45000 });
await wp.waitForTimeout(1500);
await wp.screenshot({ path: join(dir("WEB-08"), "live-benchmarks-viewport.png") });
await wp.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await wp.waitForTimeout(800);
await wp.screenshot({ path: join(dir("WEB-08"), "live-benchmarks-bottom.png") });
const videoSearch = await wp.evaluate(() => ({
  videos: document.querySelectorAll("video").length,
  iframes: [...document.querySelectorAll("iframe")].map((f) => f.src),
  textHasWalkthrough: /walkthrough/i.test(document.body.innerText),
}));
writeFileSync(join(dir("WEB-08"), "followup-dom.json"), JSON.stringify(videoSearch, null, 2));

await context.close();
await www.close();
await browser.close();
console.log(JSON.stringify({ gwControls, vltControls, teamControls, bill, videoSearch }, null, 2));
