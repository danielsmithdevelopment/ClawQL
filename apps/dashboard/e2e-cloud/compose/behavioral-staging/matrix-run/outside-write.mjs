/** A write to an outside service through the gateway, and what that service received. */
import { randomUUID } from "node:crypto";

const GATEWAY = "http://127.0.0.1:18080/mcp";
const PROVIDER = "http://127.0.0.1:18083";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Read one MCP answer. A tool result is JSON text, plain or as a server-sent event. */
export function toolAnswer(text) {
  const data = text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? text;
  try {
    return JSON.parse(JSON.parse(data).result.content[0].text);
  } catch {
    return { status: `no tool result: ${text.slice(0, 200)}` };
  }
}

/** One agent session. The calls of a row share it, as those of a real agent do. */
export async function agentSession(key) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${key}`,
    "mcp-protocol-version": "2024-11-05",
  };
  const send = (body) =>
    fetch(GATEWAY, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
  const clientInfo = { name: "chatgpt-sim", version: "0" };
  const init = await send({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo },
  });
  const session = init.headers.get("mcp-session-id");
  if (session) headers["mcp-session-id"] = session;
  await send({ method: "notifications/initialized" });
  let id = 2;
  return async (name, args) => {
    const res = await send({ id: id++, method: "tools/call", params: { name, arguments: args } });
    return toolAnswer(await res.text());
  };
}

/** Ask for an outside write with a title that nothing else in the run uses. */
export async function holdOutsideWrite(callAgent, label, title = `${label} ${randomUUID()}`) {
  const answer = await callAgent("execute", {
    operationId: "issues/create",
    args: { owner: "ana-github", repo: "platform", title },
  });
  return {
    title,
    status: answer.status ?? answer.error ?? "ran at once",
    executionId: answer.executionId ?? null,
  };
}

async function received(title) {
  const writes = await (await fetch(`${PROVIDER}/__writes`)).json();
  return writes.filter((write) => write.body.includes(title));
}

/**
 * The calls that the outside service received for this title. Waits up to `firstWithin` for
 * the first one, then `settle` more, so that a late or second call is counted too.
 */
export async function outsideWritesAfter(title, firstWithin, settle = 10_000) {
  const end = Date.now() + firstWithin;
  while (Date.now() < end && (await received(title)).length === 0) await sleep(1000);
  await sleep(settle);
  return received(title);
}
