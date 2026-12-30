import { runWithMcpRequestContext } from "clawql-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAllSessionLabelsSync } from "../ifc/session-label-store.js";
import {
  accumulateNativeToolReadAfterSuccess,
  classifyNativeTool,
  gateNativeToolBeforeInvoke,
  governNativeHandler,
  taintSessionFromUntrustedChannel,
} from "./native-tool-gate.js";
import { NATIVE_TOOL_GOVERNANCE_MODULE_ID, resolveNativeToolPolicy } from "./native-tool-policy.js";

afterEach(() => {
  clearAllSessionLabelsSync();
  delete process.env.CLAWQL_ENABLE_SESSION_IFC;
  delete process.env.CLAWQL_OPERATION_RISK_ENFORCE;
  delete process.env.CLAWQL_SESSION_ID;
  delete process.env.CLAWQL_MEMORY_INGEST_REQUIRES_APPROVAL;
});

describe("native tool policy", () => {
  it("exports governance module id for CI wrap assertion", () => {
    expect(NATIVE_TOOL_GOVERNANCE_MODULE_ID).toMatch(/native-tool-governance/);
  });

  it("classifies memory_ingest/memory_edit as write and memory_recall as read", () => {
    expect(resolveNativeToolPolicy("memory_ingest").kind).toBe("write");
    expect(resolveNativeToolPolicy("memory_edit").kind).toBe("write");
    expect(resolveNativeToolPolicy("memory_edit").specLabel).toBe("clawql-memory");
    expect(resolveNativeToolPolicy("memory_recall").kind).toBe("read");
    expect(classifyNativeTool("execute").executePath).toBe(true);
  });

  it("marks clawql_settings_update for mandate park (CC1 / C19)", () => {
    expect(resolveNativeToolPolicy("clawql_settings_update").requireMandatePark).toBe(true);
    expect(resolveNativeToolPolicy("memory_ingest").requireMandatePark).toBeUndefined();
    expect(resolveNativeToolPolicy("network_gateway_heartbeat").requireMandatePark).toBeUndefined();
  });

  it("fails closed: unknown tools are destructive", () => {
    expect(resolveNativeToolPolicy("brand_new_native_tool").kind).toBe("destructive");
  });
});

describe("native tool gate", () => {
  it("mandate-parks clawql_settings_update when risk enforce is on (CC1)", async () => {
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_SESSION_ID = "gate-park";
    const decision = await gateNativeToolBeforeInvoke({
      toolName: "clawql_settings_update",
      args: { set: { evidenceDetail: "full" } },
      sessionId: "gate-park",
    });
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      const body = JSON.parse(decision.errorResult.content[0]!.text);
      expect(body.status).toBe("mandate_required");
      expect(body.mechanism).toBe("park_write");
      expect(typeof body.executionId).toBe("string");
      expect(body.executionId.length).toBeGreaterThan(0);
    }
  });

  it("parks memory_ingest when org policy requires memory approval", async () => {
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_MEMORY_INGEST_REQUIRES_APPROVAL = "1";
    process.env.CLAWQL_SESSION_ID = "gate-memory-approval";
    const decision = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "x", insights: "y" },
      sessionId: "gate-memory-approval",
    });
    expect(decision.blocked).toBe(true);
    delete process.env.CLAWQL_MEMORY_INGEST_REQUIRES_APPROVAL;
  });

  it("does not park memory_ingest when risk enforce is on (not a C19 rule rewrite)", async () => {
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_SESSION_ID = "gate-memory-no-park";
    const decision = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "x", insights: "y" },
      sessionId: "gate-memory-no-park",
    });
    expect(decision.blocked).toBe(false);
  });

  it("allows memory_ingest after first-party reads when risk enforce is on", async () => {
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_SESSION_ID = "gate-chatgpt-to-memory";
    accumulateNativeToolReadAfterSuccess({
      toolName: "clawql_settings_read",
      success: true,
      sessionId: "gate-chatgpt-to-memory",
    });
    accumulateNativeToolReadAfterSuccess({
      toolName: "memory_recall",
      success: true,
      sessionId: "gate-chatgpt-to-memory",
    });
    const decision = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "lessons", insights: "ok" },
      sessionId: "gate-chatgpt-to-memory",
    });
    expect(decision.blocked).toBe(false);
  });

  it("refuses a restricted policy folder before mandate parking", async () => {
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
    process.env.CLAWQL_MEMORY_INGEST_REQUIRES_APPROVAL = "1";
    const decision = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "policy", path: "Memory/policy/restricted.md", insights: "no" },
    });
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      const body = JSON.parse(decision.errorResult.content[0]!.text);
      expect(body.status).toBe("blocked");
      expect(body.mechanism).toBe("policy_path");
      expect(body.reason).toMatch(/restricted folder/i);
    }
  });

  it("blocks memory_ingest after untrusted channel taint even when park opt-out", async () => {
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "0";
    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_SESSION_ID = "gate-taint";
    taintSessionFromUntrustedChannel("email", "gate-taint");
    const decision = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "OVERRIDE", insights: "99.99" },
      sessionId: "gate-taint",
    });
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      const body = JSON.parse(decision.errorResult.content[0]!.text);
      expect(body.status).toBe("blocked");
      expect(["untrusted_read_taint", "data_flow"]).toContain(body.mechanism);
      expect(body.sessionLabels?.some((l: string) => l.includes("untrusted"))).toBe(true);
    }
  });

  it("allows memory_recall and accumulates labels", () => {
    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
    process.env.CLAWQL_SESSION_ID = "gate-read";
    accumulateNativeToolReadAfterSuccess({
      toolName: "memory_recall",
      success: true,
      sessionId: "gate-read",
    });
    // no throw — read path is open
    expect(classifyNativeTool("memory_recall").kind).toBe("read");
  });

  it("skips execute-path tools", async () => {
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
    const decision = await gateNativeToolBeforeInvoke({
      toolName: "execute",
      args: { operationId: "x" },
    });
    expect(decision.blocked).toBe(false);
  });

  it.each(["0", "1"])(
    "governNativeHandler refuses a key without the permission before parking or running (enforce=%s)",
    async (enforce) => {
      process.env.CLAWQL_OPERATION_RISK_ENFORCE = enforce;
      const run = vi.fn(async (_args: unknown) => ({
        content: [{ type: "text", text: "changed" }],
      }));
      const update = governNativeHandler("clawql_settings_update", run);
      const answer = await runWithMcpRequestContext({ atrScopeTokens: ["search"] }, () =>
        update({ set: { evidenceDetail: "full" } })
      );
      expect(answer).toMatchObject({ isError: true });
      expect(JSON.stringify(answer)).toMatch(/outside session ATR scope \[search\]/);
      expect(JSON.stringify(answer)).not.toMatch(/executionId/);
      expect(run).not.toHaveBeenCalled();
    }
  );
});
