#!/usr/bin/env node
/**
 * Fake outside model provider for the website walk (OpenAI chat completions).
 *
 * It answers only from the notes the console put in the request, by picking the
 * sentence that shares the most words with the question, and cites the number of
 * the note that sentence came from. It has no knowledge of the test's PDF, so a
 * right answer with a right citation means the console sent the right page.
 */
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const NOT_IN_NOTES = "The notes I was given do not answer that.";

const STOP_WORDS = new Set(
  "about according does from have into is that the their them there this what when where which who whose with your".split(
    " "
  )
);

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("\n");
  }
  return "";
}

const NOTES_RE = /<notes-([^>\s]+)>\n?([\s\S]*?)<\/notes-\1>/g;

/** Read the numbered notes block the console adds to a turn. */
export function notesFromMessages(messages) {
  const notes = [];
  for (const message of messages ?? []) {
    for (const block of textOf(message.content).matchAll(NOTES_RE)) {
      let current = null;
      for (const line of block[2].split("\n")) {
        const head = /^\[(\d+)\] Title: (.*)$/.exec(line);
        if (head) {
          current = { n: Number(head[1]), title: head[2], body: "" };
          notes.push(current);
        } else if (current) {
          current.body += `${line}\n`;
        }
      }
    }
  }
  return notes;
}

export function questionFromMessages(messages) {
  const last = [...(messages ?? [])].reverse().find((m) => m.role === "user");
  return textOf(last?.content).replace(NOTES_RE, "").trim();
}

function terms(text) {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2 && !STOP_WORDS.has(w))
  );
}

export function answerFromMessages(messages) {
  const wanted = terms(questionFromMessages(messages));
  let best = null;
  for (const note of notesFromMessages(messages)) {
    for (const sentence of note.body.split(/(?<=[.!?])\s+|\n+/)) {
      const text = sentence.trim();
      if (!text) continue;
      const have = terms(text);
      const score = [...wanted].filter((w) => have.has(w)).length;
      if (score >= 2 && (!best || score > best.score)) best = { score, text, n: note.n };
    }
  }
  return best ? `${best.text} [${best.n}]` : NOT_IN_NOTES;
}

function start() {
  const port = Number(process.env.CLAWQL_JOURNEY_MODEL_PORT ?? "28081");
  createServer(async (req, res) => {
    const { json, readBody, recordFake } = await import("/fakes/record.mjs");
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname === "/healthz") return json(res, 200, { ok: true });

    const body = await readBody(req);
    await recordFake("model-provider", { method: req.method, path: url.pathname, body });

    if (req.method === "GET" && url.pathname === "/v1/models") {
      return json(res, 200, { object: "list", data: [{ id: "walk-model", object: "model" }] });
    }
    if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      return json(res, 404, { error: { message: "not found" } });
    }
    if (!/^Bearer \S+/.test(req.headers.authorization ?? "")) {
      return json(res, 401, { error: { message: "missing API key" } });
    }

    const request = JSON.parse(body);
    const answer = answerFromMessages(request.messages);
    const base = { id: "chatcmpl-walk", model: request.model, created: 0 };
    if (!request.stream) {
      return json(res, 200, {
        ...base,
        object: "chat.completion",
        choices: [
          { index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" },
        ],
      });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason = null) =>
      res.write(
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      );
    for (const piece of answer.match(/\S+\s*/g) ?? []) {
      send({ content: piece });
      await new Promise((done) => setTimeout(done, 40));
    }
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  }).listen(port, "0.0.0.0", () => console.log(`walk model provider on ${port}`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
