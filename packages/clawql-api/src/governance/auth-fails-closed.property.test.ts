/**
 * P5 — Auth fails closed (`requireMandatePark` gate / CC1).
 *
 * Under risk enforce, write natives park iff `requireMandatePark` is set;
 * destructive natives always park; ordinary writes without the flag do not.
 * Seeds for the broader P5 suite: d8bbde57a / 1287a462c / f3abb3ca1 / c7f033118.
 */
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { clearAllSessionLabelsSync } from "../ifc/session-label-store.js";
import { gateNativeToolBeforeInvoke } from "./native-tool-gate.js";
import { NATIVE_TOOL_POLICY, resolveNativeToolPolicy } from "./native-tool-policy.js";

afterEach(() => {
  clearAllSessionLabelsSync();
  delete process.env.CLAWQL_ENABLE_SESSION_IFC;
  delete process.env.CLAWQL_OPERATION_RISK_ENFORCE;
  delete process.env.CLAWQL_SESSION_ID;
});

const KNOWN_TOOLS = Object.keys(NATIVE_TOOL_POLICY);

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
});
