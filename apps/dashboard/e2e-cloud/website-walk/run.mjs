#!/usr/bin/env node
/**
 * T34: a new person goes from the website to a cited answer about their own PDF.
 *
 *   run.mjs            the whole walk, from the website's home page. The two website
 *                      sign-up fixes are applied only in the temporary site copy.
 *   run.mjs --console  the console part only. The account is made without the website,
 *                      so a pass says nothing about website sign-up. CI runs this.
 *
 * One browser, production builds, on-screen controls only. See README.md.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect as baseExpect } from "@playwright/test";

import { assertHarnessOff } from "../journey/lib/guards.mjs";
import { assertContainerNoHarness, containerLogs } from "../journey/lib/ops.mjs";
import { notesFromMessages, questionFromMessages } from "./fakes/model-provider.mjs";
import { signUpWithoutWebsite, startCheckoutStandIn } from "./lib/checkout-stand-in.mjs";
import { ANSWER_PAGE, newAnswerWord, QUESTION, writeCustomerPdf } from "./lib/customer-pdf.mjs";
import { person, showPointer } from "./lib/person.mjs";
import { serveSite } from "./lib/static-site.mjs";
import { buildWebsites, openSignupEnv, shippedSourceRefusesSignup } from "./lib/website-build.mjs";

const expect = baseExpect.configure({ timeout: 20_000 });
const here = dirname(fileURLToPath(import.meta.url));
const results = join(here, "results");
const modelLog = join(here, "../journey/results/fakes/model-provider.jsonl");

const consoleUrl = "http://127.0.0.1:23040";
const gatewayUrl = "http://127.0.0.1:28080";
const supabaseUrl = "http://127.0.0.1:29999";
const checkoutUrl = "http://127.0.0.1:23091";
const websiteUrl = "http://127.0.0.1:23100";
const shippedUrl = "http://127.0.0.1:23101";

async function readEnvFile(path) {
  const text = await readFile(path, "utf8").catch(() => {
    throw new Error("Run website-walk/boot.sh first.");
  });
  return Object.fromEntries(
    text
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
  );
}

const fromWebsite = !process.argv.includes("--console");
const report = {
  start: fromWebsite ? "website" : "console",
  coversWebsiteSignUp: fromWebsite,
  startedAt: new Date().toISOString(),
  passed: false,
  steps: [],
};

async function step(name, page, run) {
  const startedAt = Date.now();
  const entry = { name, result: "fail" };
  report.steps.push(entry);
  try {
    const evidence = await run();
    Object.assign(entry, { result: "pass", ms: Date.now() - startedAt, evidence });
    console.log(`pass  ${name}  ${entry.ms} ms${evidence ? `  ${JSON.stringify(evidence)}` : ""}`);
  } catch (cause) {
    entry.ms = Date.now() - startedAt;
    entry.error = cause instanceof Error ? cause.message : String(cause);
    entry.url = page.url();
    entry.alerts = await page
      .getByRole("alert")
      .allInnerTexts()
      .catch(() => []);
    await page.screenshot({ path: join(results, "stuck.png") }).catch(() => {});
    console.error(`FAIL  ${name}\n${entry.error}\nat ${entry.url}\non screen: ${entry.alerts}`);
    throw cause;
  }
}

async function main() {
  assertHarnessOff();
  await mkdir(results, { recursive: true });
  await assertContainerNoHarness("clawql-journey-console");
  await assertContainerNoHarness("clawql-journey-gateway");

  const auth = await readEnvFile(join(here, "../journey/results/.supabase-auth.env"));
  const walk = await readEnvFile(join(results, ".walk.env"));
  const anonKey = auth.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const siteEnv = openSignupEnv({ supabaseUrl, anonKey, consoleUrl, checkoutUrl });

  const servers = [];
  if (fromWebsite) {
    const sites =
      process.env.CLAWQL_WALK_SKIP_SITE_BUILD === "1"
        ? { shipped: join(results, "site-shipped"), open: join(results, "site-open") }
        : await buildWebsites({ workDir: results, env: siteEnv });
    servers.push(await serveSite(sites.open, 23100), await serveSite(sites.shipped, 23101));
  }
  const checkout = await startCheckoutStandIn({
    port: 23091,
    gatewayUrl,
    supabaseUrl,
    consoleUrl,
    anonKey,
    provisionToken: walk.CLAWQL_WALK_PROVISION_TOKEN,
  });
  servers.push(checkout.server);

  const tag = randomBytes(4).toString("hex");
  const email = `robin-${tag}@harborlane.example`;
  const password = `Walk-${randomBytes(9).toString("base64url")}`;
  const answerWord = newAnswerWord();
  const pdfName = `harbor-lane-handbook-${tag}.pdf`;
  const pdfPath = join(results, pdfName);

  const size = { width: 1360, height: 860 };
  const browser = await chromium.launch();
  await writeCustomerPdf(browser, pdfPath, answerWord);
  const videoDir = join(results, "video");
  await rm(videoDir, { recursive: true, force: true });

  try {
    if (fromWebsite) {
      const visitor = await browser.newPage();
      await step("The shipped website keeps hosted sign-up closed", visitor, async () => {
        assert(shippedSourceRefusesSignup(siteEnv), "the build guard must refuse to open sign-up");
        await visitor.goto(shippedUrl);
        await visitor.getByRole("link", { name: "Get started", exact: true }).first().click();
        await expect(visitor).toHaveURL(/\/signup\/$/);
        await expect(
          visitor.getByRole("button", { name: /waitlist|request/i }).first()
        ).toBeVisible();
        await expect(visitor.locator("input[type=password]")).toHaveCount(0);
      });
      await visitor.close();
    }

    const context = await browser.newContext({
      viewport: size,
      recordVideo: { dir: videoDir, size },
    });
    await context.addInitScript(showPointer);
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const me = person(page);
    const console_ = [];
    page.on("console", (m) => m.type() === "error" && console_.push(m.text()));
    const checklistItem = (id) => page.getByTestId(`first-run-item-${id}`);
    const goHome = () => me.click(page.getByTestId("managed-nav-home"));

    try {
      if (fromWebsite) {
        await step("Website: open the home page and choose Get started", page, async () => {
          await page.goto(websiteUrl);
          await me.look();
          await me.click(page.getByRole("link", { name: "Get started", exact: true }).first());
          await expect(page.getByLabel("Organization name")).toBeVisible();
        });

        await step("Website: create an account", page, async () => {
          await me.type(page.getByLabel("Organization name"), "Harbor Lane Storage");
          await me.type(page.getByLabel("Work email"), email);
          await me.type(page.getByLabel("Password"), password);
          await me.click(page.getByRole("button", { name: /Create account/ }));
          await expect(
            page.getByRole("heading", { name: /Stripe checkout go here/ })
          ).toBeVisible();
          assert.equal(checkout.state.refusals, 1, "the real checkout must refuse to sell a plan");
        });
      } else {
        await step("NOT COVERED: website sign-up (account made directly)", page, async () => {
          const url = await signUpWithoutWebsite({
            supabaseUrl,
            anonKey,
            checkoutUrl,
            consoleUrl,
            email,
            password,
            orgName: "Harbor Lane Storage",
          });
          assert.equal(checkout.state.refusals, 1, "the real checkout must refuse to sell a plan");
          await page.goto(url);
        });
      }

      await step("NOT COVERED: plan choice and Stripe (test stand-in)", page, async () => {
        await me.look(1500);
        await me.click(page.getByRole("button", { name: "Continue with the internal test plan" }));
        await expect(page.getByTestId("login-page")).toBeVisible();
        assert.equal(checkout.state.orgIds.length, 1);
      });

      await step("Console: sign in and land on the first-run checklist", page, async () => {
        await me.type(page.getByTestId("login-email"), email);
        await me.type(page.getByTestId("login-password"), password);
        await me.click(page.getByTestId("login-submit"));
        await expect(page.getByTestId("first-run-checklist")).toBeVisible();
        await expect(page.getByTestId("first-run-checklist-progress")).toHaveText(
          "0 of 5 complete"
        );
        await me.look(1500);
      });

      await step("Checklist: add a model key", page, async () => {
        await me.click(page.getByTestId("first-run-action-model_or_computer"));
        await me.click(page.getByTestId("connections-add"));
        await me.click(page.getByTestId("add-connection-provider-openai"));
        await me.click(page.getByTestId("add-connection-submit"));
        await expect(page.getByTestId("connection-openai")).toBeVisible();
        await me.click(page.getByTestId("connections-add-account"));
        await me.type(page.getByTestId("add-account-handle"), "Company key");
        await me.type(
          page.getByTestId("add-account-secret"),
          `sk-walk-${randomBytes(16).toString("hex")}`
        );
        await me.click(page.getByTestId("add-account-submit"));
        await me.click(page.getByTestId("add-account-done"));
        await goHome();
        await expect(checklistItem("model_or_computer")).toHaveAttribute("data-done", "true");
      });

      await step("Checklist: choose where documents may go", page, async () => {
        await me.click(page.getByTestId("first-run-action-document_policy"));
        await me.click(page.getByLabel("Allow these providers"));
        await me.click(
          page.getByTestId("document-data-policy-providers").getByLabel("OpenAI", { exact: true })
        );
        await me.click(page.getByTestId("document-data-policy-save"));
        await expect(page.getByTestId("document-data-policy-saved")).toBeVisible();
        await goHome();
        await expect(checklistItem("document_policy")).toHaveAttribute("data-done", "true");
      });

      await step("Checklist: upload a PDF and wait until it is read", page, async () => {
        const read = page.getByTestId("documents-row").filter({ hasText: pdfName });
        await me.click(page.getByTestId("first-run-action-upload_and_ask"));
        await me.chooseFile(page.getByTestId("documents-upload-files-btn"), pdfPath);
        await expect(read).toContainText("Ready", { timeout: 180_000 });
        assert.match(await containerLogs("clawql-journey-docling"), /\/v1\/convert\/file/);
        await me.look();
        return { document: (await read.innerText()).replace(/\s+/g, " ") };
      });

      const reply = page
        .getByTestId("agent-chat-transcript")
        .locator("[data-testid^=agent-chat-citation-]");
      await step("Ask a question and get a finished, cited answer", page, async () => {
        await goHome();
        await me.click(page.getByTestId("first-run-action-upload_and_ask"));
        await me.type(page.getByTestId("agent-chat-composer"), QUESTION);
        await me.click(page.getByTestId("agent-chat-send"));
        const chat = page.getByTestId("agent-chat-transcript");
        await expect(chat).toContainText(answerWord, { timeout: 60_000 });
        await expect(chat).toContainText("Cloud turn completed");
        await expect(chat.getByText("Cut off", { exact: true })).toHaveCount(0);
        await expect(page.getByTestId("agent-chat-stop")).toHaveCount(0);
        await expect(reply).toHaveCount(1);
        await expect(reply, "the answer must be on screen, not scrolled away").toBeInViewport();
        await me.click(page.getByTestId("agent-chat-sources-toggle"));
        await expect(page.getByTestId("agent-chat-sources-list")).toContainText(
          `p. ${ANSWER_PAGE}`
        );
        await me.look(1500);
        return {
          answerWord,
          sources: await page.getByTestId("agent-chat-sources-list").innerText(),
        };
      });

      await step("The answer came from the PDF, not the question", page, async () => {
        const requests = (await readFile(modelLog, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((r) => r.path.endsWith("/chat/completions") && r.body.includes(answerWord))
          .map((r) => JSON.parse(r.body).messages);
        assert(requests.length > 0, "the model never received the page with the answer");
        for (const messages of requests) {
          assert(!questionFromMessages(messages).includes(answerWord));
          assert(notesFromMessages(messages).some((n) => n.body.includes(answerWord)));
        }
      });

      await step("Open the source at the cited page", page, async () => {
        await me.click(reply);
        await expect(page.getByTestId("pdf-source-page-indicator")).toHaveText(
          new RegExp(`${pdfName} · Page ${ANSWER_PAGE} of 3$`)
        );
        await expect(page.getByTestId("pdf-source-error")).toHaveCount(0);
        const highlight = page.getByTestId("pdf-source-highlight").first();
        await expect(highlight).toBeVisible();
        await highlight.scrollIntoViewIfNeeded();
        const inked = await page.getByTestId("pdf-source-canvas").evaluate((canvas) => {
          const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
          let dark = 0;
          for (let i = 0; i < data.length; i += 4) if (data[i] < 90 && data[i + 3] > 200) dark += 1;
          return dark;
        });
        assert(inked > 500, `the source page looks blank (${inked} dark pixels)`);
        await page.screenshot({ path: join(results, "source.png") });
        await me.look(2500);
        return { page: ANSWER_PAGE, inked };
      });

      await step("Checklist ticks the finished steps", page, async () => {
        await goHome();
        await expect(checklistItem("upload_and_ask")).toHaveAttribute("data-done", "true");
        await expect(page.getByTestId("first-run-checklist-progress")).toHaveText(
          "3 of 5 complete"
        );
        await me.look(1500);
      });
      report.passed = true;
    } finally {
      report.browserErrors = console_;
      await context.close();
      await copyFile(await page.video().path(), join(results, "walk.webm"));
    }
  } finally {
    report.finishedAt = new Date().toISOString();
    await writeFile(join(results, "walk.json"), `${JSON.stringify(report, null, 2)}\n`);
    await browser.close();
    for (const server of servers) server.close();
  }
}

main().then(
  () => console.log(fromWebsite ? "website-walk-ok" : "console-walk-ok (website not covered)"),
  (cause) => {
    console.error(cause);
    process.exitCode = 1;
  }
);
