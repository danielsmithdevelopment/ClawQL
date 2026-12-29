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
  const url = `${base.replace(/\/$/, "")}/mcp`;
  let sessionId = "";

  /** One HTTP request in this session, or in another caller's name with `as`. */
  async function send(method, body, as = token) {
    const res = await fetch(url, {
      method,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${as}`,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return {
      status: res.status,
      headers: res.headers,
      upstream: res.headers.get("x-journey-upstream"),
      body: await parsePossiblySse(res),
    };
  }

  const opened = await send("POST", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "launch-journey", version: "1.0.0" },
    },
  });
  if (opened.status !== 200) {
    throw new Error(`MCP initialize failed ${opened.status}: ${JSON.stringify(opened.body)}`);
  }
  sessionId = opened.headers.get("mcp-session-id") || "";
  if (!sessionId) throw new Error("MCP initialize returned no session id");

  // Real clients stop here when this is refused, so it must not be ignored.
  const ready = await send("POST", { jsonrpc: "2.0", method: "notifications/initialized" });
  if (ready.status !== 202) {
    throw new Error(
      `MCP initialized notification failed ${ready.status}: ${JSON.stringify(ready.body)}`
    );
  }
  return { sessionId, send, rpc: (body) => send("POST", body) };
}

export function toolResultText(body) {
  const result = body?.result ?? body;
  const content = result?.content;
  if (Array.isArray(content)) {
    return content.map((part) => part?.text ?? "").join("\n");
  }
  return JSON.stringify(body);
}
