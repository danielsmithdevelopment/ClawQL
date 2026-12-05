/**
 * P5 — Auth fails closed (`requireMandatePark` gate / CC1).
 *
 * Under risk enforce, write natives park iff `requireMandatePark` is set;
 * destructive natives always park; ordinary writes without the flag do not.
 * Corrupting resume credentials never turns a park into allow. Cross-tool
 * resume of an approved settings mandate stays blocked and unconsumed.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { clearAllSessionLabelsSync } from "../ifc/session-label-store.js";
import {
  decidePendingExecution,
  loadPendingExecution,
} from "../pending/pending-execution-service.js";
import { resetPendingSqliteCacheForTests } from "../pending/pending-execution-store.js";
import { gateNativeToolBeforeInvoke } from "./native-tool-gate.js";
import { NATIVE_TOOL_POLICY, resolveNativeToolPolicy } from "./native-tool-policy.js";

afterEach(() => {
  clearAllSessionLabelsSync();
  resetPendingSqliteCacheForTests();
  delete process.env.CLAWQL_HOME;
  delete process.env.CLAWQL_PENDING_STORE;
  delete process.env.CLAWQL_ENABLE_SESSION_IFC;
  delete process.env.CLAWQL_OPERATION_RISK_ENFORCE;
  delete process.env.CLAWQL_SESSION_ID;
});

const WRITE_TOOL = "clawql_settings_update";
const PARKED_WRITE_TOOLS = new Set(["clawql_settings_update"]);

async function withTempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "clawql-p5-gate-"));
  process.env.CLAWQL_HOME = home;
  process.env.CLAWQL_PENDING_STORE = "file";
  process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
  process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
  resetPendingSqliteCacheForTests();
  return home;
}

describe("P5 requireMandatePark gate", () => {
  it("policy: requireMandatePark tools equal {clawql_settings_update}", () => {
    const parked = Object.entries(NATIVE_TOOL_POLICY)
      .filter(([, p]) => p.requireMandatePark === true)
      .map(([name]) => name)
      .sort();
    expect(parked).toEqual([...PARKED_WRITE_TOOLS].sort());
    for (const name of Object.keys(NATIVE_TOOL_POLICY)) {
      const policy = resolveNativeToolPolicy(name);
      if (PARKED_WRITE_TOOLS.has(name)) {
        expect(policy.kind).toBe("write");
        expect(policy.requireMandatePark).toBe(true);
      } else {
        expect(policy.requireMandatePark).toBeUndefined();
      }
    }
  });

  it("gate parks requireMandatePark writes and unknown destructives; not ordinary writes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "clawql_settings_update",
          "memory_ingest",
          "network_gateway_heartbeat",
          "brand_new_native_tool_xyz"
        ),
        fc.uuid(),
        async (toolName, sessionId) => {
          await withTempHome();
          process.env.CLAWQL_SESSION_ID = sessionId;
          const policy = resolveNativeToolPolicy(toolName);
          const decision = await gateNativeToolBeforeInvoke({
            toolName,
            args: { probe: true },
            sessionId,
            env: process.env,
          });
          const shouldPark =
            policy.kind === "destructive" ||
            (policy.kind === "write" && policy.requireMandatePark === true);
          if (shouldPark) {
            expect(decision.blocked).toBe(true);
            if (decision.blocked) {
              const body = JSON.parse(decision.errorResult.content[0]!.text);
              expect(body.status).toBe("mandate_required");
              if (policy.kind === "write") {
                expect(body.mechanism).toBe("park_write");
              }
            }
          } else if (policy.kind === "write") {
            expect(decision.blocked).toBe(false);
          }
        }
      ),
      { numRuns: 24 }
    );
  }, 60_000);

  it("corrupting resume credential never turns park into allow (requireMandatePark)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("bad_execution_id" as const, "bad_args" as const, "remove_id" as const),
        fc.stringMatching(/^[a-f0-9]{32}$/),
        fc.string({ minLength: 1, maxLength: 12 }),
        async (mode, foreignHex, salt) => {
          const home = await withTempHome();

          const bindArgs = { set: { evidenceDetail: "full" } };
          const parked = await gateNativeToolBeforeInvoke({
            toolName: WRITE_TOOL,
            args: bindArgs,
            env: process.env,
          });
          expect(parked.blocked).toBe(true);
          if (!parked.blocked) throw new Error("expected park");
          const body = JSON.parse(parked.errorResult.content[0]!.text) as {
            executionId: string;
          };
          await decidePendingExecution(body.executionId, "approve", {
            home,
            approvedBy: { kind: "operator", id: "p5-operator" },
          });

          let wrongId = `pex_${foreignHex}`;
          if (wrongId === body.executionId) wrongId = `pex_${foreignHex.slice(0, -1)}a`;
          const mutatedArgs =
            mode === "remove_id"
              ? { ...bindArgs }
              : mode === "bad_execution_id"
                ? { ...bindArgs, approvedExecutionId: wrongId }
                : {
                    set: { evidenceDetail: `other-${salt}` },
                    approvedExecutionId: body.executionId,
                  };

          const decision = await gateNativeToolBeforeInvoke({
            toolName: WRITE_TOOL,
            args: mutatedArgs,
            env: process.env,
          });
          expect(decision.blocked).toBe(true);
          if (decision.blocked) {
            const out = JSON.parse(decision.errorResult.content[0]!.text);
            expect(out.status).toBe("mandate_required");
          }
        }
      ),
      { numRuns: 12 }
    );
  }, 60_000);

  it("cross-tool resume: settings mandate on a destructive tool stays blocked and approved", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("brand_new_native_tool_xyz", "totally_unknown_tool"),
        async (otherTool) => {
          const home = await withTempHome();
          const bindArgs = { set: { evidenceDetail: "full" } };
          const parked = await gateNativeToolBeforeInvoke({
            toolName: WRITE_TOOL,
            args: bindArgs,
            env: process.env,
          });
          expect(parked.blocked).toBe(true);
          if (!parked.blocked) throw new Error("expected park");
          const body = JSON.parse(parked.errorResult.content[0]!.text) as {
            executionId: string;
          };
          await decidePendingExecution(body.executionId, "approve", {
            home,
            approvedBy: { kind: "operator", id: "p5-operator" },
          });

          // operationId is in the args hash — consume fails closed; mandate stays approved.
          const cross = await gateNativeToolBeforeInvoke({
            toolName: otherTool,
            args: { probe: true, approvedExecutionId: body.executionId },
            env: process.env,
          });
          expect(cross.blocked).toBe(true);
          if (cross.blocked) {
            const out = JSON.parse(cross.errorResult.content[0]!.text);
            expect(out.status).toBe("mandate_required");
          }

          const still = await loadPendingExecution(body.executionId, home);
          expect(still?.status).toBe("approved");
        }
      ),
      { numRuns: 8 }
    );
  }, 60_000);

  it("cross-tool: memory_ingest ignores foreign approvedExecutionId and does not consume", async () => {
    const home = await withTempHome();
    const bindArgs = { set: { evidenceDetail: "full" } };
    const parked = await gateNativeToolBeforeInvoke({
      toolName: WRITE_TOOL,
      args: bindArgs,
      env: process.env,
    });
    expect(parked.blocked).toBe(true);
    if (!parked.blocked) throw new Error("expected park");
    const body = JSON.parse(parked.errorResult.content[0]!.text) as { executionId: string };
    await decidePendingExecution(body.executionId, "approve", {
      home,
      approvedBy: { kind: "operator", id: "p5-operator" },
    });

    // Ordinary write without requireMandatePark does not enter consume — allow,
    // but the settings mandate must remain approved (unused).
    const cross = await gateNativeToolBeforeInvoke({
      toolName: "memory_ingest",
      args: { title: "t", insights: "i", approvedExecutionId: body.executionId },
      env: process.env,
    });
    expect(cross.blocked).toBe(false);
    const still = await loadPendingExecution(body.executionId, home);
    expect(still?.status).toBe("approved");
  });
});
