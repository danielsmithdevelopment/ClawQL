/**
 * Everyday work on the real screens of a production console, with saved data and no API mocks.
 * Expected results are in docs/release/cloud-behavioral-test-plan.md. Rows are named above each
 * test, not in its title, because the scenario catalog reads ids from titles.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";

import {
  filesHolding,
  startLiveConsole,
  type LiveConsole,
  type LivePerson,
} from "../../helpers/live-console";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

let live: LiveConsole;
let ana: LivePerson;
/** The 10,000-file org. Files left by other tests, listed or hidden, would change its total. */
let bulk: LiveConsole | undefined;

test.beforeAll(async () => {
  live = await startLiveConsole("org_live_work");
  ana = await live.addPerson({ userId: "user-ana", name: "Ana Admin", role: "Org admin" });
  await mkdir(path.join(live.orgHome, "vault"), { recursive: true });
  await writeFile(
    path.join(live.orgHome, "vault", "providers.json"),
    JSON.stringify({ anthropicApiKey: "sk-ant-live-000000000000" })
  );
});

test.afterAll(async () => {
  await live?.close();
  await bulk?.close();
});

async function pdf(pages: readonly string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages)
    doc.addPage([612, 792]).drawText(text, { x: 48, y: 720, size: 12, font });
  return Buffer.from(await doc.save());
}

/** Runs in this process against the console's saved data, as the org's gateway would. */
async function asGateway<T>(run: () => Promise<T>): Promise<T> {
  const names = ["CLAWQL_HOME", "CLAWQL_OBSIDIAN_VAULT_PATH", "CLAWQL_PENDING_STORE"] as const;
  const before = names.map((name) => process.env[name]);
  Object.assign(process.env, {
    CLAWQL_HOME: live.orgHome,
    CLAWQL_OBSIDIAN_VAULT_PATH: live.orgHome,
    CLAWQL_PENDING_STORE: "sqlite",
  });
  try {
    return await run();
  } finally {
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
}

const read = (text: string, page: number, label = "text") => ({
  label,
  text,
  prov: [{ page_no: page }],
});

/** One file of each kind, what its question is, and where the answer's source must lead. */
const CASES = [
  {
    file: "contract.pdf",
    question: "What is the notice period code?",
    word: "ZEPHYR45",
    source: /contract.* · p\. 2/,
  },
  {
    file: "scan.pdf",
    question: "What is the invoice total?",
    word: "SCANTOTAL4500",
    source: /scan/,
    scan: true,
  },
  {
    file: "terms.docx",
    question: "What is the liability cap?",
    word: "WORDCAP12",
    location: "Indemnification",
  },
  {
    file: "budget.xlsx",
    question: "What does hosting cost?",
    word: "SHEETCOST48200",
    location: "Budget 2026",
    alsoLocation: "row 12",
  },
  {
    file: "board.pptx",
    question: "What is the renewal date?",
    word: "SLIDEDATE15",
    location: "Slide 3",
  },
  {
    file: "receipt.png",
    question: "What did the taxi cost?",
    word: "PHOTOTAXI31",
    scan: true,
  },
] as const;

async function prepareFiles() {
  const contract = [
    "General introduction to the agreement between the two companies, with definitions of terms.",
    "Either party may end this agreement. The notice period code is ZEPHYR45, counted in days.",
    "Addresses for billing and for legal notices, and the names of the people who signed.",
  ];
  live.readings.set("contract.pdf", {
    content: {
      pages: { "1": { page_no: 1 }, "2": { page_no: 2 }, "3": { page_no: 3 } },
      texts: contract.map((text, i) => read(text, i + 1)),
    },
  });
  live.readings.set("scan.pdf", {
    content: {
      pages: {
        "1": {
          page_no: 1,
          image: { mimetype: "image/png", uri: `data:image/png;base64,${PNG.toString("base64")}` },
        },
      },
      texts: [read("Invoice total SCANTOTAL4500 due in March.", 1)],
    },
    isScan: true,
  });
  live.readings.set("terms.docx", {
    content: {
      pages: {},
      texts: [
        read("Indemnification", 1, "section_header"),
        read("The liability cap is WORDCAP12 months of fees.", 1),
      ],
    },
  });
  live.readings.set("budget.xlsx", {
    content: {
      body: { children: [{ $ref: "#/groups/0" }] },
      groups: [
        { self_ref: "#/groups/0", name: "sheet: Budget 2026", children: [{ $ref: "#/tables/0" }] },
      ],
      tables: [
        {
          self_ref: "#/tables/0",
          prov: [{ page_no: 1, bbox: { l: 0, t: 11, r: 2, b: 12 } }],
          data: {
            grid: [[{ start_row_offset_idx: 0, text: "Hosting cost" }, { text: "SHEETCOST48200" }]],
          },
        },
      ],
    },
  });
  live.readings.set("board.pptx", {
    content: {
      pages: { "1": { page_no: 1 }, "2": { page_no: 2 }, "3": { page_no: 3 } },
      texts: [
        read("Welcome to the board meeting.", 1),
        read("Revenue summary for the year.", 2),
        read("The renewal date is SLIDEDATE15.", 3),
      ],
    },
  });
  live.readings.set("receipt.png", {
    content: {
      pages: { "1": { page_no: 1 } },
      texts: [read("Taxi cost PHOTOTAXI31 euros.", 1)],
    },
    isScan: true,
  });
  const office = "application/vnd.openxmlformats-officedocument";
  return [
    { name: "contract.pdf", mimeType: "application/pdf", buffer: await pdf(contract) },
    { name: "scan.pdf", mimeType: "application/pdf", buffer: await pdf([" "]) },
    {
      name: "terms.docx",
      mimeType: `${office}.wordprocessingml.document`,
      buffer: Buffer.from("PK word"),
    },
    {
      name: "budget.xlsx",
      mimeType: `${office}.spreadsheetml.sheet`,
      buffer: Buffer.from("PK sheet"),
    },
    {
      name: "board.pptx",
      mimeType: `${office}.presentationml.presentation`,
      buffer: Buffer.from("PK slides"),
    },
    { name: "receipt.png", mimeType: "image/png", buffer: PNG },
    { name: "broken.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 cut") },
  ];
}

const row = (page: Page, name: string) =>
  page.getByTestId("documents-row").filter({ hasText: name });

// POL-01, POL-11, DOC-01, DOC-02, DOC-03, DOC-11
test("documents, from the first upload to an answer with its source", async ({ browser }) => {
  const { page } = await live.open(browser, ana);

  await page.goto("/settings");
  await page.getByTestId("settings-nav").getByRole("button", { name: "Data & privacy" }).click();
  const choice = page.getByTestId("document-data-policy");
  await expect(choice).toContainText("An admin has not chosen yet");
  await expect(choice.getByTestId("document-data-policy-local")).not.toBeChecked();
  await expect(choice.getByTestId("document-data-policy-cloud")).not.toBeChecked();
  await expect(choice.getByTestId("document-data-policy-save")).toBeDisabled();

  await page.goto("/documents");
  await expect(page.getByTestId("documents-empty-state")).toContainText(
    "No documents uploaded yet"
  );
  await page.getByTestId("documents-files-input").setInputFiles(await prepareFiles());
  await expect(page.getByTestId("documents-row")).toHaveCount(CASES.length + 1);
  for (const { file } of CASES) await expect(row(page, file)).toContainText("Ready");
  await expect(row(page, "broken.pdf")).toContainText("Failed");
  await expect(page.getByTestId("documents-failures-panel")).toContainText("broken.pdf");
  await expect(row(page, "scan.pdf")).toContainText("Read from a scan. Check the original.");
  await expect(row(page, "contract.pdf")).not.toContainText("Read from a scan");

  await expect(page.getByTestId("document-data-policy")).toContainText(
    "Uploaded files are stored on Ontologiql's servers."
  );

  // The first upload on Memory asks the admin, with nothing chosen for them.
  await page.goto("/memory");
  await page.getByTestId("memory-upload-input").setInputFiles({
    name: "handbook.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Office hours are nine to five."),
  });
  const asked = page.getByTestId("memory-first-upload-policy");
  await expect(asked).toContainText("Can cloud AI models read your documents?");
  await expect(asked.getByTestId("document-data-policy-local")).not.toBeChecked();
  await expect(asked.getByTestId("document-data-policy-cloud")).not.toBeChecked();
  await expect(asked).toContainText("Uploaded files are stored on Ontologiql's servers.");
  await asked.getByTestId("document-data-policy-cloud").click();
  await asked.getByLabel("Anthropic").check();
  await asked.getByTestId("document-data-policy-save").click();
  await expect(asked).toHaveCount(0);
  await page.goto("/documents");
  await expect(page.getByTestId("documents-row").first()).toBeVisible();
  await expect(page.getByTestId("document-data-policy")).toHaveCount(0);

  live.answerWith((body) => {
    const about = CASES.find((item) => body.includes(item.question));
    if (!about) return "ok";
    return body.includes(about.word) ? `It is ${about.word} [1].` : "I could not find it.";
  });
  for (const item of CASES) {
    await page.goto("/documents");
    await row(page, item.file).getByTestId("documents-ask-link").click();
    await expect(page.getByTestId("agent-chat-attachments")).toContainText(item.file);
    await page.getByTestId("agent-chat-composer").fill(item.question);
    await page.getByTestId("agent-chat-send").click();
    await expect(page.getByText(`It is ${item.word}`)).toBeVisible();
    await expect(page.getByText(CASES[0].question)).toHaveCount(item === CASES[0] ? 1 : 0);
    const scanNotice = page.getByTestId("agent-chat-scan-notice");
    if ("scan" in item) {
      await expect(scanNotice).toHaveText("Read from a scan. Check the original.");
    } else {
      await expect(scanNotice).toHaveCount(0);
    }
    await page.getByTestId("agent-chat-sources-toggle").click();
    const link = page.getByTestId("agent-chat-source-link-1");
    if ("source" in item) await expect(link).toHaveText(item.source);
    await link.click();
    await expect(page).toHaveURL(/\/memory\?note=/);
    if ("location" in item) {
      const location = page.getByTestId("memory-source-location");
      await expect(location).toContainText(item.location);
      if ("alsoLocation" in item) await expect(location).toContainText(item.alsoLocation);
    }
    if (item.file === "contract.pdf") {
      await expect(page.getByTestId("pdf-source-page-indicator")).toContainText("Page 2 of 3");
      await expect(page.getByTestId("pdf-source-highlight").first()).toBeVisible();
    }
    if (item.file === "scan.pdf") {
      const picture = page.getByTestId("memory-scan-page-image");
      await expect(picture).toBeVisible();
      // `complete` is also true for a broken picture, whose width then stays 0.
      await expect(picture).toHaveJSProperty("complete", true);
      expect(await picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(
        0
      );
    }
  }

  // Search, open and delete.
  await page.goto("/documents");
  await page.getByTestId("documents-search-input").fill("budget");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByTestId("documents-row")).toHaveCount(1);
  await row(page, "budget.xlsx").getByTestId("documents-open-link").click();
  await expect(page.getByTestId("memory-original-download")).toBeVisible();
  await page.goto("/documents");
  await row(page, "budget.xlsx").getByTestId("documents-delete-btn").click();
  await row(page, "budget.xlsx").getByTestId("documents-confirm-delete-btn").click();
  await expect(row(page, "budget.xlsx")).toHaveCount(0);
  await expect(row(page, "contract.pdf")).toHaveCount(1);
});

// MEM-01, MEM-02
test("a PDF, a Markdown file, a text file and an agent's note are listed with titles and dates", async ({
  browser,
}) => {
  const { page } = await live.open(browser, ana);
  live.readings.set("lease.pdf", {
    content: {
      pages: { "1": { page_no: 1 } },
      texts: [read("The office lease runs until the end of next year and can be renewed.", 1)],
    },
  });
  const files = [
    { name: "lease.pdf", mimeType: "application/pdf", buffer: await pdf(["Office lease"]) },
    { name: "travel.md", mimeType: "text/markdown", buffer: Buffer.from("# Travel\n\nTrains.") },
    { name: "parking.txt", mimeType: "text/plain", buffer: Buffer.from("Parking is free.") },
  ];
  await page.goto("/memory");
  for (const file of files) {
    await page.getByTestId("memory-upload-input").setInputFiles(file);
    await expect(page.getByTestId("memory-upload")).toBeEnabled();
  }
  const { handleMemoryIngestToolInput } = await import("clawql-memory/plugin");
  const saved = await asGateway(() =>
    handleMemoryIngestToolInput({ title: "Agent finding", insights: "The printer is on floor 2." })
  );
  expect(saved.content[0]!.text).toContain('"ok": true');

  await page.goto("/memory");
  const today = await page.evaluate(() =>
    new Date().toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
  );
  for (const title of [/lease/i, /travel/i, /parking/i, "Agent finding"]) {
    const card = page
      .locator('[data-testid^="memory-result-"]')
      .filter({ has: page.locator("p.font-semibold.text-sm", { hasText: title }) });
    await expect(card).toHaveCount(1);
    await expect(card.locator("time")).toHaveText(today);
  }
});

// REV-01, REV-02, REV-09, REV-10
test("a waiting call shows on Home and in the menu, opens from Home, and clears after a passkey approval", async ({
  browser,
}) => {
  const { page } = await live.open(browser, ana, { passkey: true });
  await page.goto("/review");
  await expect(page.getByTestId("review-empty")).toHaveText("Nothing waiting on you.");
  await expect(page.getByTestId("review-nav-badge")).toHaveCount(0);

  const { parkMandateExecute } = await import("clawql-api");
  const park = (operationId: string, args: Record<string, unknown>) =>
    asGateway(() =>
      parkMandateExecute({
        operationId,
        args,
        risk: {
          level: "HIGH",
          policy: "mandate",
          source: "spec-default",
          reason: "Sends a message outside the company",
        },
        home: live.orgHome,
      })
    );
  const mail = await park("mail.send", { to: "bob@example.com", subject: "Offer" });
  await park("calendar.delete", { id: "evt_1" });

  await page.goto("/");
  await expect(page.getByTestId("review-nav-badge")).toHaveText("2");
  await page.getByTestId(`home-needs-you-${mail.executionId}`).click();
  await expect(page).toHaveURL(new RegExp(`/review\\?item=${mail.executionId}$`));
  await expect(page.getByTestId("review-change-tool")).toHaveText("mail.send");
  await expect(page.getByTestId("review-change-risk")).toHaveText(
    "HIGH. Sends a message outside the company"
  );
  await expect(page.getByTestId("review-change-arguments")).toContainText("bob@example.com");

  await page.goto("/profile");
  await page.getByTestId("profile-add-key").click();
  await expect(page.getByTestId("profile-security-key").first()).toBeVisible();
  await page.goto(`/review?item=${mail.executionId}`);
  await page.getByTestId("review-approve").click();
  await expect(page.getByTestId(`review-item-${mail.executionId}`)).toHaveCount(0);
  await expect(page.getByTestId("review-change-tool")).toHaveText("calendar.delete");
  await page.getByTestId("review-decline").click();
  await expect(page.getByTestId("review-empty")).toHaveText("Nothing waiting on you.");
  await page.goto("/");
  await expect(page.getByTestId("home-empty-needs-you")).toHaveText("Nothing waiting on you.");
  await expect(page.getByTestId("review-nav-badge")).toHaveCount(0);
});

test("deny once lets the agent ask again, deny and block does not until someone lifts it", async ({
  browser,
}) => {
  const { page } = await live.open(browser, ana, { passkey: true });
  const { parkMandateExecute } = await import("clawql-api");
  const ask = (to: string) =>
    asGateway(() =>
      parkMandateExecute({
        operationId: "mail.send",
        args: { to, subject: "Offer" },
        risk: {
          level: "HIGH",
          policy: "mandate",
          source: "spec-default",
          reason: "Sends a message outside the company",
        },
        requester: { scope: "agent-session-1" },
        home: live.orgHome,
      })
    );

  const first = await ask("bob@example.com");
  await page.goto(`/review?item=${first.executionId}`);
  await expect(page.getByTestId("review-change-arguments")).toContainText("bob@example.com");
  await page.getByTestId("review-decline").click();
  await expect(page.getByTestId("review-action-note")).toContainText("Denied once");
  expect((await ask("bob@example.com")).status).toBe("declined");

  const second = await ask("bob@example.com");
  expect(second.status).toBe("mandate_required");
  expect(second.executionId).not.toBe(first.executionId);
  await page.goto(`/review?item=${second.executionId}`);
  await page.getByTestId("review-decline-block").click();
  await expect(page.getByTestId("review-action-note")).toContainText("Denied and blocked");
  expect((await ask("bob@example.com")).status).toBe("blocked");
  expect((await ask("eve@example.com")).status).toBe("mandate_required");

  await page.goto("/review");
  await expect(page.locator('[data-testid^="review-item-"]')).toHaveCount(1);
  await expect(page.getByTestId("review-change-arguments")).toContainText("eve@example.com");
  await page.getByTestId("review-decline").click();
  await expect(page.getByTestId("review-empty")).toBeVisible();

  await page.getByTestId("review-section-blocks").click();
  await expect(page.getByTestId(`review-block-${second.executionId}`)).toContainText(
    "bob@example.com"
  );
  await page.getByTestId(`review-lift-block-${second.executionId}`).click();
  await expect(page.getByTestId("review-blocks-empty")).toBeVisible();
  const third = await ask("bob@example.com");
  expect(third.status).toBe("mandate_required");
  await page.goto(`/review?item=${third.executionId}`);
  await page.getByTestId("review-decline").click();
  await expect(page.getByTestId("review-empty")).toBeVisible();
});

// AUD-02, AUD-03
test("the audit filters return the right rows, and checking the log updates its time on Audit and Home", async ({
  browser,
}) => {
  const { page } = await live.open(browser, ana);
  const change = async (url: string, data: Record<string, unknown>) => {
    const res = await page.request.post(url, { data, headers: { origin: live.origin } });
    expect(res.ok(), await res.text()).toBe(true);
  };
  await change("/api/managed/data-policy", { documents: "local_only", allowedProviders: [] });
  await change("/api/managed/keys", { name: "Audit filter key", scopes: ["memory"] });
  const status = async (testId: string): Promise<string> => {
    await expect(page.getByTestId(testId)).toContainText("Integrity verified");
    return /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/.exec(
      (await page.getByTestId(testId).textContent())!
    )![0];
  };
  await page.goto("/");
  const homeBefore = await status("home-audit-chain-status");
  await page.goto("/audit");
  const rows = page.getByTestId("audit-row");
  await expect(rows.first()).toBeVisible();
  const all = await rows.count();
  const auditBefore = await status("audit-verified");
  await page.waitForTimeout(1_100);
  await page.getByTestId("audit-verify-chain").click();
  await expect(page.getByTestId("audit-verified")).not.toContainText(auditBefore);
  const auditAfter = await status("audit-verified");
  expect(auditAfter > auditBefore).toBe(true);
  await page.goto("/");
  const homeAfter = await status("home-audit-chain-status");
  expect(homeAfter > homeBefore).toBe(true);
  expect(homeAfter >= auditAfter).toBe(true);

  // Two days later, so that "Last 24 hours" has something to leave out.
  await page.clock.setFixedTime(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));
  await page.goto("/audit");
  await expect(rows).toHaveCount(all);
  const action = page.getByLabel("Filter audit by action");
  await action.selectOption("data_policy.update");
  await expect(rows.filter({ hasText: "data_policy.update" })).toHaveCount(await rows.count());
  await expect(rows.filter({ hasText: "documents=local_only" })).toHaveCount(1);
  await action.selectOption("all");

  const actor = page.getByLabel("Filter audit by actor");
  await actor.selectOption(ana.userId);
  const byAna = await rows.count();
  expect(byAna).toBeGreaterThan(0);
  await expect(rows.filter({ hasText: ana.userId })).toHaveCount(byAna);
  await actor.selectOption("all");

  await page.getByLabel(/^Search audit/).fill("audit filter key");
  await expect(rows).toHaveCount(1);
  await page.getByLabel(/^Search audit/).fill("no such entry");
  await expect(page.getByTestId("audit-empty")).toHaveText("No audit entries match your search.");
  await page.getByLabel(/^Search audit/).fill("");

  const range = page.getByLabel("Filter audit by time range");
  await range.selectOption({ label: "Last 24 hours" });
  await expect(page.getByTestId("audit-empty")).toBeVisible();
  await range.selectOption({ label: "Last 7 days" });
  await expect(rows).toHaveCount(all);
});

// DEL-16
test("removing a member asks what happens to their private items, then hands them over or deletes them", async ({
  browser,
}) => {
  const [max, bea, cem] = await Promise.all(
    [
      ["user-max", "Max Member"],
      ["user-bea", "Bea Member"],
      ["user-cem", "Cem Member"],
    ].map(([userId, name]) => live.addPerson({ userId: userId!, name: name!, role: "Member" }))
  );
  for (const [person, word] of [
    [max!, "maxprivateword"],
    [cem!, "cemprivateword"],
  ] as const) {
    const { page } = await live.open(browser, person);
    await page.goto("/memory");
    await page.getByTestId("memory-upload-visibility").getByLabel("Only me").check();
    await page.getByTestId("memory-upload-input").setInputFiles({
      name: "salary-talk.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(`Private: ${word}.`),
    });
    await expect(page.getByText(word).first()).toBeVisible();
  }

  const { page } = await live.open(browser, ana);
  const member = (person: LivePerson) => page.getByRole("row").filter({ hasText: person.email });
  const openRemove = async (person: LivePerson) => {
    await page.goto("/team");
    await member(person).getByRole("button", { name: "Manage" }).click();
    await member(person).getByRole("button", { name: "Remove", exact: true }).click();
    const choice = member(person).getByLabel("What should happen to their private items?");
    await expect(choice).toHaveValue("");
    await expect(
      member(person).getByRole("button", { name: "Remove from organization" })
    ).toBeDisabled();
    return choice;
  };
  const remove = async (person: LivePerson, answer: "delete" | LivePerson) => {
    const choice = await openRemove(person);
    await choice.selectOption(
      answer === "delete" ? { label: "Delete them" } : { label: `Give them to ${answer.email}` }
    );
    await member(person).getByRole("button", { name: "Remove from organization" }).click();
  };

  const badChoice = await openRemove(max!);
  await badChoice.evaluate((element) => {
    const select = element as HTMLSelectElement;
    const option = document.createElement("option");
    option.value = "user-nobody";
    option.textContent = "Give them to nobody@live.example";
    select.appendChild(option);
  });
  await badChoice.selectOption("user-nobody");
  await member(max!).getByRole("button", { name: "Remove from organization" }).click();
  await expect(page.getByTestId("team-invite-error")).toContainText("transfer_target_not_member");
  await expect(member(max!)).toHaveCount(1);
  const stillOwner = await live.open(browser, max!);
  await stillOwner.page.goto("/memory");
  await expect(stillOwner.page.getByText("maxprivateword").first()).toBeVisible();
  await stillOwner.page.context().close();
  await remove(max!, bea!);
  await expect(page.getByTestId("team-invite-notice")).toContainText(`Removed ${max!.email}`);
  await expect(member(max!)).toHaveCount(0);
  await remove(cem!, "delete");
  await expect(page.getByTestId("team-invite-notice")).toContainText(`Removed ${cem!.email}`);

  expect(await filesHolding(live.home, "cemprivateword")).toEqual([]);
  const receiver = await live.open(browser, bea!);
  await receiver.page.goto("/memory");
  await expect(receiver.page.getByText("maxprivateword").first()).toBeVisible();
  await page.goto("/memory");
  await expect(page.locator('[data-testid^="memory-result-"]').first()).toBeVisible();
  await expect(page.getByText("maxprivateword")).toHaveCount(0);
});

// DOC-11
test("Documents stays usable with 10,000 files", async ({ browser }) => {
  bulk = await startLiveConsole("org_live_bulk");
  const admin = await bulk.addPerson({ userId: "user-bulk", name: "Bo Admin", role: "Org admin" });
  const { page } = await bulk.open(browser, admin);
  bulk.readings.set("supplier.docx", {
    content: { pages: {}, texts: [read("The supplier ships on Fridays.", 1)] },
  });
  await page.goto("/documents");
  await page.getByTestId("documents-files-input").setInputFiles({
    name: "supplier.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    buffer: Buffer.from("PK word"),
  });
  await expect(row(page, "supplier.docx")).toContainText("Ready");
  const file = path.join(bulk.orgHome, "Auth", "memory-uploads.json");
  const saved = JSON.parse(await readFile(file, "utf8")) as { uploads: Record<string, unknown>[] };
  const real = saved.uploads.find((upload) => upload.file === "supplier.docx")!;
  const filler = Array.from({ length: 10_000 - saved.uploads.length }, (_, i) => ({
    ...real,
    id: `upl_bulk_${i}`,
    jobId: undefined,
    file: `bulk-${i}.docx`,
    notePath: `Memory/uploads/bulk-${i}.md`,
    sha256: "a".repeat(64),
    originalPath: `Documents/${"a".repeat(64)}.docx`,
  }));
  await writeFile(file, JSON.stringify({ ...saved, uploads: [...filler, ...saved.uploads] }));

  const started = Date.now();
  await page.goto("/documents");
  await expect(page.getByTestId("documents-row")).toHaveCount(50);
  expect(Date.now() - started).toBeLessThan(10_000);
  await expect(page.getByTestId("documents-total-count")).toContainText(/of (10,000|10000)/);
  await page.getByTestId("documents-pagination").getByRole("button", { name: "Next" }).click();
  await expect(page.getByTestId("documents-total-count")).toContainText("51");

  const search = async () => {
    await page.goto("/documents");
    await page.getByTestId("documents-search-input").fill("supplier.docx");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.getByTestId("documents-row")).toHaveCount(1);
  };
  await search();
  await row(page, "supplier.docx").getByTestId("documents-open-link").click();
  await expect(page.getByTestId("memory-original-download")).toBeVisible();
  await search();
  await row(page, "supplier.docx").getByTestId("documents-ask-link").click();
  await expect(page.getByTestId("agent-chat-attachments")).toContainText("supplier.docx");
  await search();
  await row(page, "supplier.docx").getByTestId("documents-delete-btn").click();
  await row(page, "supplier.docx").getByTestId("documents-confirm-delete-btn").click();
  await expect(page.getByTestId("documents-row")).toHaveCount(0);
});
