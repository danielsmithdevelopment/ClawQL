async function parsePossiblySse(res) {
  const text = await res.text();
  if (!text) return null;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  }
  const dataLines = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  const last = dataLines.at(-1);
  if (!last) return { raw: text };
  try {
    return JSON.parse(last);
  } catch {
    return { raw: text };
  }
}

export async function mcpInitialize(base, token) {
  const initRes = await fetch(`${base.replace(/\/$/, "")}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "launch-journey", version: "1.0.0" },
      },
    }),
  });
  const sessionId = initRes.headers.get("mcp-session-id") || "";
  const initBody = await parsePossiblySse(initRes);
  if (!initRes.ok) {
    throw new Error(`MCP initialize failed ${initRes.status}: ${JSON.stringify(initBody)}`);
  }

  await fetch(`${base.replace(/\/$/, "")}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });

  async function rpc(body) {
    const res = await fetch(`${base.replace(/\/$/, "")}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await parsePossiblySse(res) };
  }

  return { sessionId, rpc };
}

export function toolResultText(body) {
  const result = body?.result ?? body;
  const content = result?.content;
  if (Array.isArray(content)) {
    return content.map((part) => part?.text ?? "").join("\n");
  }
  return JSON.stringify(body);
}
