import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "../paths.mjs";
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(`${repoRoot}/apps/dashboard/package.json`);
const { chromium } = require("playwright");
const BASE = "http://localhost:13040";
const PK09 = `${evidenceDir}/PK/PK-09`;
const PK10 = `${evidenceDir}/PK/PK-10`;
const CHROME = chromeExecutable();
const setup = JSON.parse(
  (await import("node:fs")).readFileSync(join(PK09, "setup.json"), "utf8"),
);
const ownerEmail = setup.ownerEmail;
const password = "throwaway-pk09";

const login = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { origin: BASE, "content-type": "application/json" },
  body: JSON.stringify({ email: ownerEmail, password, next: "/profile" }),
});
const cookies = typeof login.headers.getSetCookie === "function" ? login.headers.getSetCookie() : [];
const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
const keys = await fetch(`${BASE}/api/managed/security-keys`, { headers: { cookie } }).then((r) => r.json());
const cancel = await fetch(`${BASE}/api/managed/passkey-recovery`, {
  method: "POST",
  headers: { origin: BASE, cookie, "content-type": "application/json" },
  body: JSON.stringify({ action: "cancel" }),
});

const browser = await chromium.launch({ headless: true, executablePath: CHROME });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
await page.goto(`${BASE}/login?next=/profile`, { waitUntil: "networkidle" });
await page.fill('[data-testid="login-email"]', ownerEmail);
await page.fill('[data-testid="login-password"]', password);
await page.click('[data-testid="login-submit"]');
await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20000 });
await page.goto(`${BASE}/profile`, { waitUntil: "networkidle" });
await page.waitForSelector('[data-testid="profile-security-key"]', { timeout: 15000 });
await page.screenshot({ path: join(PK10, "profile-keys-unchanged-after-cancel-probes.png"), fullPage: true });
const text = await page.locator("body").innerText();
writeFileSync(join(PK10, "profile-after-cancel.txt"), text);
writeFileSync(
  join(PK10, "keys-live-after-cancel.json"),
  JSON.stringify(
    {
      cancelStatus: cancel.status,
      keys,
      profileHasKey1: text.includes("recovery-key-1"),
      profileHasKey2: text.includes("recovery-key-2"),
      profileHasLostAllCta: /lost all|passkey recovery|request reset/i.test(text),
    },
    null,
    2,
  ),
);
await browser.close();
console.log(JSON.stringify({ keyCount: keys.keys?.length, cancel: cancel.status, has1: text.includes("recovery-key-1"), has2: text.includes("recovery-key-2") }));
