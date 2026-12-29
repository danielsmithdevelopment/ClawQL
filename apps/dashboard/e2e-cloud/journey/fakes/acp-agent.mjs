#!/usr/bin/env node
/**
 * Outside ACP coding-agent binary (`claude-agent-acp`) for the T22 launch journey.
 * Speaks the real ACP JSON-RPC stdio protocol to the real `ontologiql runner`
 * process and calls the fake outside model provider (`http://model:8081/v1/messages`).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const modelBase = (
  process.env.CLAWQL_ANTHROPIC_BASE_URL ||
  process.env.CLAWQL_OPENAI_BASE_URL ||
  "http://model:8081/v1"
).replace(/\/$/, "");

let buf = "";
let nextReqId = 100;
const pendingPermissions = new Map();

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendChunk(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { text },
      },
    },
  });
}

function requestPermission({ prompt, toolTitle, path }) {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pendingPermissions.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        prompt,
        toolCall: {
          title: toolTitle,
          rawInput: { path },
        },
      },
    });
  });
}

/** The coding agent's own login. It is not a key that the console or the runner holds. */
const AGENT_LOGIN = "sk-journey-coding-agent-login";

async function callFakeModel(promptText) {
  const res = await fetch(`${modelBase}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": AGENT_LOGIN },
    body: JSON.stringify({
      model: "journey-fake-model",
      messages: [{ role: "user", content: promptText }],
    }),
  });
  const body = await res.json();
  const text = body?.content?.[0]?.text;
  if (!res.ok || !text) throw new Error(`model request failed (${res.status})`);
  return text;
}

function extractPromptText(params) {
  if (typeof params?.prompt === "string") return params.prompt;
  if (Array.isArray(params?.prompt)) {
    return params.prompt
      .map((part) => (typeof part === "string" ? part : (part?.text ?? "")))
      .join("\n");
  }
  if (typeof params?.text === "string") return params.text;
  return JSON.stringify(params ?? {});
}

function parseRequestedFiles(promptText) {
  const requests = [];
  const re =
    /Create a file named ([A-Za-z0-9._-]+) with (?:the (?:word|text) )?([A-Za-z0-9._-]+)/gi;
  let m;
  while ((m = re.exec(promptText)) !== null) {
    requests.push({ filename: m[1], content: m[2] });
  }
  return requests;
}

async function handlePrompt(msg) {
  const promptText = extractPromptText(msg.params);
  const modelReply = await callFakeModel(promptText);

  if (/network cut/i.test(promptText)) {
    sendChunk("Starting work before network cut... ");
    await new Promise((r) => setTimeout(r, 8000));
    sendChunk("Finished work after network cut cleanly.");
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  const fileOps = parseRequestedFiles(promptText);
  if (fileOps.length > 0) {
    const outcomes = [];
    for (const op of fileOps) {
      const outcome = await requestPermission({
        prompt: `Write file ${op.filename}`,
        toolTitle: "Write",
        path: op.filename,
      });
      const optionId = outcome?.outcome?.optionId ?? outcome?.optionId ?? "reject-once";
      if (optionId === "allow-once" || optionId === "allow-always") {
        writeFileSync(join(process.cwd(), op.filename), `${op.content}\n`, "utf8");
        outcomes.push(`created ${op.filename}`);
      } else {
        outcomes.push(`rejected ${op.filename}`);
      }
    }
    sendChunk(`Done: ${outcomes.join(", ")}.`);
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  sendChunk(modelReply);
  send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "journey-acp-agent", version: "1.0.0" },
          authMethods: [],
        },
      });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: `acp_journey_${Date.now()}` },
      });
    } else if (msg.method === "session/load") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: msg.params?.sessionId ?? `acp_journey_${Date.now()}` },
      });
    } else if (msg.method === "session/prompt") {
      handlePrompt(msg).catch((err) => {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err.message) } });
      });
    } else if (msg.method === "session/cancel") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.id != null && pendingPermissions.has(msg.id)) {
      const resolve = pendingPermissions.get(msg.id);
      pendingPermissions.delete(msg.id);
      resolve(msg.result ?? {});
    }
  }
});
