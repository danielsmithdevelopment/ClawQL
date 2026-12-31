/**
 * Review from the agent's call to its result: REV-01 to REV-04, REV-07, REV-08, REV-11, REV-13,
 * MEM-09 and MEM-10. The agent side is the governed `memory_ingest` handler the gateway
 * registers. The person's side is the console routes with a software passkey.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { breakAuditLog } from "../../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { bootProcessWormFromEnvEffect, resetProcessWormForTests } from "clawql-audit";
import {
  governNativeHandler,
  loadPendingExecution,
  parkMandateExecute,
  resetPendingSqliteCacheForTests,
} from "clawql-api";
import { runWithMcpRequestContext } from "clawql-core";
import { handleMemoryIngestToolInput } from "clawql-memory/plugin";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ApprovalPolicyRow, ReviewBlock, ReviewItem } from "@/lib/managed/fixtures-ops";
import { decideManagedReviewEffect } from "@/lib/managed/live/review";
import {
  enrollWirePasskey,
  startWireWorld,
  WIRE_ORIGIN,
  wireJson,
  wireRequest,
  type WirePerson,
  type WireWorld,
} from "@/test-utils/wire-org";

const ORG = "org_wire_review";
type Passkey = Awaited<ReturnType<typeof enrollWirePasskey>>;
type AgentReply = {
  readonly ok: boolean;
  readonly status?: string;
  readonly reason?: string;
  readonly executionId?: string;
  readonly path?: string;
};

describe("Review journey", () => {
  let world: WireWorld;
  let ana: WirePerson;
  let max: WirePerson;
  let passkey: Passkey;
  let trail: NonNullable<Effect.Success<ReturnType<typeof bootProcessWormFromEnvEffect>>>;

  beforeEach(async () => {
    resetPendingSqliteCacheForTests();
    world = await startWireWorld({
      orgIds: [ORG],
      env: {
        // One org on SQLite, so the gateway side and the console share one approval store.
        CLAWQL_MANAGED_MULTI_TENANT: undefined,
        CLAWQL_MANAGED_ORG_ID: undefined,
        CLAWQL_MEMORY_INGEST_REQUIRES_APPROVAL: "1",
        CLAWQL_OPERATION_RISK_ENFORCE: "1",
      },
    });
    ana = await world.addPerson({
      orgId: ORG,
      userId: "user-ana",
      name: "Ana Approver",
      role: "Org admin",
      orgRole: "billing_admin",
    });
    max = await world.addPerson({ orgId: ORG, userId: "user-max", name: "Max", role: "Member" });
    passkey = await enrollWirePasskey(ana);
    await Effect.runPromise(resetProcessWormForTests());
    trail = (await Effect.runPromise(bootProcessWormFromEnvEffect()))!;
  });

  afterEach(async () => {
    await Effect.runPromise(resetProcessWormForTests());
    resetPendingSqliteCacheForTests();
    await world.close();
  });

  const ingest = governNativeHandler("memory_ingest", handleMemoryIngestToolInput);
  const NOTE = { title: "Supplier terms", insights: "supplierapprovalword net 45 days" };

  /** What the agent does and what it is told. */
  /** One agent in one MCP session, as a connected client would be. */
  const AGENT_SESSION = { sessionId: "agent-session-1" };

  async function agentSaves(
    args: Record<string, unknown>,
    approvedExecutionId?: string
  ): Promise<AgentReply> {
    const result = await runWithMcpRequestContext(AGENT_SESSION, () =>
      ingest({ ...args, ...(approvedExecutionId ? { approvedExecutionId } : {}) } as never)
    );
    return JSON.parse(result.content[0]!.text) as AgentReply;
  }

  async function review(person: WirePerson): Promise<{
    items: ReviewItem[];
    blocks: ReviewBlock[];
    policies: ApprovalPolicyRow[];
  }> {
    const { GET } = await import("./route");
    const res = await GET(wireRequest(person, "/api/managed/review"));
    expect(res.status).toBe(200);
    return (await res.json()) as Awaited<ReturnType<typeof review>>;
  }

  async function notesHolding(word: string): Promise<string[]> {
    const { GET } = await import("@/app/api/managed/memory/route");
    const res = await GET(wireRequest(ana, `/api/managed/memory?q=${word}`));
    return ((await res.json()) as { results: { id: string }[] }).results.map((r) => r.id);
  }

  type Decision = "approve" | "decline" | "decline_block" | "unblock";
  async function decide(id: string, decision: Decision, person = ana): Promise<Response> {
    const { POST } = await import("./route");
    const body = { id, kind: "change", decision };
    if (decision !== "approve") return POST(wireJson(person, "/api/managed/review", body));
    const challenge = await POST(
      wireJson(ana, "/api/managed/review", { ...body, action: "approve_challenge" })
    );
    if (challenge.status !== 200) return challenge;
    const issued = (await challenge.json()) as { challenge: string };
    const response = passkey.signAssertion({
      challenge: issued.challenge,
      rpId: "localhost",
      origin: WIRE_ORIGIN,
      counter: 1,
    });
    return POST(
      wireJson(ana, "/api/managed/review", {
        ...body,
        approvalProof: { method: "webauthn", response },
      })
    );
  }

  async function consoleAudit(action: string) {
    const { GET } = await import("@/app/api/managed/audit/route");
    const res = await GET(wireRequest(ana, "/api/managed/audit"));
    const { entries } = (await res.json()) as {
      entries: { action: string; actor: string; outcome: string }[];
    };
    return entries.filter((entry) => entry.action === action);
  }

  /** The gateway's own log rows about one approval request, oldest first. */
  async function gatewayAudit(executionId: string) {
    const rows = await Effect.runPromise(trail.query({}));
    return rows.filter((row) => row.metadata?.executionId === executionId);
  }

  /** What happened to one held call, in order. Tool call records also say what was decided. */
  const story = (rows: Awaited<ReturnType<typeof gatewayAudit>>) =>
    rows.map((row) =>
      row.type === "TOOL_CALL_ATTEMPT" ? `call ${String(row.metadata?.decision)}` : row.type
    );

  it("REV-01: a waiting call shows its tool, arguments and risk, with secrets and private text hidden", async () => {
    const parked = await agentSaves(NOTE);
    expect(parked).toMatchObject({ ok: false, status: "mandate_required" });

    const [item] = (await review(ana)).items;
    expect(item).toMatchObject({
      id: parked.executionId,
      kind: "change",
      title: "native.memory_ingest",
      badge: "MEDIUM risk",
      change: { tool: "memory_ingest", riskLevel: "MEDIUM" },
    });
    expect(item!.change!.riskReason).toContain("memory_ingest");
    expect(JSON.parse(item!.change!.argumentsJson!)).toEqual(NOTE);

    const forMax = (await review(max)).items.find((row) => row.id === parked.executionId);
    expect(forMax?.change?.argumentsJson).toBeNull();
    expect(JSON.stringify(forMax)).not.toContain("supplierapprovalword");

    const risk = {
      level: "MEDIUM",
      policy: "mandate",
      source: "spec-default",
      reason: "HTTP POST is a write by default",
    } as const;
    const email = await parkMandateExecute({
      operationId: "gmail.users.messages.send",
      args: { to: "bob@example.com", subject: "Hi", auth: { access_token: "ya29.secretvalue" } },
      risk,
      home: world.home,
    });
    const secretNote = await agentSaves({ ...NOTE, visibility: "private" });
    const { items } = await review(ana);
    const shown = items.find((row) => row.id === email.executionId)!.change!.argumentsJson!;
    expect(JSON.parse(shown)).toEqual({
      to: "bob@example.com",
      subject: "Hi",
      auth: { access_token: "[hidden]" },
    });
    expect(
      items.find((row) => row.id === secretNote.executionId)!.change!.argumentsJson
    ).not.toContain("supplierapprovalword");
  }, 40_000);

  it("REV-02 and MEM-09: nothing is saved until a passkey approval, then it is saved once and the log links the two", async () => {
    const { executionId } = await agentSaves(NOTE);
    expect(await notesHolding("supplierapprovalword")).toEqual([]);
    const early = await agentSaves(NOTE, executionId);
    expect(early.reason).toContain("still waiting for a person");
    expect(await notesHolding("supplierapprovalword")).toEqual([]);

    const approved = await decide(executionId!, "approve");
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect((await review(ana)).items).toEqual([]);

    const saved = await agentSaves(NOTE, executionId);
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
    expect(await notesHolding("supplierapprovalword")).toEqual([saved.path]);
    const again = await agentSaves(NOTE, executionId);
    expect(again).toMatchObject({ ok: false, status: "mandate_required" });
    expect(again.reason).toContain("already used");

    expect((await loadPendingExecution(executionId!, world.home))?.status).toBe("completed");
    const consoleRows = await consoleAudit("review.change_approve");
    expect(consoleRows).toHaveLength(1);
    expect(consoleRows[0]).toMatchObject({ actor: ana.userId });
    expect(consoleRows[0]!.outcome).toContain(executionId);
    const rows = await gatewayAudit(executionId!);
    expect(story(rows)).toEqual([
      "HUMAN_DECISION_REQUESTED",
      "call held",
      "call refused",
      "HUMAN_APPROVAL",
      "MANDATE_CONSUMED",
      "call allowed",
      "MANDATE_FINALIZED",
      "TOOL_CALL_RESULT",
      "call refused",
    ]);
    const only = (type: string) => rows.find((row) => row.type === type)!.metadata;
    expect(only("HUMAN_APPROVAL")?.approvedBy).toContain(ana.userId);
    expect(only("MANDATE_FINALIZED")).toMatchObject({ ok: true });
    expect(only("TOOL_CALL_RESULT")).toMatchObject({ ok: true, toolName: "memory_ingest" });
  }, 40_000);

  it("REV-07: when two people decide at the same moment, one wins and only that decision is logged", async () => {
    const { executionId } = await agentSaves(NOTE);
    const decideAs = (operatorId: string, decision: "approve" | "decline") =>
      Effect.runPromiseExit(
        decideManagedReviewEffect({
          id: executionId!,
          kind: "change",
          decision,
          operatorId,
          orgId: ORG,
        })
      );

    const exits = await Promise.all([
      decideAs("user-ana", "approve"),
      decideAs("user-bo", "approve"),
      decideAs("user-cy", "decline"),
    ]);
    const late = await decideAs("user-dee", "approve");

    expect(exits.filter((exit) => exit._tag === "Success")).toHaveLength(1);
    expect(late._tag).toBe("Failure");
    const winner = ["user-ana", "user-bo", "user-cy"][
      exits.findIndex((exit) => exit._tag === "Success")
    ];
    const logged = [
      ...(await consoleAudit("review.change_approve")),
      ...(await consoleAudit("review.change_decline")),
    ];
    expect(logged.map((entry) => entry.actor)).toEqual([winner]);
    const decisions = (await gatewayAudit(executionId!)).filter((row) =>
      ["HUMAN_APPROVAL", "HUMAN_REJECTION"].includes(row.type)
    );
    expect(decisions).toHaveLength(1);
  }, 40_000);

  it("REV-03 and MEM-10: a declined write never lands and the agent is told a person declined it", async () => {
    const { executionId } = await agentSaves(NOTE);
    const declined = await decide(executionId!, "decline");
    expect(declined.status).toBe(200);
    expect((await review(ana)).items).toEqual([]);

    const reply = await agentSaves(NOTE, executionId);
    expect(reply).toMatchObject({ ok: false, status: "declined", executionId });
    expect(reply.reason).toContain("A person declined");
    expect(reply.reason).toContain("did not run");

    expect(await notesHolding("supplierapprovalword")).toEqual([]);
    expect(story(await gatewayAudit(executionId!))).toEqual([
      "HUMAN_DECISION_REQUESTED",
      "call held",
      "HUMAN_REJECTION",
      "call refused",
    ]);
    expect(await consoleAudit("review.change_decline")).toHaveLength(1);
  }, 40_000);

  it("deny once: the agent hears it, and asking again puts a new request in Review", async () => {
    const { executionId } = await agentSaves(NOTE);
    expect((await agentSaves(NOTE)).executionId).toBe(executionId);
    expect((await review(ana)).items.map((item) => item.id)).toEqual([executionId]);
    expect((await decide(executionId!, "decline")).status).toBe(200);

    expect(await agentSaves(NOTE)).toMatchObject({ status: "declined", executionId });
    expect((await review(ana)).items).toEqual([]);

    const again = await agentSaves(NOTE);
    expect(again.status).toBe("mandate_required");
    expect((await review(ana)).items.map((item) => item.id)).toEqual([again.executionId]);
    expect(await notesHolding("supplierapprovalword")).toEqual([]);
  }, 40_000);

  it("deny and block: the same call is refused without a new request until an approver lifts it", async () => {
    const { executionId } = await agentSaves(NOTE);
    expect((await decide(executionId!, "decline_block", max)).status).toBe(403);
    expect((await decide(executionId!, "decline_block")).status).toBe(200);

    for (let i = 0; i < 2; i += 1) {
      const reply = await agentSaves(NOTE);
      expect(reply).toMatchObject({ ok: false, status: "blocked", executionId });
      expect(reply.reason).toContain("Only a person can lift the block");
    }
    const blocked = await review(ana);
    expect(blocked.items).toEqual([]);
    expect(blocked.blocks).toMatchObject([{ id: executionId, title: "native.memory_ingest" }]);
    expect((await review(max)).blocks[0]!.change.argumentsJson).toBeNull();
    expect((await agentSaves({ ...NOTE, title: "Other terms" })).status).toBe("mandate_required");

    expect((await decide(executionId!, "unblock", max)).status).toBe(403);
    expect((await decide(executionId!, "unblock")).status).toBe(200);
    expect((await decide(executionId!, "unblock")).status).toBe(400);
    expect((await review(ana)).blocks).toEqual([]);
    expect((await agentSaves(NOTE)).status).toBe("mandate_required");

    const actors = async (action: string) => (await consoleAudit(action)).map((e) => e.actor);
    expect(await actors("review.change_decline")).toEqual([]);
    expect(await actors("review.change_decline_block")).toEqual([ana.userId]);
    expect(await actors("review.change_unblock")).toEqual([ana.userId]);
    const decisions = (await gatewayAudit(executionId!)).filter((row) =>
      ["HUMAN_REJECTION", "HUMAN_BLOCK_LIFTED"].includes(row.type)
    );
    expect(decisions.map((row) => [row.type, row.metadata?.blocksSession])).toEqual([
      ["HUMAN_REJECTION", true],
      ["HUMAN_BLOCK_LIFTED", undefined],
    ]);
  }, 40_000);

  it("REV-04: a passkey that was revoked can no longer approve", async () => {
    const { executionId } = await agentSaves(NOTE);
    const { POST } = await import("./route");
    const body = { id: executionId, kind: "change", decision: "approve" };
    const challenge = await POST(
      wireJson(ana, "/api/managed/review", { ...body, action: "approve_challenge" })
    );
    const issued = (await challenge.json()) as { challenge: string };

    const { revokeApproveCredentialEffect } = await import("@/lib/managed/approve-webauthn");
    await Effect.runPromise(
      revokeApproveCredentialEffect(
        { credentialId: passkey.credentialId, subjectId: ana.userId, orgId: ORG } as never,
        process.env
      )
    );

    const response = passkey.signAssertion({
      challenge: issued.challenge,
      rpId: "localhost",
      origin: WIRE_ORIGIN,
      counter: 1,
    });
    const res = await POST(
      wireJson(ana, "/api/managed/review", {
        ...body,
        approvalProof: { method: "webauthn", response },
      })
    );
    expect(res.status).toBe(403);
    const fresh = await POST(
      wireJson(ana, "/api/managed/review", { ...body, action: "approve_challenge" })
    );
    expect(fresh.status).toBe(403);

    expect((await loadPendingExecution(executionId!, world.home))?.status).toBe("pending");
    expect((await agentSaves(NOTE, executionId)).ok).toBe(false);
    expect(await notesHolding("supplierapprovalword")).toEqual([]);
  }, 40_000);

  it("REV-08: an item left past its expiry is shown as expired, cannot be approved, and never runs", async () => {
    process.env.CLAWQL_PENDING_EXECUTION_TTL_HOURS = String(1 / 3600);
    const { executionId } = await agentSaves(NOTE);
    delete process.env.CLAWQL_PENDING_EXECUTION_TTL_HOURS;
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    const item = (await review(ana)).items.find((row) => row.id === executionId);
    expect(item?.statusLine).toBe("Expired");

    const res = await decide(executionId!, "approve");
    expect(res.status).toBe(400);
    expect((await loadPendingExecution(executionId!, world.home))?.status).toBe("expired");
    expect((await review(ana)).items).toEqual([]);

    const reply = await agentSaves(NOTE, executionId);
    expect(reply.ok).toBe(false);
    expect(reply.reason).toContain("expired");
    expect(await notesHolding("supplierapprovalword")).toEqual([]);
  }, 40_000);

  it("REV-11: lists the rules that apply by default, and the org's own rules, as the gateway applies them", async () => {
    await writeFile(
      join(world.home, "operation-risk.json"),
      JSON.stringify({
        version: 1,
        overrides: {
          "crm.contacts.delete": { policy: "mandate", reason: "Reviewed by legal" },
          "bank.transfer": { policy: "block", reason: "Never by an agent" },
        },
      }),
      "utf8"
    );
    const { policies } = await review(max);
    const row = (id: string) => policies.find((p) => p.id === id);

    expect(row("pol_crm.contacts.delete")).toMatchObject({
      who: "Org approvers",
      waits: "24 hours",
    });
    expect(row("pol_bank.transfer")).toMatchObject({
      blocked: true,
      blockedNote: "Never by an agent",
    });
    expect(row("pol_default_read")).toMatchObject({ who: "Automatic", approvals: "None" });
    expect(row("pol_default_write")).toMatchObject({
      who: "Org approvers",
      approvals: "1",
      securityKey: "Required",
      waits: "24 hours",
    });
    expect(row("pol_default_delete")).toMatchObject({ who: "Always blocked", blocked: true });
    expect(row("pol_default_mcp")).toMatchObject({ who: "Org approvers" });
    expect(row("pol_default_source")).toMatchObject({ who: "Org approvers", waits: "72 hours" });

    // The rows must match what a call really gets, including the time it waits.
    const tools = row("pol_default_tools")!.whenDetail.split(", ");
    expect(tools).toEqual(expect.arrayContaining(["schedule", "notify", "sandbox_exec"]));
    let ran = 0;
    const notify = governNativeHandler("notify", async () => {
      ran += 1;
      return { content: [{ type: "text" as const, text: "sent" }] };
    });
    const reply = JSON.parse(
      (await runWithMcpRequestContext(AGENT_SESSION, () => notify())).content[0]!.text
    ) as AgentReply;
    expect(reply.status).toBe("mandate_required");
    expect(ran).toBe(0);
    const record = await loadPendingExecution(reply.executionId!, world.home);
    expect(Date.parse(record!.expiresAt) - Date.parse(record!.createdAt)).toBeCloseTo(
      24 * 60 * 60 * 1000,
      -3
    );
  }, 40_000);

  it("REV-13: with the audit log down approval is refused, decline works, and its record appears once the log is back", async () => {
    const first = (await agentSaves(NOTE)).executionId!;
    const second = (await agentSaves({ ...NOTE, title: "Second" })).executionId!;
    const chain = join(world.home, "Dashboard", "audit-chain.jsonl");
    const repairAudit = await breakAuditLog({ path: chain, orgId: ORG, env: process.env });

    const approve = await decide(first, "approve");
    expect(approve.status).toBe(400);
    expect(await approve.text()).toContain("We could not record this approval");
    expect((await loadPendingExecution(first, world.home))?.status).toBe("pending");
    expect((await agentSaves(NOTE, first)).ok).toBe(false);
    expect(await notesHolding("supplierapprovalword")).toEqual([]);

    const decline = await decide(second, "decline");
    expect(decline.status, await decline.clone().text()).toBe(200);
    expect((await loadPendingExecution(second, world.home))?.status).toBe("declined");

    await repairAudit();
    const later = await decide(first, "decline");
    expect(later.status).toBe(200);
    const declines = await consoleAudit("review.change_decline");
    expect(declines.map((row) => row.outcome.split(":")[0]).sort()).toEqual([first, second].sort());
    expect(await consoleAudit("review.change_approve")).toEqual([]);
  }, 60_000);
});
