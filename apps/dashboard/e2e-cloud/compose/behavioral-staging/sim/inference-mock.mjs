#!/usr/bin/env node
/** Throwaway OpenAI-compatible inference for INF-* rows. */
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const port = Number(process.env.CLAWQL_INFERENCE_MOCK_PORT ?? "18081");
const subscriptions = new Map();
const streamEvents = [];
let streamSeq = 0;

function emitEvent(name, data) {
  streamSeq += 1;
  const event = { id: `evt_${streamSeq}`, seq: streamSeq, name, data, at: new Date().toISOString() };
  streamEvents.push(event);
  for (const sub of subscriptions.values()) {
    if (sub.down) {
      sub.pending.push(event);
      continue;
    }
    void deliver(sub, event);
  }
  return event;
}

async function deliver(sub, event) {
  const body = JSON.stringify(event);
  const sig = createHmac("sha256", sub.secret).update(body).digest("hex");
  try {
    const res = await fetch(sub.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-clawql-signature": sig },
      body,
    });
    sub.delivered.push({ id: event.id, status: res.status });
  } catch (err) {
    sub.delivered.push({ id: event.id, status: 0, error: err instanceof Error ? err.message : "delivery failed" });
  }
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/events/subscriptions") {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      const id = `sub_${randomBytes(4).toString("hex")}`;
      const secret = body.secret || randomBytes(8).toString("hex");
      subscriptions.set(id, {
        id,
        url: String(body.url || ""),
        secret,
        org: String(body.org || "org-a"),
        down: false,
        pending: [],
        delivered: [],
      });
      json(res, 200, { id, secret });
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/events/emit") {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      json(res, 200, emitEvent(body.name || "test.event", body.data || {}));
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/events/deliveries") {
    json(res, 200, { subscriptions: [...subscriptions.values()].map((s) => ({ id: s.id, org: s.org, delivered: s.delivered, pending: s.pending.length })) });
    return;
  }
  if (req.method === "POST" && url.pathname === "/events/receiver-down") {
    for (const sub of subscriptions.values()) sub.down = true;
    json(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/events/receiver-up") {
    for (const sub of subscriptions.values()) {
      sub.down = false;
      const pending = sub.pending.splice(0);
      for (const event of pending) void deliver(sub, event);
    }
    json(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/events/stream") {
    const last = Number(req.headers["last-event-id"] || url.searchParams.get("lastEventId") || "0");
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const event of streamEvents.filter((e) => e.seq > last)) {
      res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
    return;
  }
  if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      if (!body.model || messages.length === 0) {
        json(res, 400, { error: { message: "model and messages are required", type: "invalid_request" } });
        return;
      }
      const model = String(body.model);
      const last = String(messages.at(-1)?.content ?? "");
      if (last.length > 100_000) {
        json(res, 413, { error: { message: "prompt exceeds the maximum size", type: "invalid_request_error" } });
        return;
      }
      if (model === "timeout" || model.endsWith("/timeout") || last === "simulate-timeout") {
        setTimeout(() => {
          json(res, 504, { error: { message: "provider timeout", type: "timeout" } });
        }, 400);
        return;
      }
      const text = `staging-echo:${last.slice(0, 200)}`;
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      json(res, 200, {
        id: "chatcmpl_staging",
        object: "chat.completion",
        model: body.model || "staging-echo",
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 8, completion_tokens: 8, total_tokens: 16 },
      });
    });
    return;
  }
  json(res, 404, { error: "inference-mock: not found" });
}).listen(port, "127.0.0.1", () => {
  console.error(`[inference-mock] http://127.0.0.1:${port}`);
});
