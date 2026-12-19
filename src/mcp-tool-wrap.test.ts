import { afterEach, describe, expect, it, vi } from "vitest";
import { X402McpPaymentRequiredError } from "clawql-payments/x402";
import { handleAuditToolInput, resetClawqlAuditBufferForTests } from "./mcp/clawql-audit.js";
import { runMcpProxyBeforeCallTool } from "./composition/clawql-api-adapters.js";
import {
  stampSuccessfulClawqlToolReceipt,
  wrapRegisteredMcpToolHandler,
} from "./mcp/mcp-tool-wrap.js";

vi.mock("./composition/clawql-api-adapters.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./composition/clawql-api-adapters.js")>();
  return {
    ...actual,
    runMcpProxyBeforeCallTool: vi.fn(async () => undefined),
  };
});

describe("wrapRegisteredMcpToolHandler", () => {
  afterEach(() => {
    resetClawqlAuditBufferForTests();
  });

  it("returns x402 payment required tool result instead of throwing", async () => {
    const body = {
      x402Version: 2,
      resource: { url: "mcp://tool/search" },
      accepts: [],
    };
    vi.mocked(runMcpProxyBeforeCallTool).mockRejectedValueOnce(
      new X402McpPaymentRequiredError(body)
    );

    const wrapped = wrapRegisteredMcpToolHandler("search", async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));

    const result = await wrapped({ query: "x", limit: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("payment_required");
  });

  it("returns Panguard policy block text instead of a generic throw", async () => {
    vi.mocked(runMcpProxyBeforeCallTool).mockRejectedValueOnce({
      _tag: "ClawQLError",
      reason: "Panguard policy blocked tool: execute",
    });

    const wrapped = wrapRegisteredMcpToolHandler("execute", async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));

    const result = await wrapped({ operationId: "x", dry_run: true });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Panguard policy blocked tool: execute");
  });

  it("surfaces CAPABILITY_WRITE_INTERCEPTED reason when Error.message is empty", async () => {
    vi.mocked(runMcpProxyBeforeCallTool).mockRejectedValueOnce({
      _tag: "ClawQLError",
      reason:
        "CAPABILITY_WRITE_INTERCEPTED: tool outside three-bucket catalog (not in session_catalog∩S and no PROMOTION_ACCEPTED skillId with scope ⊆ S)",
      message: "",
    });

    const wrapped = wrapRegisteredMcpToolHandler("execute", async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));

    const result = await wrapped({ operationId: "listPets", args: {} });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("CAPABILITY_WRITE_INTERCEPTED");
  });

  it("auto-appends mcp_tool audit after a successful search call", async () => {
    const wrapped = wrapRegisteredMcpToolHandler("search", async () => ({
      content: [{ type: "text" as const, text: "hits" }],
    }));
    await wrapped({ query: "pets", limit: 1 });
    const listed = await handleAuditToolInput({ operation: "list", limit: 10 });
    const body = JSON.parse(listed.content[0].text) as {
      entries: { category: string; action: string; summary: string }[];
    };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]?.category).toBe("mcp_tool");
    expect(body.entries[0]?.action).toBe("search");
    expect(body.entries[0]?.summary).toContain("query=pets");
  });

  it("does not auto-append when the wrapped tool is audit", async () => {
    const wrapped = wrapRegisteredMcpToolHandler("audit", handleAuditToolInput);
    await wrapped({
      operation: "append",
      category: "manual",
      action: "note",
      summary: "operator line",
    });
    const listed = await handleAuditToolInput({ operation: "list", limit: 10 });
    const body = JSON.parse(listed.content[0].text) as {
      entries: { category: string; action: string }[];
    };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]?.category).toBe("manual");
    expect(body.entries[0]?.action).toBe("note");
  });

  it("stamps toolName onto a successful JSON receipt and leaves denies alone", async () => {
    const wrapped = wrapRegisteredMcpToolHandler("memory_recall", async () => ({
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ ok: true, hits: [], sessionIfcLabels: ["source:untrusted"] }),
        },
      ],
    }));
    const result = await wrapped({ query: "x" });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain('"sessionIfcLabels"');
    const body = JSON.parse(text) as { toolName?: string; ok?: boolean };
    expect(body.ok).toBe(true);
    expect(body.toolName).toBe("memory_recall");

    const pretty = stampSuccessfulClawqlToolReceipt("memory_recall", {
      content: [{ type: "text" as const, text: '{\n  "ok": true,\n  "hits": []\n}' }],
    });
    expect(pretty.content[0]?.text).toContain('"ok": true');
    expect(JSON.parse(pretty.content[0]?.text ?? "{}")).toMatchObject({
      ok: true,
      toolName: "memory_recall",
    });

    const denied = stampSuccessfulClawqlToolReceipt("memory_recall", {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ ok: false, status: "blocked", toolName: "memory_recall" }),
        },
      ],
      isError: true,
    });
    expect(JSON.parse(denied.content[0]?.text ?? "{}")).toMatchObject({ ok: false });
  });
});
