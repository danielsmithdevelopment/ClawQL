import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  APPROVAL_AUDIT_FAILED_MESSAGE,
  DOCUMENTS_NOT_ALLOWED_MESSAGE,
  APPROVED_KEPT_AUDIT_TABLES,
  UNWRITTEN_STEPS,
  assertInternalPlanAvailable,
  auditChainVerified,
  auditFailureApprovalRefused,
  auditFailureRejectSucceeded,
  bothReplicasServed,
  extractCheckpointRef,
  finishedAssistantReplyText,
  finishedReplyVerified,
  haReplayPassed,
  hostedLockThreadId,
  isApprovedKeptAuditDiskPath,
  isApprovedKeptAuditTable,
  isImageOnlyScanPdf,
  isRealDocx,
  localOnlyChatAccepted,
  localOnlyPrompt,
  mcpSessionsShared,
  memberRemovalVerified,
  networkCutTurnVerified,
  ordinaryMemberRestrictionsVerified,
  orgBRunnerListLeaksOrgA,
  orgDeletionCanaryLeaks,
  pairingUrlForRunner,
  privateDocLeakFindings,
  privateDocPrompt,
  resolveTeamMemberId,
  rollingDeployVerified,
  runnerLockedOut,
  signupPlanUntilT48Approved,
  t42Step7Accepted,
} from "./assertions.mjs";
import { buildJourneyDocx } from "./docx.mjs";
import { buildScanPdf, buildTwoPagePdf } from "./pdf.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");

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

  it("steps 4 and 12 need a source the product attached, not the model's own words", () => {
    const notePath = "Memory/uploads/journey.md";
    const session = (reply) => ({
      status: "idle",
      messages: [
        { role: "operator", text: "What is on page 2?" },
        { role: "agent", text: "word123 (source: page 2)", ...reply },
      ],
    });
    const check = (reply, source = { notePath, page: 2 }) =>
      finishedReplyVerified({ session: session(reply), expectText: ["word123"], source }).ok;
    assert.equal(check({ sources: [{ notePath, page: 2 }] }), true);
    assert.equal(check({}), false);
    assert.equal(check({ sources: [{ notePath, page: 1 }] }), false);
    assert.equal(check({ sources: [{ notePath: "Memory/uploads/other.md", page: 2 }] }), false);
    assert.equal(check({ text: "no answer", sources: [{ notePath, page: 2 }] }), false);
    const heading = { notePath, location: "Heading: Journey Findings" };
    assert.equal(check({ sources: [heading] }, heading), true);
    assert.equal(check({ sources: [{ notePath, location: null }] }, heading), false);
  });

  it("step 6 pairs the runner over https (single-node and HA)", () => {
    const url = pairingUrlForRunner();
    assert.match(url, /^https:\/\//);
    assert.doesNotMatch(url, /^http:\/\//);
    const haUrl = pairingUrlForRunner({ ha: true });
    assert.match(haUrl, /^https:\/\/console-tls-ha$/);
  });

  it("step 7 validates T42 rewind, file edit, terminal, preview, and PR", () => {
    assert.equal(
      extractCheckpointRef({
        checkpointRef: "cp_session",
        activity: [{ checkpointRef: null }, { checkpointRef: "cp_activity_latest" }],
      }),
      "cp_activity_latest"
    );
    assert.equal(extractCheckpointRef({ checkpointRef: "cp_session", activity: [] }), "cp_session");
    assert.equal(extractCheckpointRef({ activity: [] }), null);
    assert.equal(
      t42Step7Accepted({
        previewRewindStatus: 200,
        rewindStatus: 200,
        fileWriteStatus: 200,
        fileReadMatches: true,
        terminalOutputMatches: true,
        previewStatus: 200,
        pullRequestUrl: "https://github.example/journey-org/journey-repo/pull/1",
        guestLinkId: "gl_123",
      }).ok,
      true
    );
    const missingPrAndGuest = t42Step7Accepted({
      previewRewindStatus: 200,
      rewindStatus: 200,
      fileWriteStatus: 200,
      fileReadMatches: true,
      terminalOutputMatches: false,
      previewStatus: 503,
      pullRequestUrl: null,
      guestLinkId: null,
    });
    assert.equal(missingPrAndGuest.ok, false);
    assert.equal(missingPrAndGuest.failures.length, 4);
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

  it("step 12 builds a real docx + real image-only scan PDF and validates source citations", () => {
    const bytes = buildJourneyDocx("journey-docx-word", "Journey Findings");
    assert.equal(isRealDocx(Buffer.from("PK fake-docx")), false);
    assert.equal(isRealDocx(bytes), true);
    assert.equal(bytes.includes(Buffer.from("journey-docx-word")), true);
    assert.equal(bytes.includes(Buffer.from("Heading2")), true);
    const scanBytes = buildScanPdf("QREFRRF9ZE");
    assert.equal(scanBytes.equals(buildScanPdf("QREFRTX3T7")), false);
    assert.throws(() => buildScanPdf("QREF?"), /no scan glyph/);
    const textPdfBytes = buildTwoPagePdf({ page1: "plain text", page2: "page two" });
    assert.equal(isImageOnlyScanPdf(scanBytes), true);
    assert.equal(isImageOnlyScanPdf(textPdfBytes), false);
  });

  it("step 13 catches any Member B leak across chat, search, Documents page, original file, and MCP", () => {
    assert.equal(privateDocPrompt().includes("priv123456"), false);
    assert.deepEqual(
      privateDocLeakFindings({
        privateWord: "priv123456",
        privateNotePath: "Uploads/member-a-private.md",
        chatPayload: '{"text":"No matching documents found."}',
        searchPayload: '{"notes":[]}',
        documentsPayload: '{"documents":[]}',
        originalStatus: 404,
        mcpPayload: '{"results":[]}',
      }),
      []
    );
    const leaks = privateDocLeakFindings({
      privateWord: "priv123456",
      privateNotePath: "Uploads/member-a-private.md",
      chatPayload: '{"text":"Found priv123456"}',
      searchPayload: '{"notes":[{"path":"Uploads/member-a-private.md"}]}',
      documentsPayload: '{"documents":[{"notePath":"Uploads/member-a-private.md"}]}',
      originalStatus: 200,
      mcpPayload: '{"content":[{"text":"priv123456"}]}',
    });
    assert.deepEqual(leaks, [
      "chat",
      "search",
      "documents_page",
      "documents_original(status=200)",
      "mcp_memory_recall",
    ]);

    // Step 13 must fail loudly if chat failed or never produced a finished reply (no vacuous pass).
    assert.equal(
      finishedAssistantReplyText({
        status: "idle",
        messages: [
          { role: "agent", text: "No docs." },
          { role: "system", text: "1 note was not sent to this cloud model because of its label." },
        ],
      }),
      "No docs."
    );
    const answered = [
      { role: "operator", text: "prompt" },
      { role: "agent", text: "No docs." },
    ];
    for (const unfinished of [
      { status: "working", messages: answered },
      { status: "blocked", messages: answered },
      { status: "idle", messages: [...answered, { role: "operator", text: "next prompt" }] },
      { status: "idle", messages: [...answered, { role: "system", text: "Cut off" }] },
      {
        status: "idle",
        messages: [
          ...answered,
          { role: "system", text: "Cut off" },
          { role: "system", text: "Usage was not recorded." },
        ],
      },
      { status: "idle", messages: answered, activity: [{ title: "Cut off" }] },
      { status: "idle", messages: [...answered, { role: "system", text: "Stopped" }] },
      { status: "idle", messages: [] },
    ]) {
      assert.equal(finishedAssistantReplyText(unfinished), null, JSON.stringify(unfinished));
      const verdict = finishedReplyVerified({ session: unfinished, expectText: ["No docs."] });
      assert.equal(verdict.ok, false, JSON.stringify(unfinished));
    }
    const finished = { status: "idle", messages: answered };
    assert.equal(finishedReplyVerified({ session: finished, expectText: ["No docs."] }).ok, true);
    assert.equal(finishedReplyVerified({ session: finished, expectText: ["other"] }).ok, false);
    assert.equal(finishedReplyVerified({ session: finished, expectText: [] }).ok, false);
    assert.equal(
      ordinaryMemberRestrictionsVerified({
        billingStatus: 403,
        settingsStatus: 403,
        removeMemberStatus: 403,
        issueKeyStatus: 403,
      }).ok,
      true
    );
    assert.equal(
      ordinaryMemberRestrictionsVerified({
        billingStatus: 200,
        settingsStatus: 403,
        removeMemberStatus: 403,
        issueKeyStatus: 403,
      }).ok,
      false
    );
  });

  it("step 14 enforces T45 fail-closed approval while reject still succeeds during audit outage", () => {
    assert.equal(
      auditFailureApprovalRefused({
        allowStatus: 400,
        allowBody: JSON.stringify({ error: APPROVAL_AUDIT_FAILED_MESSAGE }),
        stillPending: true,
        sideEffectFilePresent: false,
      }).ok,
      true
    );
    assert.equal(
      auditFailureApprovalRefused({
        allowStatus: 200,
        allowBody: "{}",
        stillPending: false,
        sideEffectFilePresent: true,
      }).ok,
      false
    );
    assert.equal(
      auditFailureRejectSucceeded({ rejectStatus: 200, sideEffectFilePresent: false }).ok,
      true
    );
    assert.equal(
      auditFailureRejectSucceeded({ rejectStatus: 500, sideEffectFilePresent: false }).ok,
      false
    );
    assert.equal(auditChainVerified(200, { chain: { status: "verified", entries: 5 } }), true);
    assert.equal(auditChainVerified(200, { chain: { status: "failed", entries: 5 } }), false);
    assert.equal(auditChainVerified(500, { chain: { status: "verified" } }), false);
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

  it("step 16 requires session, API key, and paired runner to all stop working on member removal", () => {
    assert.equal(
      resolveTeamMemberId(
        {
          people: [
            { id: "member_u1", email: "owner@journey.example" },
            { id: "member_u2", email: "Member-B@journey.example" },
          ],
        },
        "member-b@journey.example"
      ),
      "member_u2"
    );
    assert.equal(resolveTeamMemberId({ people: [] }, "missing@journey.example"), null);
    assert.equal(
      memberRemovalVerified({
        removeStatus: 200,
        sessionStatus: 401,
        freshSignInStatus: 403,
        keyStatus: 401,
        runnerLocked: true,
      }).ok,
      true
    );
    const bad = memberRemovalVerified({
      removeStatus: 200,
      sessionStatus: 200,
      freshSignInStatus: 200,
      keyStatus: 200,
      runnerLocked: false,
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.failures.length, 4);
  });

  it("step 17 allows only canonical kept audit stores and rejects any disk or DB canary leak", () => {
    for (const table of APPROVED_KEPT_AUDIT_TABLES) {
      assert.equal(isApprovedKeptAuditTable(`public.${table}`), true);
    }
    assert.equal(isApprovedKeptAuditTable("public.clawql_state"), false);
    assert.equal(isApprovedKeptAuditTable("public.clawql_document_staging"), false);
    assert.equal(
      isApprovedKeptAuditDiskPath(
        "clawql-journey-console:/data/clawql/orgs/a/Dashboard/audit-chain.jsonl"
      ),
      true
    );
    assert.equal(
      isApprovedKeptAuditDiskPath("clawql-journey-console:/data/clawql/orgs/a/Memory/note.md"),
      false
    );

    assert.equal(
      orgDeletionCanaryLeaks({
        canary: "journeydeadbeef",
        scannedDiskRoots: 4,
        scannedDbTables: 10,
        diskMatches: ["clawql-journey-console:/tmp/clawql-journey-erasure-tombstones.json"],
        dbTableMatches: ["public.worm_entries"],
      }).ok,
      true
    );

    const leaked = orgDeletionCanaryLeaks({
      canary: "journeydeadbeef",
      scannedDiskRoots: 4,
      scannedDbTables: 10,
      diskMatches: ["clawql-journey-console:/data/clawql/orgs/a/Memory/memory.db"],
      dbTableMatches: ["public.clawql_state", "public.clawql_document_staging"],
    });
    assert.equal(leaked.ok, false);
    assert.deepEqual(leaked.unexpectedDisk, [
      "clawql-journey-console:/data/clawql/orgs/a/Memory/memory.db",
    ]);
    assert.deepEqual(leaked.unexpectedDb, [
      "public.clawql_state",
      "public.clawql_document_staging",
    ]);

    assert.equal(
      orgDeletionCanaryLeaks({
        canary: "journeydeadbeef",
        scannedDiskRoots: 4,
        scannedDbTables: 10,
        diskMatches: [],
        unreadablePaths: ["clawql-journey-gateway:/data/clawql/orgs"],
        dbTableMatches: [],
      }).ok,
      false
    );

    // Fails closed if scan covered zero tables or zero disk roots.
    assert.equal(
      orgDeletionCanaryLeaks({
        canary: "journeydeadbeef",
        scannedDiskRoots: 0,
        scannedDbTables: 0,
        diskMatches: [],
        dbTableMatches: [],
      }).ok,
      false
    );
  });

  it("step 19 keeps the secret word out of the prompt, uses org B's key, and does not hide errors", async () => {
    const word = "localonlyabc123";
    assert.equal(localOnlyPrompt().includes(word), false);
    const finished = {
      status: "idle",
      messages: [{ role: "agent", text: "Journey fake model answer." }],
    };
    const accepted = (overrides) =>
      localOnlyChatAccepted({
        status: 200,
        settledSession: finished,
        responseText: "{}",
        secretWord: word,
        expectText: ["Journey fake model answer."],
        ...overrides,
      }).ok;
    const refusal = JSON.stringify({ error: DOCUMENTS_NOT_ALLOWED_MESSAGE });
    const blocked = (reason) => ({ status: "blocked", reason, messages: [] });

    assert.equal(accepted({}), true);
    assert.equal(accepted({ status: 403, settledSession: null, responseText: refusal }), true);
    assert.equal(accepted({ settledSession: blocked(DOCUMENTS_NOT_ALLOWED_MESSAGE) }), true);

    // Similar wording, other errors, unfinished turns and a leaked word all fail.
    for (const error of ["Cloud use of documents is not allowed by data-policy", "local-only"]) {
      const responseText = JSON.stringify({ error });
      assert.equal(accepted({ status: 403, settledSession: null, responseText }), false, error);
    }
    assert.equal(accepted({ settledSession: blocked("Add your API key") }), false);
    assert.equal(accepted({ settledSession: { ...finished, status: "working" } }), false);
    assert.equal(accepted({ settledSession: { status: "idle", messages: [] } }), false);
    assert.equal(
      accepted({ settledSession: { status: "idle", messages: [{ role: "agent", text: word }] } }),
      false
    );
  });

  it("step 19's not-allowed message is the one the product sends", async () => {
    const policy = await readFile(
      join(repoRoot, "packages/clawql-core/src/data-policy/index.ts"),
      "utf8"
    );
    assert.ok(policy.includes(`"${DOCUMENTS_NOT_ALLOWED_MESSAGE}"`));
  });

  it("step 8 rejects a lost reply, a repeated prompt and repeated text", () => {
    const prompt = "Keep working";
    const reply = { role: "agent", text: "Starting. Finished." };
    const check = (messages) =>
      networkCutTurnVerified({
        session: { status: "idle", messages },
        prompt,
        previousReplies: 1,
        expectedParts: ["Starting.", "Finished."],
      }).ok;
    const before = [{ role: "agent", text: "earlier" }];
    const asked = { role: "operator", text: prompt };
    assert.equal(check([...before, asked, reply]), true);
    assert.equal(check([...before, asked]), false);
    assert.equal(check([...before, asked, asked, reply]), false);
    assert.equal(check([...before, asked, reply, reply]), false);
    assert.equal(check([...before, asked, { role: "agent", text: "Starting." }]), false);
    assert.equal(
      check([...before, asked, { role: "agent", text: "Starting. Starting. Finished." }]),
      false
    );
  });

  it("step 20 needs a working session on both gateways and refusals for everyone else", () => {
    const gateways = ["gateway:8080", "gateway-2:8080"];
    const calls = (status, extra = {}) =>
      gateways.map((upstream) => ({ upstream, status, ...extra }));
    const good = {
      gateways,
      ownerCalls: calls(200),
      strangerCalls: [...calls(403, { who: "colleague" }), ...calls(400, { who: "org C" })],
      afterClose: calls(400),
    };
    assert.equal(mcpSessionsShared(good).ok, true);
    for (const bad of [
      { ownerCalls: [calls(200)[0], calls(400)[1]] },
      { ownerCalls: [calls(200)[0], calls(200)[0]] },
      { strangerCalls: calls(200, { who: "colleague" }) },
      { strangerCalls: [calls(403, { who: "colleague" })[0]] },
      { strangerCalls: [] },
      { afterClose: calls(200) },
    ]) {
      assert.equal(mcpSessionsShared({ ...good, ...bad }).ok, false, JSON.stringify(bad));
    }
  });

  it("step 20 verifies both console + gateway replicas served traffic and steps 1-18 passed", () => {
    const consoleCheck = bothReplicasServed(
      ["console:3040", "console-2:3040", "console:3040"],
      ["console:3040", "console-2:3040"]
    );
    const gatewayCheck = bothReplicasServed(
      ["gateway:8080", "gateway-2:8080"],
      ["gateway:8080", "gateway-2:8080"]
    );
    const all18Pass = Array.from({ length: 18 }, (_, i) => ({
      id: String(i + 1),
      status: "pass",
    }));
    assert.equal(haReplayPassed({ consoleCheck, gatewayCheck, replaySteps: all18Pass }).ok, true);

    const singleReplica = bothReplicasServed(["console:3040"], ["console:3040", "console-2:3040"]);
    assert.equal(singleReplica.ok, false);
    assert.equal(
      haReplayPassed({
        consoleCheck: singleReplica,
        gatewayCheck,
        replaySteps: all18Pass.slice(0, 17),
      }).ok,
      false
    );
  });

  it("step 21 verifies zero-downtime rolling deploy cutover during steps 3-8", () => {
    const steps3to8 = ["3", "4", "5", "6", "7", "8"].map((id) => ({ id, status: "pass" }));
    assert.equal(
      rollingDeployVerified({
        preUpstreams: ["console:3040", "console:3040"],
        postUpstreams: ["console-v2:3040", "console-v2:3040"],
        oldUpstream: "console:3040",
        newUpstream: "console-v2:3040",
        steps3to8,
        historyPreserved: true,
      }).ok,
      true
    );
    assert.equal(
      rollingDeployVerified({
        preUpstreams: ["console:3040"],
        postUpstreams: ["console:3040", "console-v2:3040"],
        oldUpstream: "console:3040",
        newUpstream: "console-v2:3040",
        steps3to8,
        historyPreserved: false,
      }).ok,
      false
    );
  });

  it("has all 21 Stage 1 steps written (UNWRITTEN_STEPS is empty)", () => {
    assert.deepEqual(UNWRITTEN_STEPS, []);
  });
});
