#!/usr/bin/env node
/** Throwaway OpenAI-compatible inference for INF-* rows. */
import { createServer } from "node:http";

const port = Number(process.env.CLAWQL_INFERENCE_MOCK_PORT ?? "18081");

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
      const last = messages.at(-1)?.content ?? "";
      const text = `staging-echo:${String(last).slice(0, 200)}`;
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
