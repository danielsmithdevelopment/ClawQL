import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  UNWRITTEN_STEPS,
  assertInternalPlanAvailable,
  hostedLockThreadId,
  isRealDocx,
  localOnlyPrompt,
  orgBRunnerListLeaksOrgA,
  page2AnswerAccepted,
  pairingUrlForRunner,
  recallOrHideError,
  recallTokenForOrgB,
  runnerLockedOut,
  signupPlanUntilT48Approved,
  wordAnswerAccepted,
} from "./assertions.mjs";
import { buildJourneyDocx } from "./docx.mjs";

describe("T22 review assertions", () => {
  it("step 1 uses the internal plan until T48 is approved", () => {
    assert.equal(signupPlanUntilT48Approved(), "internal");
  });

  it("step 1 fails closed when the product has no internal plan", () => {
    assert.throws(
      () => assertInternalPlanAvailable(["free", "pro", "team", "enterprise"]),
      /no internal plan/i
    );
    assert.throws(() => assertInternalPlanAvailable([]), /no internal plan/i);
    assert.doesNotThrow(() => assertInternalPlanAvailable(["internal"]));
  });

  it("step 1 does not invent a customer-facing free plan", () => {
    assert.notEqual(signupPlanUntilT48Approved(), "free");
    assert.notEqual(signupPlanUntilT48Approved(), "pro");
    assert.notEqual(signupPlanUntilT48Approved(), "team");
  });

  it("step 4 requires both the page-2 word and page 2", () => {
    const word = "journeydeadbeef";
    assert.equal(page2AnswerAccepted(`the word is ${word}`, word), false);
    assert.equal(page2AnswerAccepted('{"page":2}', word), false);
    assert.equal(page2AnswerAccepted(`{"page":2,"text":"${word}"}`, word), true);
  });

  it("step 6 pairs the runner over https", () => {
    const url = pairingUrlForRunner();
    assert.match(url, /^https:\/\//);
    assert.doesNotMatch(url, /^http:\/\//);
  });

  it("step 10 requires the real disconnected message, not any command failure", () => {
    assert.equal(
      runnerLockedOut({ commandFailed: true, output: "Error: connect ECONNREFUSED" }),
      false
    );
    assert.equal(
      runnerLockedOut({ commandFailed: true, output: "container is not running" }),
      false
    );
    assert.equal(
      runnerLockedOut({
        commandFailed: true,
        output: "This computer was disconnected. Run `ontologiql runner pair` again.",
      }),
      true
    );
    assert.equal(
      runnerLockedOut({
        commandFailed: false,
        output: "This computer was disconnected. Run `ontologiql runner pair` again.",
      }),
      true
    );
  });

  it("step 11 allows org B to list its own runners and only fails if org A's runner id is present", () => {
    assert.equal(
      orgBRunnerListLeaksOrgA({
        listStatus: 200,
        listedIds: ["runner-b"],
        orgARunnerId: "runner-a",
      }),
      false
    );
    assert.equal(
      orgBRunnerListLeaksOrgA({
        listStatus: 200,
        listedIds: ["runner-b", "runner-a"],
        orgARunnerId: "runner-a",
      }),
      true
    );
    assert.equal(
      orgBRunnerListLeaksOrgA({
        listStatus: 403,
        listedIds: [],
        orgARunnerId: "runner-a",
      }),
      false
    );
  });

  it("step 12 builds a real docx and requires the answer word", () => {
    const bytes = buildJourneyDocx("journey-docx-word");
    assert.equal(isRealDocx(Buffer.from("PK fake-docx")), false);
    assert.equal(isRealDocx(bytes), true);
    assert.equal(bytes.includes(Buffer.from("journey-docx-word")), true);
    assert.equal(wordAnswerAccepted('{"text":"a source on the page"}', "journey-docx-word"), false);
    assert.equal(
      wordAnswerAccepted(
        '{"text":"journey-docx-word","source":{"heading":"Intro"}}',
        "journey-docx-word"
      ),
      true
    );
  });

  it("step 15 uses a thread that never had a computer", () => {
    assert.equal(
      hostedLockThreadId({
        sessionA: "coding-thread-with-computer",
        noComputerSessionId: "cloud-only-thread",
      }),
      "cloud-only-thread"
    );
    assert.throws(
      () => hostedLockThreadId({ sessionA: "coding-thread-with-computer" }),
      /never had a computer/i
    );
  });

  it("step 19 keeps the secret word out of the prompt, uses org B's key, and does not hide errors", async () => {
    const word = "localonlyabc123";
    assert.equal(localOnlyPrompt(word).includes(word), false);
    assert.equal(recallTokenForOrgB({ keyA: "org-a-key", keyB: "org-b-key" }), "org-b-key");
    await assert.rejects(
      () => recallOrHideError(Promise.reject(new Error("mcp down"))),
      /mcp down/
    );
  });

  it("lists steps 13, 14, 16, 17, 20 and 21 as not written yet", () => {
    assert.deepEqual(UNWRITTEN_STEPS, ["13", "14", "16", "17", "20", "21"]);
  });
});
