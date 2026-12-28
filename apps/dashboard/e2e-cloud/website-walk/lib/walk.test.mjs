import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { INTERNAL_PLAN_ID } from "../../../../../scripts/ops/create-test-internal-org.mjs";
import { answerFromMessages, NOT_IN_NOTES } from "../fakes/model-provider.mjs";
import { assertStandInIsLocal, finishedCheckout } from "./checkout-stand-in.mjs";
import { ANSWER_PAGE, newAnswerWord, pdfPages, QUESTION } from "./customer-pdf.mjs";
import { headersForPath, parseHeadersFile } from "./static-site.mjs";
import { openSignup, openSignupEnv, shippedSourceRefusesSignup } from "./website-build.mjs";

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
