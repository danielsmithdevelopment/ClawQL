import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { INTERNAL_PLAN_ID } from "../../../../../scripts/ops/create-test-internal-org.mjs";
import { answerFromMessages, NOT_IN_NOTES } from "../fakes/model-provider.mjs";
import { assertStandInIsLocal, finishedCheckout } from "./checkout-stand-in.mjs";
import { ANSWER_PAGE, newAnswerWord, pdfPages, QUESTION } from "./customer-pdf.mjs";
import { headersForPath, parseHeadersFile } from "./static-site.mjs";
import {
  applySignupBrowserFixes,
  openSignup,
  openSignupEnv,
  shippedSourceRefusesSignup,
} from "./website-build.mjs";

const repo = new URL("../../../../../", import.meta.url);
const read = (path) => readFile(new URL(path, repo), "utf8");

const local = {
  gatewayUrl: "http://127.0.0.1:28080",
  supabaseUrl: "http://127.0.0.1:29999",
  consoleUrl: "http://127.0.0.1:23040",
};
const allowed = { CLAWQL_ALLOW_TEST_INTERNAL_ORG: "1" };

describe("hosted sign-up stays closed", () => {
  it("is closed in the shipped source, and the build guard refuses the walk's settings", async () => {
    assert.match(
      await read("apps/www/src/lib/pricing.ts"),
      /hostedSelfServeCheckoutOpen = false\b/
    );
    const env = openSignupEnv({ ...local, anonKey: "anon", checkoutUrl: "http://127.0.0.1:1" });
    assert.equal(shippedSourceRefusesSignup(env), true);
  });

  it("opens only a copy, and stops working once prices are approved", () => {
    const closed = "export const hostedSelfServeCheckoutOpen = false\n";
    assert.equal(openSignup(closed), closed.replace("false", "true"));
    assert.throws(() => openSignup(closed.replace("false", "true")), /no longer closed/);
  });

  it("the price file still sells nothing", async () => {
    const prices = JSON.parse(await read("packages/clawql-payments/src/plans/stripe-prices.json"));
    assert.deepEqual(prices.plans, []);
  });

  it("applies the website sign-up fixes only in a temporary copy", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "walk-www-fixes-"));
    try {
      const www = join(scratch, "apps/www");
      await mkdir(join(www, "src/lib"), { recursive: true });
      await mkdir(join(www, "scripts"), { recursive: true });
      for (const path of [
        "apps/www/src/lib/managed-console.ts",
        "apps/www/src/lib/self-serve-checkout.ts",
        "apps/www/src/lib/signup-guard.ts",
        "apps/www/src/lib/supabase-auth.ts",
        "apps/www/scripts/generate-agent-assets.mjs",
      ]) {
        const dest = join(scratch, path);
        await writeFile(dest, await read(path));
      }
      const before = await read("apps/www/src/lib/supabase-auth.ts");
      const result = await applySignupBrowserFixes(scratch, www);
      assert.equal(result, before.includes("public-env") ? "already-present" : "applied");
      const patched = await readFile(join(www, "src/lib/supabase-auth.ts"), "utf8");
      assert.match(patched, /publicEnv/);
      assert.equal(await read("apps/www/src/lib/supabase-auth.ts"), before);
      if (result === "applied") {
        assert.equal(before.includes("public-env"), false);
        await readFile(join(www, "src/lib/public-env.ts"), "utf8");
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe("checkout stand-in", () => {
  it("runs only when asked for and only against this machine", () => {
    assert.doesNotThrow(() => assertStandInIsLocal(local, allowed));
    assert.throws(() => assertStandInIsLocal(local, {}), /CLAWQL_ALLOW_TEST_INTERNAL_ORG/);
    for (const [name, url] of [
      ["gatewayUrl", "https://gateway.ontologiql.com"],
      ["supabaseUrl", "https://project.supabase.co"],
      ["consoleUrl", "https://cloud.clawql.com"],
    ]) {
      assert.throws(() => assertStandInIsLocal({ ...local, [name]: url }, allowed), /Refusing/);
    }
    assert.throws(
      () => assertStandInIsLocal(local, { ...allowed, KUBERNETES_SERVICE_HOST: "10.0.0.1" }),
      /Refusing/
    );
  });

  it("uses the internal plan, never a customer plan", () => {
    const { metadata } = finishedCheckout({
      id: "cs_walk_1",
      orgName: "Harbor Lane",
      ownerEmail: "a@b.example",
      supabaseUserId: "user-1",
    });
    assert.equal(metadata.clawql_plan, INTERNAL_PLAN_ID);
    assert.equal(metadata.clawql_supabase_user_id, "user-1");
  });
});

describe("fake model provider", () => {
  const turn = (notes) => [
    { role: "system", content: `Reference notes.\n<notes-abc>\n${notes}\n</notes-abc>` },
    { role: "user", content: QUESTION },
  ];

  it("answers from the notes and cites the note it used", () => {
    const word = newAnswerWord();
    const page = pdfPages(word)[ANSWER_PAGE - 1].join("\n\n");
    const answer = answerFromMessages(
      turn(`[1] Title: Lunch menu\nSoup on Monday.\n[2] Title: Handbook\n${page}`)
    );
    assert.match(answer, new RegExp(`${word}\\. \\[2\\]$`));
  });

  it("says so when the notes do not have the answer", () => {
    const word = newAnswerWord();
    const other = pdfPages(word)
      .slice(0, ANSWER_PAGE - 1)
      .flat()
      .join("\n");
    assert.ok(!answerFromMessages(turn(`[1] Title: Handbook\n${other}`)).includes(word));
    assert.equal(answerFromMessages([{ role: "user", content: QUESTION }]), NOT_IN_NOTES);
  });

  it("the question does not give the answer away, and only one page has it", () => {
    const word = newAnswerWord();
    assert.ok(!QUESTION.includes(word));
    const pages = pdfPages(word).map((page) => page.join(" ").includes(word));
    assert.deepEqual(pages, [false, false, true]);
  });
});

describe("website headers", () => {
  it("applies every matching rule from the _headers file", () => {
    const rules = parseHeadersFile(
      "/*\n  # note\n  X-Frame-Options: DENY\n  Link: <https://a.example>; rel=x\n\n/index.md\n  Content-Type: text/markdown\n"
    );
    assert.deepEqual(headersForPath(rules, "/signup/"), {
      "x-frame-options": "DENY",
      link: "<https://a.example>; rel=x",
    });
    assert.equal(headersForPath(rules, "/index.md")["content-type"], "text/markdown");
  });
});

const workflowPath = new URL("../../../../../.github/workflows/website-walk.yml", import.meta.url);

function jobBlock(yml, jobId) {
  const start = yml.search(new RegExp(`^  ${jobId}:`, "m"));
  assert.notEqual(start, -1, `missing job ${jobId}`);
  const rest = yml.slice(start + 1);
  const next = rest.search(/^  [A-Za-z0-9_-]+:/m);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

function walkIf(yml) {
  const block = jobBlock(yml, "walk");
  const start = block.indexOf("    if: >-");
  assert.notEqual(start, -1, "the full walk job has no if");
  const end = block.indexOf("    runs-on:", start);
  return block.slice(start, end);
}

describe("website walk CI", () => {
  it("runs only the guard tests on a pull request without the full-run label", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.match(yml, /^  pull_request:$/m);
    assert.match(yml, /name: Walk guards/);
    const guards = jobBlock(yml, "guards");
    assert.match(
      guards,
      /node --test apps\/dashboard\/e2e-cloud\/website-walk\/lib\/walk\.test\.mjs/
    );
    assert.doesNotMatch(guards, /boot\.sh|run\.mjs/);
    const condition = walkIf(yml);
    assert.match(
      condition,
      /github\.event_name == 'pull_request' && contains\(github\.event\.pull_request\.labels\.\*\.name, 'full-run'\)/
    );
    assert.doesNotMatch(condition, /draft|ready_for_review/);
  });

  it("starts the full walk by hand, by the full-run label, and once a night", async () => {
    const yml = await readFile(workflowPath, "utf8");
    // Without "labeled", adding the label would not start a run.
    assert.match(yml, /^    types: \[opened, synchronize, reopened, labeled\]$/m);
    assert.match(yml, /^  workflow_dispatch:$/m);
    assert.match(yml, /^  schedule:$/m);
    assert.equal((yml.match(/- cron:/g) ?? []).length, 1);
    const condition = walkIf(yml);
    assert.match(condition, /github\.event_name == 'workflow_dispatch'/);
    assert.match(condition, /github\.event_name == 'schedule'/);
  });

  it("skips the nightly run when main has not changed since the last successful one", async () => {
    const yml = await readFile(workflowPath, "utf8");
    const walk = jobBlock(yml, "walk");
    assert.match(walk, /gh run list --workflow website-walk\.yml --branch main/);
    assert.match(walk, /--status success/);
    assert.match(walk, /git diff --quiet "\$\{last\}" "\$\{GITHUB_SHA\}"/);
    assert.match(walk, /echo "run=false" >> "\$\{GITHUB_OUTPUT\}"/);
    for (const step of [
      "Install dashboard dependencies and Chromium",
      "Build and start the production images",
      "Walk to a cited answer",
    ]) {
      const at = walk.indexOf(`- name: ${step}`);
      assert.notEqual(at, -1, step);
      assert.match(walk.slice(at, at + 120), /if: steps\.changed\.outputs\.run != 'false'/);
    }
  });

  it("keeps every walk check, and uploads this run's results even when it fails", async () => {
    const yml = await readFile(workflowPath, "utf8");
    const walk = jobBlock(yml, "walk");
    assert.match(walk, /run: bash apps\/dashboard\/e2e-cloud\/website-walk\/boot\.sh$/m);
    assert.match(walk, /run: node apps\/dashboard\/e2e-cloud\/website-walk\/run\.mjs \$/);
    assert.match(walk, /CLAWQL_ALLOW_TEST_INTERNAL_ORG: "1"/);
    for (const step of ["Build and start the production images", "Walk to a cited answer"]) {
      const at = walk.indexOf(`- name: ${step}`);
      assert.notEqual(at, -1, step);
      const next = walk.indexOf("\n      - name:", at + 1);
      const body = next === -1 ? walk.slice(at) : walk.slice(at, next);
      assert.doesNotMatch(body, /continue-on-error|BOOT_ONLY|SKIP_BUILD|\|\| true\b/);
    }
    const upload = walk.split("- name: Upload the recording and results")[1];
    assert.match(upload, /if: \$\{\{ always\(\) && steps\.changed\.outputs\.run != 'false' \}\}/);
    assert.match(upload, /website-walk\/results\/walk\.json$/m);
    assert.match(upload, /website-walk\/results\/walk\.webm$/m);
  });
});

describe("website walk nightly failures", () => {
  it("opens an issue when the nightly run fails", async () => {
    const name = /^name: (.+)$/m.exec(await readFile(workflowPath, "utf8"))[1];
    const reporter = await readFile(
      new URL("../../../../../.github/workflows/nightly-failure-issue.yml", import.meta.url),
      "utf8"
    );
    // GitHub matches workflows by this name, so a rename must change both files.
    // Prettier may wrap the list onto the next line once it grows past one line.
    const watched = [.../workflows:\s*\[([\s\S]*?)\]/m.exec(reporter)[1].matchAll(/"([^"]+)"/g)].map(
      (match) => match[1]
    );
    assert.ok(watched.includes(name), `nightly-failure-issue.yml does not watch "${name}"`);
  });
});
