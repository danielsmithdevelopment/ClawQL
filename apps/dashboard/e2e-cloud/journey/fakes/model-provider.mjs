#!/usr/bin/env node
/** Fake Anthropic/OpenAI-compatible model provider. Records every request body. */
import { createServer } from "node:http";

import { json, readBody, recordFake } from "./record.mjs";

const port = Number(process.env.CLAWQL_JOURNEY_MODEL_PORT ?? "28081");

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "model-provider" });
    return;
  }
  const body = await readBody(req);
  await recordFake("model-provider", {
    method: req.method,
    path: url.pathname,
    body,
  });

  if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
    json(res, 200, {
      data: [{ id: "journey-fake-model", object: "model" }],
    });
    return;
  }

  if (url.pathname.includes("/messages") || url.pathname.includes("/chat/completions")) {
    const streamed = body.includes('"stream":true') || body.includes('"stream": true');
    const text = "Journey fake model answer.";
    if (streamed && url.pathname.includes("/chat/completions")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-journey",
          choices: [{ delta: { content: text }, index: 0 }],
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (url.pathname.includes("/messages")) {
      json(res, 200, {
        id: "msg_journey",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text }],
        model: "journey-fake-model",
        stop_reason: "end_turn",
      });
      return;
    }
    json(res, 200, {
      id: "chatcmpl-journey",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    });
    return;
  }

  json(res, 404, { error: "not found" });
}).listen(port, "0.0.0.0", () => {
  process.stdout.write(`model-provider listening on ${port}\n`);
});
