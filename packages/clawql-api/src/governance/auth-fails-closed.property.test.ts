/**
 * P5 — Auth fails closed (`requireMandatePark` gate / CC1).
 *
 * Under risk enforce, write natives park iff `requireMandatePark` is set;
 * destructive natives always park; ordinary writes without the flag do not.
 * Corrupting resume credentials (executionId / args) never turns a park into
 * allow. Seeds for the broader P5 suite: d8bbde57a / 1287a462c / f3abb3ca1 /
 * c7f033118.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { clearAllSessionLabelsSync } from "../ifc/session-label-store.js";
import { decidePendingExecution } from "../pending/pending-execution-service.js";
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

const KNOWN_TOOLS = Object.keys(NATIVE_TOOL_POLICY);
const WRITE_TOOL = "clawql_settings_update";

describe("P5 requireMandatePark gate", () => {
  it("policy: only explicit requireMandatePark writes are park-gated", () => {
    fc.assert(
      fc.property(fc.constantFrom(...KNOWN_TOOLS), (toolName) => {
        const policy = resolveNativeToolPolicy(toolName);
        if (policy.kind === "write") {
          if (toolName === "clawql_settings_update") {
            expect(policy.requireMandatePark).toBe(true);
          } else if (policy.requireMandatePark) {
            // Future rule-rewriting writes must opt in explicitly.
            expect(policy.requireMandatePark).toBe(true);
          } else {
            expect(policy.requireMandatePark).toBeUndefined();
          }
        }
        if (policy.kind !== "write") {
          expect(policy.requireMandatePark).toBeUndefined();
        }
      }),
      { numRuns: Math.max(20, KNOWN_TOOLS.length) }
    );
  });

  it("gate parks requireMandatePark writes and unknown destructives; not ordinary writes", async () => {
    process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
    process.env.CLAWQL_ENABLE_SESSION_IFC = "1";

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
          process.env.CLAWQL_SESSION_ID = sessionId;
          const policy = resolveNativeToolPolicy(toolName);
          const decision = await gateNativeToolBeforeInvoke({
            toolName,
            args: { probe: true },
            sessionId,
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
  });

  it("corrupting resume credential never turns park into allow (requireMandatePark)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("bad_execution_id" as const, "bad_args" as const, "remove_id" as const),
        fc.stringMatching(/^[a-f0-9]{32}$/),
        fc.string({ minLength: 1, maxLength: 12 }),
        async (mode, foreignHex, salt) => {
          const home = await mkdtemp(join(tmpdir(), "clawql-p5-resume-"));
          process.env.CLAWQL_HOME = home;
          process.env.CLAWQL_PENDING_STORE = "file";
          process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
          process.env.CLAWQL_ENABLE_SESSION_IFC = "1";
          resetPendingSqliteCacheForTests();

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

          // Well-formed but wrong pex_ id — malformed ids throw path checks.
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
});
