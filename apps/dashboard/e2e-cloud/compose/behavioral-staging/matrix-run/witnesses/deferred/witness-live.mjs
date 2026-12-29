#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../../paths.mjs";
import { evid, record as recordRow, section, tool } from "../../matrix-lib.mjs";
/**
 * Live witness for deferred Cloud Launch rows. No git, no run-results.json.
 * Does not restart shared services or start a second gateway replica.
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");

const BASE = "http://localhost:13040";
const GW = "http://127.0.0.1:18080";
const ROOT = `${evidenceDir}`;
const CHROME = chromeExecutable();
const REPORT = `${evidenceDir + '/witness-reports'}/deferred/report-live.json`;
mkdirSync(`${evidenceDir + '/witness-reports'}/deferred`, { recursive: true });

const rows = [];

function evidDir(id) {
  const section = id.split("-")[0];
  const dir = join(ROOT, section, id);
  mkdirSync(dir, { recursive: true });
  return dir;
}


function record(id, when, expected, status, notes, evidence_paths) {
  const row = {
    id,
    when,
    expected,
    status,
    notes,
    evidence_paths,
    at: new Date().toISOString(),
  };
  rows.push(row);
  recordRow(id, status, notes, evidence_paths);
}

function cookieHeaderFromLogin(headers) {
  const got = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  return got.map((c) => c.split(";")[0]).join("; ");
}

async function loginApi() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: {
      origin: BASE,
      host: "localhost:13040",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email: "ana@org-a.example", password: "throwaway-ana", next: "/" }),
    redirect: "manual",
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, cookie: cookieHeaderFromLogin(res.headers) };
}

async function apiGet(path, cookie) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { cookie, origin: BASE },
    redirect: "manual",
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* binary or html */
  }
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    disposition: res.headers.get("content-disposition"),
    location: res.headers.get("location"),
    text,
    json,
    byteLength: buf.length,
  };
}

async function uiLogin(page) {
  await page.goto(`${BASE}/login?next=/`, { waitUntil: "networkidle", timeout: 30000 });
  await page.fill('[data-testid="login-email"]', "ana@org-a.example");
  await page.fill('[data-testid="login-password"]', "throwaway-ana");
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 25000 });
  await page.waitForTimeout(800);
}

function sidebarLabels(text) {
  return text;
}

async function shot(page, id, name) {
  const p = join(evidDir(id), name);
  await page.screenshot({ path: p, fullPage: true });
  return p;
}

function control(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    return {
      text: (el.innerText || el.textContent || "").trim(),
      title: el.getAttribute("title"),
      disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true",
      tag: el.tagName,
    };
  }, selector);
}

async function fetchText(url) {
  const res = await fetch(url, { redirect: "follow" });
  const text = await res.text();
  return { status: res.status, url: res.url, text, contentType: res.headers.get("content-type") };
}

/**
 * Pass when a control that is not part of launch is absent from a page that did
 * load for a signed-in admin. A control that is visible, enabled or not, fails.
 */
async function controlNotShown(id, path, heading, { labels, testids, open = [] }) {
  await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(900);
  const paths = [];
  const shown = [];
  const texts = [];
  const look = async (name) => {
    paths.push(await shot(page, id, `${name}.png`));
    texts.push(await page.locator("body").innerText());
    shown.push(
      ...(await page.evaluate(
        ({ labels, testids }) =>
          [...document.querySelectorAll("button, a, [role=button], [data-testid]")]
            .filter((el) => {
              const text = (el.innerText || el.textContent || "").trim();
              return (
                testids.includes(el.getAttribute("data-testid")) ||
                (el.matches("button, a, [role=button]") && labels.some((l) => new RegExp(l, "i").test(text)))
              );
            })
            .map((el) => ({
              text: (el.innerText || el.textContent || "").trim().slice(0, 80),
              title: el.getAttribute("title"),
              testid: el.getAttribute("data-testid"),
              disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true",
            })),
        { labels, testids },
      )),
    );
  };
  await look("page");
  const tabs = [];
  for (const label of open) {
    const tab = page
      .getByRole("tab", { name: label })
      .or(page.getByRole("button", { name: label }))
      .or(page.getByRole("link", { name: label }));
    const found = await tab.count();
    tabs.push({ label: String(label), found });
    if (!found) continue;
    await tab.first().click();
    await page.waitForTimeout(600);
    await look(`tab-${tabs.length}`);
  }
  const loaded = new URL(page.url()).pathname === path && texts.every((t) => heading.test(t));
  const comingSoon = texts.some((t) => /coming soon/i.test(t));
  paths.push(evid(id, "controls.json", { loaded, shown, tabs, comingSoon }), evid(id, "page.txt", texts.join("\n---\n")));
  record(
    id,
    "Later",
    "Control is not shown at launch",
    loaded && shown.length === 0 && !comingSoon ? "pass" : "fail",
    `loaded=${loaded} shown=${JSON.stringify(shown)} comingSoon=${comingSoon} tabs=${JSON.stringify(tabs)}`,
    paths,
  );
}

const replicaCount = tool("bash", ["-lc", "pgrep -af 'clawql-mcp-http.mjs' | grep -v pgrep | wc -l"]).stdout.trim();

const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();

const login = await loginApi();
evid("AUTH-18", "login-api.json", { status: login.status, json: login.json, cookiePresent: Boolean(login.cookie) });

await uiLogin(page);
const homeUrl = page.url();
const homeText = await page.locator("body").innerText();
const sidebarText = await page.locator("nav, aside, [data-testid='sidebar']").first().innerText().catch(async () => {
  return page.locator("body").innerText();
});

// AUD-09
await section(async () => {
  const id = "AUD-09";
  const paths = [];
  const unauth = await apiGet("/org/audit/export", "");
  const exp = await apiGet("/org/audit/export?format=json", login.cookie);
  const zip = await apiGet("/org/audit/export", login.cookie);
  await page.goto(`${BASE}/audit`, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  paths.push(await shot(page, id, "audit.png"));
  const button = await control(page, '[data-testid="audit-export-chain"]');
  paths.push(
    evid(id, "export.json", {
      unauth: unauth.status,
      json: { status: exp.status, keys: Object.keys(exp.json || {}), entries: (exp.json?.entries || []).length, error: exp.json?.error },
      zip: { status: zip.status, contentType: zip.contentType, disposition: zip.disposition, bytes: zip.byteLength },
      button,
    }),
  );
  const signedOutRefused = unauth.status === 401 || (unauth.status === 307 && /\/login/.test(unauth.location || ""));
  const real =
    signedOutRefused &&
    exp.status === 200 &&
    zip.status === 200 &&
    /zip/.test(zip.contentType || "") &&
    /attachment/.test(zip.disposition || "") &&
    zip.byteLength > 500;
  const hidden = !button;
  record(
    id,
    "Later",
    "Not shown, or a real export",
    hidden || (real && !button.disabled) ? "pass" : "fail",
    `button=${JSON.stringify(button)} signedOut=${unauth.status} json=${exp.status} zip=${zip.status} ${zip.contentType} bytes=${zip.byteLength} ${exp.json?.error || ""}`,
    paths,
  );
});

// AUTH-18
await section(async () => {
  const id = "AUTH-18";
  const paths = [];
  const loginPage = await context.newPage();
  await loginPage.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await loginPage.waitForTimeout(500);
  paths.push(await shot(loginPage, id, "login.png"));
  const loginBody = await loginPage.locator("body").innerText();
  paths.push(evid(id, "login.txt", loginBody));
  const ssoBtns = await loginPage.locator("[data-testid^='login-sso-']").evaluateAll((els) =>
    els.map((el) => ({
      testid: el.getAttribute("data-testid"),
      text: (el.innerText || "").trim(),
      href: el.getAttribute("href"),
      disabled: el.disabled === true,
    })),
  );
  paths.push(evid(id, "login-sso-buttons.json", ssoBtns));

  const ssoStart = await fetch(`${BASE}/api/auth/sso?provider=azure&next=/`, {
    redirect: "manual",
    headers: { origin: BASE },
  });
  const ssoBody = await ssoStart.text();
  paths.push(
    evid(id, "sso-start.json", {
      status: ssoStart.status,
      location: ssoStart.headers.get("location"),
      body: ssoBody.slice(0, 1500),
    }),
  );

  await page.goto(`${BASE}/settings?section=signin`, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  const signinTab = page.getByRole("button", { name: /Sign-in/i }).or(page.getByText("Sign-in & security"));
  if (await signinTab.count()) {
    await signinTab.first().click().catch(() => {});
    await page.waitForTimeout(400);
  }
  paths.push(await shot(page, id, "settings-signin.png"));
  const settingsText = await page.locator("body").innerText();
  paths.push(evid(id, "settings-signin.txt", settingsText));

  await page.goto(`${BASE}/team`, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  paths.push(await shot(page, id, "team.png"));
  const teamText = await page.locator("body").innerText();
  paths.push(evid(id, "team.txt", teamText));
  await loginPage.close();

  const salesCopy = /sales-assisted/i.test(settingsText) && /SSO|SAML|single sign-on/i.test(settingsText);
  const teamSales = /sales-assisted|SSO|SAML/i.test(teamText);
  const e2eWorked = false; // observed: no completed SAML sign-in
  const pass = e2eWorked || salesCopy;
  record(
    id,
    "Later",
    "Works end to end or is clearly sales-only",
    pass ? "pass" : "fail",
    `e2e=${e2eWorked} settingsSalesCopy=${salesCopy} teamMentionsSso=${teamSales} ssoStart=${ssoStart.status} loc=${ssoStart.headers.get("location")} buttons=${JSON.stringify(ssoBtns)}`,
    paths,
  );
});

// BILL-13
await section(async () => {
  const id = "BILL-13";
  await controlNotShown(id, "/usage", /usage|billing/i, {
    labels: ["team budget", "hard stop"],
    testids: ["usage-team-budgets-edit", "usage-hard-stop"], open: [/Payment/i],
  });
});

// EVT-06
await section(async () => {
  const id = "EVT-06";
  const paths = [];
  let jsz = null;
  try {
    jsz = JSON.parse(tool("curl", ["-sS", "--max-time", "3", "http://127.0.0.1:18422/jsz?streams=true"]).stdout);
  } catch (e) {
    jsz = { error: String(e) };
  }
  const natsHealth = tool("curl", ["-sS", "--max-time", "3", "http://127.0.0.1:18422/healthz"]).stdout;
  const gwLogTail = existsSync(`${runtimeDir}/logs/gateway.log`)
    ? readFileSync(`${runtimeDir}/logs/gateway.log`, "utf8").slice(-4000)
    : "";
  const replicaProcs = tool("bash", ["-lc", "pgrep -af 'clawql-mcp-http.mjs' | grep -v pgrep || true"]).stdout;
  const ss = tool("bash", ["-lc", "ss -lntp | grep 18080 || true"]).stdout;
  paths.push(
    evid(id, "replica-and-jetstream.json", {
      replicaCount: Number(replicaCount),
      replicaProcs,
      listen18080: ss,
      natsHealth,
      jetstream: jsz,
      note: "Did not start a second replica because port 18080 is already held.",
    }),
  );
  paths.push(evid(id, "gateway-log-tail.txt", gwLogTail));
  const n = Number(replicaCount);
  const blocked = n < 2;
  record(
    id,
    "Before scaling",
    "Each event processed once",
    blocked ? "blocked" : "fail",
    blocked
      ? `Only ${n} gateway replica(s) on :18080; JetStream streams=${jsz?.streams ?? "unknown"} consumers=${jsz?.consumers ?? "unknown"}. Two-replica JetStream once-processing was not observed. Second replica was not started.`
      : `Two replicas present but once-processing was not demonstrated in this witness.`,
    paths,
  );
});

// GW-09
await section(async () => {
  const id = "GW-09";
  const paths = [];
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1000);
  paths.push(await shot(page, id, "home.png"));
  const text = await page.locator("body").innerText();
  paths.push(evid(id, "home.txt", text));
  const homeApi = await apiGet("/api/managed/home", login.cookie);
  paths.push(evid(id, "home-api.json", { status: homeApi.status, json: homeApi.json, text: homeApi.text.slice(0, 4000) }));
  let keys = [];
  try {
    keys = JSON.parse(readFileSync(`${runtimeDir}/clawql-home/orgs/org-a/Auth/api-keys.json`, "utf8")).keys || [];
  } catch {
    keys = [];
  }
  const now = Date.now();
  const aged = keys.filter((k) => {
    const last = Date.parse(k.lastUsedAt || k.createdAt || 0);
    return Number.isFinite(last) && now - last >= 30 * 24 * 3600 * 1000 && !k.revokedAt;
  });
  paths.push(
    evid(id, "key-ages.json", {
      liveKeys: keys.filter((k) => !k.revokedAt).length,
      aged30dUnused: aged.map((k) => ({ id: k.id, label: k.label, lastUsedAt: k.lastUsedAt, createdAt: k.createdAt })),
      newestCreatedAt: keys.map((k) => k.createdAt).sort().at(-1),
    }),
  );
  const flagged = /unused for 30|30\+ days|stale key|unused key|not used in 30/i.test(text);
  const pass = flagged && aged.length > 0;
  record(
    id,
    "Later",
    "Flagged on Home",
    pass ? "pass" : "fail",
    `homeFlag=${flagged} aged30dKeys=${aged.length} (staging keys are hours old). Home text unused-match=${/unused/i.test(text)}. Expected Home flag was not observed.`,
    paths,
  );
});

// GW-14
await section(async () => {
  const id = "GW-14";
  const paths = [];
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  paths.push(await shot(page, id, "sidebar-home.png"));
  const side = await page.locator("body").innerText();
  paths.push(evid(id, "sidebar-home.txt", side));
  const navText = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll("a, nav, aside")];
    return nodes.map((n) => ({ tag: n.tagName, href: n.getAttribute("href"), text: (n.innerText || "").trim().slice(0, 80) }));
  });
  paths.push(evid(id, "nav-links.json", navText));
  const hiddenHrefs = ["/gateway", "/automations", "/skills"];
  const sidebarShows = hiddenHrefs.filter((h) => navText.some((n) => n.href === h && n.text));
  const sidebarLabelsPresent = ["Gateway", "Automations", "Skills"].filter((label) =>
    navText.some((n) => n.tag === "A" && new RegExp(`^${label}$`, "i").test(n.text)),
  );

  const pageNotes = [];
  for (const href of hiddenHrefs) {
    await page.goto(`${BASE}${href}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(900);
    const name = href.slice(1);
    paths.push(await shot(page, id, `${name}.png`));
    const body = await page.locator("body").innerText();
    paths.push(evid(id, `${name}.txt`, body));
    const unavailable = /this page is not available/i.test(body);
    const hasComingSoonControl = /coming soon/i.test(body);
    pageNotes.push({
      href,
      url: page.url(),
      unavailable,
      bodyHasComingSoon: hasComingSoonControl,
      titleLine: body.split("\n").slice(0, 12),
      excerpt: body.slice(0, 500),
    });
  }
  paths.push(evid(id, "direct-urls.json", pageNotes));
  const hidden = sidebarShows.length === 0 && sidebarLabelsPresent.length === 0;
  const directUnavailable = pageNotes.every((p) => p.unavailable && !p.bodyHasComingSoon);
  const pass = hidden && directUnavailable;
  record(
    id,
    "Later",
    "Hidden from sidebar; direct URL says the page is not available",
    pass ? "pass" : "fail",
    `hidden=${hidden} sidebarHrefs=${JSON.stringify(sidebarShows)} sidebarLabels=${JSON.stringify(sidebarLabelsPresent)} directUnavailable=${directUnavailable} pages=${JSON.stringify(pageNotes.map((p) => ({ href: p.href, unavailable: p.unavailable, bodyHasComingSoon: p.bodyHasComingSoon, first: p.titleLine[0] })))}`,
    paths,
  );
});

// PK-11
await section(async () => {
  const id = "PK-11";
  await controlNotShown(id, "/profile", /security keys|passkey/i, {
    labels: ["^rename"],
    testids: [],
  });
});

// REV-12
await section(async () => {
  const id = "REV-12";
  await controlNotShown(id, "/review", /review/i, {
    labels: ["new rule"],
    testids: [], open: [/polic/i],
  });
});

// SET-04
await section(async () => {
  const id = "SET-04";
  await controlNotShown(id, "/settings", /settings/i, {
    labels: ["add (egress|domain|host|webhook)", "edit retention"],
    testids: ["settings-retention-edit", "settings-add-egress"], open: [/Data & privacy/i, /Network/i],
  });
});

// TEAM-18
await section(async () => {
  const id = "TEAM-18";
  await controlNotShown(id, "/team", /team/i, {
    labels: ["edit approvers"],
    testids: ["team-edit-approvers"],
  });
});

// VLT-20
await section(async () => {
  const id = "VLT-20";
  await controlNotShown(id, "/connections", /connections/i, {
    labels: ["new key group", "override an operation"],
    testids: ["connections-new-key-group", "connections-override-op"], open: [/Key groups/i, /^Connections/i],
  });
});

await context.close();

// WEB-08 public + local www
await section(async () => {
  const id = "WEB-08";
  const paths = [];
  const live = await fetchText("https://clawql.com/benchmarks/");
  paths.push(
    evid(id, "live-page.json", {
      status: live.status,
      url: live.url,
      contentType: live.contentType,
      bytes: live.text.length,
      videoTags: (live.text.match(/<video/gi) || []).length,
      mp4: /\\.mp4/i.test(live.text),
      webmAsset: /\\.webm/i.test(live.text),
      youtube: /youtube/i.test(live.text),
      vimeo: /vimeo/i.test(live.text),
      walkthrough: /walkthrough video/i.test(live.text),
    }),
  );
  paths.push(evid(id, "live-benchmarks.html", live.text.slice(0, 200000)));
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const p = await ctx.newPage();
  await p.goto("https://clawql.com/benchmarks/", { waitUntil: "domcontentloaded", timeout: 45000 });
  await p.waitForTimeout(2000);
  paths.push(await shot(p, id, "live-benchmarks.png"));
  const liveDom = await p.evaluate(() => ({
    videos: [...document.querySelectorAll("video")].map((v) => ({ src: v.currentSrc || v.src, sources: [...v.querySelectorAll("source")].map((s) => s.src) })),
    iframes: [...document.querySelectorAll("iframe")].map((f) => f.src),
    walkthroughText: /walkthrough video/i.test(document.body.innerText),
    headings: [...document.querySelectorAll("h1,h2")].map((h) => h.innerText.trim()).slice(0, 20),
  }));
  paths.push(evid(id, "live-dom.json", liveDom));
  const liveText = await p.locator("body").innerText();
  paths.push(evid(id, "live-benchmarks.txt", liveText.slice(0, 8000)));

  let local = { running: false };
  for (const port of [3000, 3100, 4173, 4321, 8080]) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/benchmarks`, { redirect: "manual", signal: AbortSignal.timeout(1500) });
      local = { running: true, port, status: r.status };
      break;
    } catch {
      /* not running */
    }
  }
  paths.push(evid(id, "local-www.json", local));
  await ctx.close();

  const realVideo =
    liveDom.videos.some((v) => v.src || (v.sources || []).some(Boolean)) ||
    liveDom.iframes.some((s) => /youtube|vimeo|\.mp4|\.webm/i.test(s || ""));
  const sectionGone = !liveDom.walkthroughText && liveDom.videos.length === 0;
  const pass = realVideo || sectionGone;
  record(
    id,
    "Before announcement",
    "Real video or section removed",
    pass ? "pass" : "fail",
    `liveStatus=${live.status} realVideo=${realVideo} sectionGone=${sectionGone} walkthroughText=${liveDom.walkthroughText} videoCount=${liveDom.videos.length} localWww=${JSON.stringify(local)}`,
    paths,
  );
});

// WEB-09
await section(async () => {
  const id = "WEB-09";
  const paths = [];
  const log = [];
  async function step(name, fn) {
    try {
      const result = await fn();
      log.push({ name, ok: true, ...result });
      return result;
    } catch (e) {
      log.push({ name, ok: false, error: String(e) });
      return { error: String(e) };
    }
  }

  const docsCloud = await step("open published cloud guide", async () => {
    const r = await fetchText("https://docs.clawql.com/getting-started/cloud/");
    const title = (r.text.match(/<title>([^<]+)/i) || [])[1] || "";
    const hasGuide =
      /signup to first mcp/i.test(r.text) ||
      /cloud\.clawql\.com/i.test(r.text) ||
      /Issue your first API key/i.test(r.text);
    return {
      status: r.status,
      url: r.url,
      title,
      hasGuide,
      snippet: r.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 800),
    };
  });
  paths.push(evid(id, "docs-cloud.json", docsCloud));

  const docsStart = await step("open published getting started", async () => {
    const r = await fetchText("https://docs.clawql.com/getting-started/");
    const title = (r.text.match(/<title>([^<]+)/i) || [])[1] || "";
    const text = r.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    return {
      status: r.status,
      url: r.url,
      title,
      mentionsCloudSignup: /clawql\.com\/signup|signup to first/i.test(text),
      mentionsCloudHost: /cloud\.clawql\.com/i.test(text),
      snippet: text.slice(0, 1200),
    };
  });
  paths.push(evid(id, "docs-getting-started.json", docsStart));

  const signup = await step("open clawql.com/signup", async () => {
    const r = await fetchText("https://clawql.com/signup/");
    const text = r.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    return {
      status: r.status,
      url: r.url,
      waitlist: /waitlist|early access/i.test(text),
      checkout: /checkout|stripe/i.test(text),
      snippet: text.slice(0, 1200),
    };
  });
  paths.push(evid(id, "signup.json", signup));

  const cloudHost = await step("resolve console host from guide", async () => {
    try {
      const r = await fetch("https://cloud.clawql.com/", { redirect: "follow", signal: AbortSignal.timeout(8000) });
      return { reachable: true, status: r.status, url: r.url };
    } catch (e) {
      return { reachable: false, error: String(e) };
    }
  });
  paths.push(evid(id, "cloud-host.json", cloudHost));

  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const p = await ctx.newPage();
  await p.goto("https://docs.clawql.com/getting-started/cloud/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await p.waitForTimeout(1500);
  paths.push(await shot(p, id, "docs-cloud.png"));
  await p.goto("https://docs.clawql.com/getting-started/", { waitUntil: "domcontentloaded", timeout: 45000 });
  await p.waitForTimeout(1500);
  paths.push(await shot(p, id, "docs-getting-started.png"));
  await p.goto("https://clawql.com/signup/", { waitUntil: "domcontentloaded", timeout: 45000 });
  await p.waitForTimeout(1500);
  paths.push(await shot(p, id, "signup.png"));
  await ctx.close();

  const failing = [];
  if (!docsCloud?.hasGuide) failing.push("Published docs URL /getting-started/cloud/ does not contain the signup-to-first-MCP guide");
  if (signup?.waitlist && !signup?.checkout) failing.push("Public signup is waitlist/early-access; a disposable new org cannot be provisioned from the published path");
  if (!cloudHost?.reachable) failing.push("Guide console host cloud.clawql.com is not reachable from this VM");
  failing.push("Did not substitute throwaway staging for the published production host; that would not be following the published guide");

  paths.push(evid(id, "run-log.json", { log, failing }));
  record(
    id,
    "Before announcement",
    "Following the guide on a new org works",
    "fail",
    failing.join(" | "),
    paths,
  );
});

await browser.close();

const report = {
  at: new Date().toISOString(),
  environment: {
    console: BASE,
    gateway: GW,
    replicaCount: Number(replicaCount),
    ana: "ana@org-a.example",
    origin: BASE,
  },
  rows,
};
writeFileSync(REPORT, JSON.stringify(report, null, 2));
console.log("WROTE", REPORT);
console.log(JSON.stringify(rows.map((r) => ({ id: r.id, status: r.status })), null, 2));
