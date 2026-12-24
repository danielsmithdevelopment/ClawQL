import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

const dir = process.env.CLAWQL_JOURNEY_FAKE_LOG_DIR ?? "/tmp/journey-fakes";

export async function recordFake(service, entry) {
  await mkdir(dir, { recursive: true });
  const line = JSON.stringify({
    at: new Date().toISOString(),
    service,
    ...entry,
  });
  await appendFile(join(dir, `${service}.jsonl`), `${line}\n`, "utf8");
}

export async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
