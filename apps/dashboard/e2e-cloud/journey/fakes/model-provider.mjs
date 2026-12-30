#!/usr/bin/env node
/**
 * Fake Anthropic/OpenAI-compatible outside model provider.
 * Records every request body and answers strictly from the prompt/context
 * received over HTTP — never reads product files or databases.
 */
import { createServer } from "node:http";

import { json, readBody, recordFake } from "./record.mjs";

const port = Number(process.env.CLAWQL_JOURNEY_MODEL_PORT ?? "28081");

function extractAllText(payload) {
  const parts = [];
  const visit = (value) => {
    if (typeof value === "string") {
      parts.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value && typeof value === "object") {
      for (const v of Object.values(value)) visit(v);
    }
  };
  visit(payload?.system);
  visit(payload?.messages);
  return parts.join("\n");
}

function answerFromRequestContext(rawBody) {
  let parsed = null;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    return "Journey fake model answer.";
  }
  const allText = extractAllText(parsed);
  const hits = [];

  // Only quote tokens that actually arrived in the HTTP request context.
  const page2Match = allText.match(/\bjourney[a-f0-9]{8,}\b/i);
  if (page2Match) {
    hits.push(`Page 2 states: ${page2Match[0]} (source: page 2).`);
  }
  const docxMatch = allText.match(/\bdocx[a-f0-9]{6,}\b/i);
  if (docxMatch) {
    hits.push(
      `Under Journey Findings the Word file says: ${docxMatch[0]} (source: Journey Findings).`
    );
  }
  const scanMatch = allText.match(/\bQREF[A-Z0-9]{5,}\b/);
  if (scanMatch) {
    hits.push(`Scanned page 1 reads: ${scanMatch[0]} (source: page 1).`);
  }
  const privMatch = allText.match(/\bpriv[a-f0-9]{6,}\b/i);
  if (privMatch) {
    hits.push(`Private document word: ${privMatch[0]}.`);
  }
  const localOnlyMatch = allText.match(/\blocalonly[a-f0-9]{6,}\b/i);
  if (localOnlyMatch) {
    hits.push(`Local-only word: ${localOnlyMatch[0]}.`);
  }

  // The newest prompt asks for its reference back, which ties each reply to its prompt.
  const reference = [...allText.matchAll(/\bRepeat reference (ref[a-f0-9]{12})\b/g)].at(-1)?.[1];
  const answer = hits.length > 0 ? hits.join(" ") : "Journey fake model answer.";
  return reference ? `${answer} ${reference}` : answer;
}

/** Real providers refuse a missing or unknown key. Every journey model key starts like this. */
function hasJourneyKey(req) {
  const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
  return /^sk-journey-/.test(bearer || String(req.headers["x-api-key"] ?? ""));
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "model-provider" });
    return;
  }
  const body = await readBody(req);
  await recordFake("model-provider", {
    method: req.method,
    path: `${url.pathname}${url.search}`,
    body,
  });
  if (!hasJourneyKey(req)) {
    json(res, 401, {
      error: { message: "Incorrect API key provided", type: "invalid_request_error" },
    });
    return;
  }

  if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
    json(res, 200, {
      data: [{ id: "journey-fake-model", object: "model" }],
    });
    return;
  }

  if (url.pathname.includes("/messages") || url.pathname.includes("/chat/completions")) {
    if (!body.includes('"journey-fake-model"')) {
      json(res, 404, { error: { message: "The model does not exist", code: "model_not_found" } });
      return;
    }
    const streamed = body.includes('"stream":true') || body.includes('"stream": true');
    const text = answerFromRequestContext(body);
    if (streamed && url.pathname.includes("/chat/completions")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-journey",
          choices: [{ delta: { content: text }, index: 0 }],
        })}\n\n`
      );
      // OpenAI ends every stream with a finish_reason. Without it the console marks
      // the reply "Cut off".
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-journey",
          choices: [{ delta: {}, index: 0, finish_reason: "stop" }],
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (streamed) {
      // Answering a stream request with plain JSON would hide a broken stream reader.
      json(res, 501, { error: { message: "This fake does not stream Anthropic replies" } });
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
