import { describe, expect, it } from "vitest";
import { runWithMcpRequestContext } from "clawql-core";
import { accumulateSessionLabelsSync, getSessionLabelsSync } from "clawql-api";
import { wrapRegisteredMcpToolHandler } from "./mcp-tool-wrap.js";
import { handleExecuteProgramToolInput } from "./tools.js";
import { toolMaySendDataOut } from "./local-only-outbound.js";

describe("shared local-only outbound check", () => {
  it("treats reads as local and programs as outbound", () => {
    expect(toolMaySendDataOut("memory_recall")).toBe(false);
    expect(toolMaySendDataOut("search_contracts")).toBe(false);
    expect(toolMaySendDataOut("search_organizations")).toBe(false);
    expect(toolMaySendDataOut("inspect_pdf")).toBe(false);
    expect(toolMaySendDataOut("skills_list")).toBe(false);
    expect(toolMaySendDataOut("search_webhook")).toBe(true);
    expect(toolMaySendDataOut("inspect_remote")).toBe(true);
    expect(toolMaySendDataOut("execute")).toBe(true);
    expect(toolMaySendDataOut("execute_program")).toBe(true);
    expect(toolMaySendDataOut("notify")).toBe(true);
    expect(toolMaySendDataOut("sources_propose")).toBe(true);
  });

  it("refuses execute_program after the session read a local-only document", async () => {
    const sessionId = "sess-outbound";
    accumulateSessionLabelsSync(sessionId, ["data:local-only", "source:untrusted-upload"]);
    expect([...getSessionLabelsSync(sessionId)]).toContain("data:local-only");
    const { ensureClawqlApi } = await import("../composition/clawql-api-adapters.js");
    await ensureClawqlApi();
    const wrapped = wrapRegisteredMcpToolHandler("execute_program", (args) =>
      handleExecuteProgramToolInput(args)
    );
    const result = await runWithMcpRequestContext(
      { sessionId, orgId: "org-local", aiProvider: "openai" },
      () => wrapped({ source: '{"steps":[]}' })
    );
    expect(result.content[0]?.text).toMatch(/local-only document text/);
    expect(result.isError).toBe(true);
  });
});
