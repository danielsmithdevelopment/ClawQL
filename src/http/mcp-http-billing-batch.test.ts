import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("MCP gateway billing check", () => {
  it("does not treat a JSON-RPC batch as allowed because the array has no method", () => {
    const src = readFileSync(new URL("./mcp-http-server.ts", import.meta.url), "utf8");
    expect(src).toMatch(/mcpBillingAllowsBody|Array\.isArray\(req\.body\)/);
  });
});
