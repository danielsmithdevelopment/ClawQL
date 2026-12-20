import { describe, expect, it } from "vitest";

import { toAcpMcpServer } from "./mcp-servers.js";

describe("ACP MCP server shape", () => {
  it("maps a console header map onto the ACP HTTP server shape", () => {
    expect(
      toAcpMcpServer({
        name: "clawql",
        url: "http://127.0.0.1:18080/mcp",
        transport: "streamable-http",
        headers: { Authorization: "Bearer turn-token" },
      })
    ).toEqual({
      type: "http",
      name: "clawql",
      url: "http://127.0.0.1:18080/mcp",
      headers: [{ name: "Authorization", value: "Bearer turn-token" }],
    });
  });
});
