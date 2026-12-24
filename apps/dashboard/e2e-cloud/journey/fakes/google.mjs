#!/usr/bin/env node
/** Fake Google APIs for later stages. Records every request body. */
import { createServer } from "node:http";

import { json, readBody, recordFake } from "./record.mjs";

const port = Number(process.env.CLAWQL_JOURNEY_GOOGLE_PORT ?? "28084");

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "google" });
    return;
  }
  const body = await readBody(req);
  await recordFake("google", { method: req.method, path: url.pathname, body });
  json(res, 200, { ok: true, service: "google-fake" });
}).listen(port, "0.0.0.0", () => {
  process.stdout.write(`google fake listening on ${port}\n`);
});
